import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it, onTestFinished, vi } from "vitest"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { PERMISSION_DECISION_RECEIPT_RETENTION_MS, recordPermissionDecision } from "../src/accountability/permission-receipts"
import { readConversationAccountabilitySource, readSettingsAccountabilitySource } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { defaultSettings } from "../src/settings"
import { Settings } from "../src/settings-do"
import { ConversationStore, type ConversationState } from "../src/state"
import { newTurn } from "../src/turns"
import {
  combinedNow, combinedSettingsRows, guard, readCombined, seedCombinedConversation,
} from "../tests/accountability-combined-parity"
import { ACCOUNTABILITY_CONVERSATION_KEY, ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_ID } from "../tests/accountability-fixture"
import { settingsParityScope } from "../tests/accountability-settings-parity"
import { assertNoAccountingWrite, qualificationLedger } from "./helpers/qualification-ledger"

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
const conversation = (key: string) => env.CONVERSATION.getByName(key)
const sessionID = "ses_passive"
const reason = "private-settlement-detail"
const expiredRequest = "expired-permission"
type Scenario = "running" | "retryable" | "exhausted"

async function seedPolicy() {
  await runInDurableObject(settings(), async (_, { storage }) => {
    await storage.deleteAll()
    await storage.put("settings", defaultSettings({}))
  })
}

async function reserve(key: string, reservationID: string) {
  const conversationID = env.CONVERSATION.idFromName(key).toString()
  const costUSD = 0.1
  const response = await settings().fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID, reservationID, costUSD }),
  })
  const body = await response.json<{ date: string }>()
  expect(response.status).toBe(200)
  return { conversationID, reservationID, costUSD, date: body.date }
}

async function seedHold(key: string, scenario: Scenario) {
  const hold = await reserve(key, "hold-" + scenario)
  const { conversationID, reservationID, date } = hold
  // A retained aggregate with tokens but no price differs from no usage row.
  await runInDurableObject(settings(), async (_, { storage }) => {
    expect(await storage.get("reservation:" + conversationID)).toMatchObject(hold)
    await storage.put(`usage:${date}:${conversationID}`, { input: 41, output: 7 })
  })

  const now = Date.now()
  const startedAt = now - 5000
  const nextRetryAt = now + 3_600_000
  const turn = newTurn({ delivery: "queue", digest: "passive", state: "running", acceptedAt: startedAt })
  const progress = { pausedAt: now - 2000, lastAttemptAt: now - 1000, attempts: 2 }
  const state: ConversationState = {
    phase: scenario === "running" ? "running" : "settling", seen: [], pending: {},
    turnID: turn.id, sessionID, runStartedAt: startedAt, turns: [{ ...turn, startedAt, sessionID, reservationID }],
    budgetReservation: { reservationID, date, dispatched: true },
  }
  if (scenario !== "running") {
    state.settlementError = reason
    state.settlementProgress = scenario === "retryable" ? { ...progress, nextRetryAt } : { ...progress, exhausted: true }
  }
  await runInDurableObject(conversation(key), async (instance, { storage }) => {
    await storage.put("state", state)
    await recordPermissionDecision(storage, {
      conversationID, requestID: expiredRequest, turnID: null, sessionID: null, decision: "deny", outcome: "sent",
      reasonCode: "operator_deny", action: "shell", actor: { kind: "session", id: null }, route: "browser",
      policyRevision: { settingsVersion: 1, policyDigest: null },
    }, { now: now - PERMISSION_DECISION_RECEIPT_RETENTION_MS - 1 })
    if (scenario !== "exhausted") {
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      await scheduler.schedule("turn:observe", nextRetryAt, {
        sessionID, reservationID, reservationDate: date,
        reason: scenario === "retryable" ? "settlement-paused" : "stream-ended",
      })
    }
  })
  return { hold, state, now, progress, nextRetryAt }
}

async function snapshot(key: string, settingsStore = settings) {
  const local = await runInDurableObject(conversation(key), async (_, { storage }) => {
    const table = storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'cf_agents_jobs'").toArray()
    const jobs = table.length ? storage.sql.exec("SELECT * FROM cf_agents_jobs ORDER BY id").toArray() : []
    return { rows: await storage.list(), alarm: await storage.getAlarm(), jobs }
  })
  const central = await runInDurableObject(settingsStore(), async (_, { storage }) => ({
    rows: await storage.list(), alarm: await storage.getAlarm(),
  }))
  return { local, central }
}

interface ParityReader {
  settings: typeof settings
  accountingConversationID: string
  checkAfterRefusal?: () => Promise<void>
}

async function readBundle(key: string, now: number, parity?: ParityReader) {
  const accountingConversationID = parity?.accountingConversationID ?? env.CONVERSATION.idFromName(key).toString()
  const scope = { tenantID: "default", agentID: "default", conversationKey: key, accountingConversationID, contentMode: "metadata" as const }
  const attempts: string[] = []
  function reject(effect: string): never {
    attempts.push(effect)
    throw new Error("Unexpected export effect: " + effect)
  }
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() => reject("outbound"))
  const accounting = vi.spyOn(Settings.prototype, "fetch").mockImplementation(() => reject("Settings request"))
  try {
    const readLocal = () => runInDurableObject(conversation(key), async (instance, { storage }) => {
      const host = Reflect.get(instance, "host") as { submit(): Promise<void> }
      const prompt = vi.spyOn(host, "submit").mockImplementation(() => reject("prompt"))
      const prior = instance.transport
      instance.transport = () => reject("container transport")
      try {
        const reader = guard(storage, reject)
        const state = await new ConversationStore(reader).get()
        return await readConversationAccountabilitySource(reader, state, { now, accountingConversationID })
      } finally {
        instance.transport = prior
        prompt.mockRestore()
      }
    })
    if (parity) return await readCombined(
      readLocal,
      read => runInDurableObject(parity.settings(), (_, { storage }) => storage.transaction(tx => read(guard(tx, reject)))),
      parity.checkAfterRefusal,
    )
    const local = await readLocal()
    const central = await runInDurableObject(settings(), (_, { storage }) => storage.transaction(tx =>
      readSettingsAccountabilitySource(guard(tx, reject), { conversationID: accountingConversationID, now })))
    const envelope = await exportAccountabilityBundle({
      scope, conversation: local, settings: central, now, exportID: ACCOUNTABILITY_EXPORT_ID,
    })
    const verified = await verifyAccountabilityBundle(envelope, { expected: scope, canaries: [reason, expiredRequest] })
    expect(verified.ok).toBe(true)
    return envelope
  } finally {
    outbound.mockRestore()
    accounting.mockRestore()
    expect(attempts).toEqual([])
  }
}

async function checkPassiveExport(key: string, now: number, parity?: ParityReader) {
  const settingsStore = parity?.settings ?? settings
  const before = await snapshot(key, settingsStore)
  const envelope = await readBundle(key, now, parity)
  const original = canonicalJson(envelope)
  expect(await snapshot(key, settingsStore)).toStrictEqual(before)
  await evictDurableObject(conversation(key))
  await evictDurableObject(settingsStore())
  expect(await snapshot(key, settingsStore)).toStrictEqual(before)
  const checkAfterRefusal = async () => {
    expect(await snapshot(key, settingsStore)).toStrictEqual(before)
    expect(canonicalJson(envelope)).toBe(original)
  }
  const recovered = await readBundle(key, now, parity && { ...parity, checkAfterRefusal })
  expect(recovered).toStrictEqual(envelope)
  expect(canonicalJson(envelope)).toBe(original)
  expect(await snapshot(key, settingsStore)).toStrictEqual(before)
  return { before, ...envelope }
}

it("retries combined evidence after both Worker evictions and a Settings inventory refusal", async () => {
  // Isolate physical stores while using the same logical accounting identity as SQLite.
  const key = ACCOUNTABILITY_CONVERSATION_KEY + "-combined"
  const central = () => env.SETTINGS.getByName(settingsParityScope + "-combined")
  const rows = combinedSettingsRows()
  const alarm = Date.now() + 3_600_000
  await runInDurableObject(conversation(key), async (_, { storage }) => {
    expect((await storage.list()).size).toBe(0)
    await seedCombinedConversation(storage)
    await storage.setAlarm(alarm)
  })
  await runInDurableObject(central(), async (_, { storage }) => {
    expect((await storage.list()).size).toBe(0)
    for (const [name, value] of rows) await storage.put(name, value)
    await storage.setAlarm(alarm)
  })
  const { before } = await checkPassiveExport(key, combinedNow, {
    settings: central, accountingConversationID: ACCOUNTABILITY_ID,
  })
  expect(before.local.alarm).toBe(alarm)
  expect(before.central).toStrictEqual({ rows, alarm })
})

function checkObservation(local: Awaited<ReturnType<typeof snapshot>>["local"], scenario: Scenario,
  hold: Awaited<ReturnType<typeof seedHold>>["hold"], dueAt: number) {
  if (scenario === "exhausted") {
    expect(local.jobs).toEqual([])
    expect(local.alarm).toBeNull()
    return
  }
  expect(local.jobs).toMatchObject([{ id: "turn:observe", time: dueAt }])
  const [job] = local.jobs
  if (!job) throw new Error("Missing observation job")
  expect(JSON.parse(String(job.payload))).toMatchObject({
    sessionID, reservationID: hold.reservationID, reservationDate: hold.date, dueAt,
    reason: scenario === "retryable" ? "settlement-paused" : "stream-ended",
  })
  expect(local.alarm).toBe(dueAt)
}

it.each(["running", "retryable", "exhausted"] as const)("exports the %s dispatch without retrying or consuming the hold", async scenario => {
  const key = "C1:passive-" + scenario
  await seedPolicy()
  const { hold, state, now, progress, nextRetryAt } = await seedHold(key, scenario)
  const { before, bundle, records } = await checkPassiveExport(key, now)
  expect(before.local.rows.get("state")).toEqual(state)
  expect([...before.local.rows.values()]).toContainEqual(expect.objectContaining({ requestID: expiredRequest }))
  expect(before.central.rows.get("reservation:" + hold.conversationID)).toMatchObject(hold)
  expect(before.central.rows.get(`usage:${hold.date}:${hold.conversationID}`)).toEqual({ input: 41, output: 7 })
  checkObservation(before.local, scenario, hold, nextRetryAt)
  const paused = scenario !== "running"
  const ofKind = (kind: string) => records.filter(record => record.kind === kind)
  const watermark = bundle.sources.find(source => source.source === "conversation")?.watermark.split(";")
  expect(watermark).toContain("state:" + state.phase)
  expect(watermark).toContain("decisionReceipts:0")
  expect(ofKind("decision.permission")).toEqual([])
  expect(ofKind("usage.retirement")).toEqual([])
  expect(ofKind("usage.reconciliation")).toEqual([])
  expect(ofKind("turn.lifecycle")).toMatchObject([{ payload: { turnID: state.turnID, state: "running", reservationID: hold.reservationID } }])
  expect(ofKind("usage.hold")).toMatchObject([{ source: { store: "settings" }, payload: { ...hold, state: "held" } }])
  expect(ofKind("usage.aggregate")).toMatchObject([{ payload: {
    conversationID: hold.conversationID, date: hold.date, costUSD: null, input: 41, output: 7,
  } }])
  const settlement = ofKind("usage.settlement")
  expect(settlement).toMatchObject([{
    source: { store: "conversation" },
    payload: {
      state: paused ? "paused" : "hold", turnID: state.turnID, sessionID, holdActive: true,
      reservationID: hold.reservationID, holdDispatched: true, operatorReconciliation: null,
      progress: paused ? {
        attempts: 2, exhausted: scenario === "exhausted", pausedAt: new Date(progress.pausedAt).toISOString(),
        lastAttemptAt: new Date(progress.lastAttemptAt).toISOString(),
        nextRetryAt: scenario === "retryable" ? new Date(nextRetryAt).toISOString() : null,
      } : null,
    },
  }])
  const [record] = settlement
  if (!record) throw new Error("Missing settlement record")
  if (paused) {
    expect(record.redactions).toEqual([{
      field: "settlement.reason", class: "content", rule: "omit_freeform_reason", omitted: true,
    }])
  } else expect(record).not.toHaveProperty("redactions")
  expect(bundle.unknowns).toEqual({ unknownCostCount: 1, unresolvedHoldCount: 1, unreconciledFlag: paused })
})

it("leaves missing Conversation state and usage absent", async () => {
  await seedPolicy()
  const { before, bundle, records } = await checkPassiveExport("C1:passive-absent", Date.now())
  expect(before.local.rows.has("state")).toBe(false)
  expect(before.local.alarm).toBeNull()
  expect(records.filter(record => record.kind.startsWith("usage."))).toEqual([])
  expect(bundle.unknowns).toEqual({ unknownCostCount: 0, unresolvedHoldCount: 0, unreconciledFlag: false })
})

type Hold = Awaited<ReturnType<typeof reserve>>
type PassiveExport = Awaited<ReturnType<typeof checkPassiveExport>>
const amounts = { costUSD: 0.01, input: 2, output: 1 }
const source = { sessionID, sourceID: "evt_answer", assistantMessageID: "answer", ...amounts }

async function postUsage(path: "" | "/release" | "/reserve", body: object, status = 200) {
  const response = await settings().fetch("https://settings/usage" + path, {
    method: "POST", body: JSON.stringify(body),
  })
  const result = await response.json()
  expect(response.status).toBe(status)
  return result
}

async function storeTurn(key: string, hold: Hold, phase: "idle" | "settling" | "running", now: number) {
  const { reservationID, date } = hold
  const activeSession = phase === "running" ? "ses_successor" : sessionID
  const turn = newTurn({ delivery: "queue", digest: reason, state: phase === "idle" ? "completed" : "running", acceptedAt: now })
  const state: ConversationState = {
    phase, pending: {}, seen: [],
    turns: [{ ...turn, reservationID, sessionID: activeSession, startedAt: now, ...(phase === "idle" ? { finishedAt: now } : {}) }],
  }
  // Idle cleanup has a historical turn but no current session to replay.
  if (phase !== "idle") {
    state.turnID = turn.id
    state.sessionID = activeSession
    state.runStartedAt = now
    state.budgetReservation = { reservationID, date, dispatched: true }
  }
  if (phase === "settling") state.settlementError = reason
  await runInDurableObject(conversation(key), (_, { storage }) => storage.put("state", state))
  return { state, identity: { turnID: turn.id, sessionID: activeSession, reservationID } }
}

function expectHeld(result: PassiveExport, hold: Hold, local: Awaited<ReturnType<typeof storeTurn>>) {
  const paused = local.state.phase === "settling"
  expect(result.bundle.complete).toBe(true)
  expect(result.before.local.rows.get("state")).toStrictEqual(local.state)
  expect(result.before.central.rows.get("reservation:" + hold.conversationID)).toMatchObject(hold)
  const rows = (kind: string) => result.records.filter(record => record.kind === kind)
  expect(rows("turn.lifecycle")).toMatchObject([{ payload: { ...local.identity, state: "running" } }])
  expect(rows("usage.hold")).toMatchObject([{ payload: { ...hold, state: "held" } }])
  const settlement = rows("usage.settlement")
  expect(settlement).toMatchObject([{ payload: {
    ...local.identity, state: paused ? "paused" : "hold", holdActive: true, holdDispatched: true,
  } }])
  if (paused) expect(settlement[0]?.redactions).toMatchObject([{ field: "settlement.reason", omitted: true }])
  // The recorded usage has a price. A paused settlement still leaves one unresolved hold.
  expect(result.bundle.unknowns).toEqual({ unknownCostCount: 0, unresolvedHoldCount: 1, unreconciledFlag: paused })
}

async function accountingBeforeCleanup(key: string, phase: "idle" | "settling") {
  onTestFinished(() => { vi.useRealTimers() })
  const now = vi.getRealSystemTime()
  vi.setSystemTime(now)
  await seedPolicy()
  const hold = await reserve(key, "original")
  const { conversationID, reservationID, date } = hold
  expect(date).toBe(new Date(now).toISOString().slice(0, 10))
  const owner = { conversationID, reservationID, date }
  const retirement = { ...owner, released: true, reason: "released" }
  expect(await postUsage("", { conversationID, date, ...source })).toMatchObject({ ok: true, ...amounts })
  if (phase === "idle") {
    expect(await postUsage("/release", owner)).toMatchObject({ ok: true, released: true, retirement })
  }
  const local = await storeTurn(key, hold, phase, now)
  const result = await checkPassiveExport(key, now)
  const rows = (kind: string) => result.records.filter(record => record.kind === kind)
  const ledger = qualificationLedger(result.before.central.rows, owner, phase === "idle" ? "settled" : "reported", sessionID)
  expect(ledger.costUSD).toBe(amounts.costUSD)
  expect(result.bundle.complete).toBe(true)
  expect(rows("usage.aggregate")).toMatchObject([{ payload: { conversationID, date, ...amounts, sourced: true } }])
  expect(rows("usage.model_call")).toMatchObject([{ payload: {
    conversationID, date, ...source, sourceKind: "native", operatorReceiptID: null,
  } }])
  expect(rows("usage.reconciliation")).toEqual([])
  if (phase === "idle") {
    expect(result.before.local.rows.get("state")).toStrictEqual(local.state)
    expect(rows("turn.lifecycle")).toMatchObject([{ payload: { ...local.identity, state: "completed" } }])
    expect(rows("usage.retirement")).toMatchObject([{ payload: { ...retirement, operatorReceiptID: null } }])
    expect(rows("usage.hold")).toEqual([])
    expect(rows("usage.settlement")).toEqual([])
    expect(result.bundle.unknowns).toEqual({ unknownCostCount: 0, unresolvedHoldCount: 0, unreconciledFlag: false })
  } else {
    expectHeld(result, hold, local)
    expect(rows("usage.retirement")).toEqual([])
  }
  const { before, ...prior } = result
  return { now, hold, local, before, prior, bytes: canonicalJson(prior) }
}

async function cleanup(key: string, action: "reset" | "delete", status: 200 | 409) {
  const method = action === "delete" ? "DELETE" : "POST"
  await runInDurableObject(conversation(key), async instance => {
    const response = await instance.fetch(new Request(`https://conversation/${action}`, { method }))
    const body = await response.json()
    expect(response.status).toBe(status)
    if (status === 409) expect(body).toMatchObject({ ok: false, error: expect.stringContaining("unresolved work") })
    else expect(body).toMatchObject({ ok: true })
  })
}

for (const action of ["reset", "delete"] as const) {
  it(`retains the original charge and retirement across ${action}, eviction and a successor hold`, async () => {
    const key = "C1:accounting-" + action
    const { now, hold, local, before, prior, bytes } = await accountingBeforeCleanup(key, "idle")
    await cleanup(key, action, 200)
    const cleared = await checkPassiveExport(key, now)
    expect(cleared.before.local.rows.has("state")).toBe(false)
    assertNoAccountingWrite(before.central.rows, cleared.before.central.rows)
    expect(cleared.records).toStrictEqual(prior.records.filter(row => row.kind !== "turn.lifecycle"))
    expect(cleared.bundle.complete).toBe(true)
    expect(cleared.bundle.unknowns).toEqual(prior.bundle.unknowns)

    const { conversationID, reservationID, costUSD } = hold
    expect(await postUsage("/reserve", { conversationID, reservationID, costUSD }, 409)).toMatchObject({ code: "reservation_retired" })
    assertNoAccountingWrite(before.central.rows, (await snapshot(key)).central.rows)
    const successor = await reserve(key, "successor")
    expect(successor.date).toBe(hold.date)
    const next = await storeTurn(key, successor, "running", now)
    expect(next.identity.turnID).not.toBe(local.identity.turnID)
    const active = await checkPassiveExport(key, now)
    expectHeld(active, successor, next)
    const retained = new Map(active.before.central.rows)
    retained.delete("reservation:" + conversationID)
    assertNoAccountingWrite(before.central.rows, retained)
    const added = new Set(["turn.lifecycle", "usage.hold", "usage.settlement"])
    expect(active.records.filter(row => !added.has(row.kind))).toStrictEqual(cleared.records)
    expect(canonicalJson(prior)).toBe(bytes)
  })

  it(`preserves the charged usage and paused hold across refused ${action} and eviction`, async () => {
    const key = "C1:accounting-refused-" + action
    const { now, hold, local, before, prior, bytes } = await accountingBeforeCleanup(key, "settling")
    await cleanup(key, action, 409)
    const result = await checkPassiveExport(key, now)
    expectHeld(result, hold, local)
    const { before: reopened, ...after } = result
    assertNoAccountingWrite(before.central.rows, reopened.central.rows)
    expect(after).toStrictEqual(prior)
    expect(canonicalJson(prior)).toBe(bytes)
  })
}
