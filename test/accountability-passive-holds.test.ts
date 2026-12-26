import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { PERMISSION_DECISION_RECEIPT_RETENTION_MS, recordPermissionDecision } from "../src/accountability/permission-receipts"
import { readConversationAccountabilitySource, readSettingsAccountabilitySource, type AccountabilityReadStorage } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { defaultSettings } from "../src/settings"
import { Settings } from "../src/settings-do"
import { ConversationStore, type ConversationState } from "../src/state"
import { newTurn } from "../src/turns"
import { ACCOUNTABILITY_EXPORT_ID } from "../tests/accountability-fixture"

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

async function seedHold(key: string, scenario: Scenario) {
  const conversationID = env.CONVERSATION.idFromName(key).toString()
  const reservationID = "hold-" + scenario
  const costUSD = 0.1
  const response = await settings().fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID, reservationID, costUSD }),
  })
  expect(response.status).toBe(200)
  const { date } = await response.json<{ date: string }>()
  const hold = { conversationID, reservationID, costUSD, date }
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

async function snapshot(key: string) {
  const local = await runInDurableObject(conversation(key), async (_, { storage }) => {
    const table = storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'cf_agents_jobs'").toArray()
    const jobs = table.length ? storage.sql.exec("SELECT * FROM cf_agents_jobs ORDER BY id").toArray() : []
    return { rows: await storage.list(), alarm: await storage.getAlarm(), jobs }
  })
  const central = await runInDurableObject(settings(), async (_, { storage }) => ({
    rows: await storage.list(), alarm: await storage.getAlarm(),
  }))
  return { local, central }
}

// Record attempts even when a reader catches the error or a transaction would roll back.
function guard<T extends AccountabilityReadStorage>(storage: T, reject: (effect: string) => never) {
  return new Proxy(storage, {
    get(target, key) {
      if (key === "get") return target.get.bind(target)
      if (key === "list") return target.list.bind(target)
      return reject(String(key))
    },
  })
}

async function readBundle(key: string, now: number) {
  const accountingConversationID = env.CONVERSATION.idFromName(key).toString()
  const scope = { tenantID: "default", agentID: "default", conversationKey: key, accountingConversationID, contentMode: "metadata" as const }
  const attempts: string[] = []
  function reject(effect: string): never {
    attempts.push(effect)
    throw new Error("Unexpected export effect: " + effect)
  }
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() => reject("outbound"))
  const accounting = vi.spyOn(Settings.prototype, "fetch").mockImplementation(() => reject("Settings request"))
  try {
    const local = await runInDurableObject(conversation(key), async (instance, { storage }) => {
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

async function checkPassiveExport(key: string, now: number) {
  const before = await snapshot(key)
  const envelope = await readBundle(key, now)
  expect(await snapshot(key)).toStrictEqual(before)
  await evictDurableObject(conversation(key))
  await evictDurableObject(settings())
  expect(await snapshot(key)).toStrictEqual(before)
  expect(await readBundle(key, now)).toStrictEqual(envelope)
  expect(await snapshot(key)).toStrictEqual(before)
  return { before, ...envelope }
}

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
