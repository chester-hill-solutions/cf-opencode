import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readConversationAccountabilitySource, readSettingsAccountabilitySource } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import type { Conversation } from "../src/conversation"
import { operatorCoverageKey, operatorOwnerKey, operatorReceiptKey, type OperatorReconciliationProposal } from "../src/operator-reconciliation"
import { defaultSettings } from "../src/settings"
import { reservationRetirementKey } from "../src/settings-reservations"
import { ConversationStore, type ConversationState } from "../src/state"
import { ACCOUNTABILITY_EXPORT_ID } from "../tests/accountability-fixture"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { assertNoAccountingWrite } from "./helpers/qualification-ledger"

const API = { authorization: "Bearer test-token" }
const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
const sessionID = "ses_operator_control"

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

function fakeContainer(options: { waitStatus?: number; generation?: string; calls?: string[]; unknownContext?: boolean; priorOnly?: boolean; toolContinuation?: boolean; compaction?: boolean; pastTurn?: boolean; firstTurn?: boolean } = {}) {
  const generation = options.generation ?? "runtime-operator-generation"
  const now = Date.now() - (options.pastTurn ? 24 * 60 * 60_000 : 0)
  const messages = options.firstTurn ? [
    { id: "switch-operator", type: "model-switched", time: { created: now - 20_000 } },
    { id: "user-operator", type: "user", content: [{ type: "text", text: "private prompt" }], time: { created: now - 1000 } },
    { id: "assistant-operator", type: "assistant", content: [{ type: "text", text: "READY" }],
      time: { created: now - 500, completed: now }, finish: "stop", cost: 0.0017703, tokens: { input: 5885, output: 4 } },
  ] : options.priorOnly ? [
    { id: "baseline-operator", type: "assistant", content: [{ type: "text", text: "prior" }], time: { created: now - 3000, completed: now - 2500 }, finish: "stop", cost: 0.002, tokens: { input: 2, output: 2 } },
  ] : options.unknownContext ? [
    { id: "baseline-operator", type: "assistant", content: [{ type: "text", text: "prior" }], time: { created: now - 3000, completed: now - 2500 }, finish: "stop", cost: 0.002, tokens: { input: 2, output: 2 } },
    { id: "user-operator", type: "user", content: [{ type: "text", text: "private prompt" }], time: { created: now - 1000 } },
    { id: "idle-operator", type: "idle", error: { type: "provider.no-route", message: "unavailable" }, time: { created: now } },
  ] : [
    { id: "baseline-operator", type: "assistant", content: [{ type: "text", text: "prior" }], time: { created: now - 3000, completed: now - 2500 }, finish: "stop", cost: 0.002, tokens: { input: 2, output: 2 } },
    { id: "user-operator", type: "user", content: [{ type: "text", text: "private prompt" }], time: { created: now - 1000 } },
    ...(options.toolContinuation ? [{
      id: "assistant-tool", type: "assistant", content: [{ type: "tool", text: "" }],
      time: { created: now - 700, completed: now - 600 }, finish: "tool-calls", cost: 0.0005, tokens: { input: 50, output: 1 },
    }] : []),
    ...(options.compaction ? [{
      id: "compaction-operator", type: "compaction", time: { created: now - 800 }, cost: 0.003, tokens: { input: 100, output: 20 },
    }] : []),
    {
      id: "assistant-operator", type: "assistant", content: [{ type: "text", text: "READY" }],
      time: { created: now - 500, completed: now }, finish: "stop",
      cost: 0.0017703, tokens: { input: 5885, output: 4 },
    },
  ]
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      options.calls?.push(`${port}:${request.method}:${url.pathname}`)
      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/configure") return json({ ok: true })
        if (url.pathname === "/start") return json(accountingPolicyStart.opencodeGeneration === generation
          ? accountingPolicyStart
          : { ...accountingPolicyStart, opencodeGeneration: generation })
        return json({ error: "not found" }, 404)
      }
      if (url.pathname === "/api/config") return json(accountingPolicyConfig)
      if (url.pathname === `/api/experimental/session/${sessionID}/wait`) {
        return new Response(null, { status: options.waitStatus ?? 204 })
      }
      if (url.pathname === `/api/session/${sessionID}`) {
        return json({ data: { id: sessionID, location: { directory: "/workspace" }, time: { created: 1, updated: Date.now(), idle: Date.now() } } })
      }
      if (url.pathname === `/api/session/${sessionID}/context`) return json({ data: messages })
      if (url.pathname === `/api/session/${sessionID}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${sessionID}/form`) return json({ data: [] })
      if (url.pathname === "/api/permission/request") return json({ data: [] })
      if (url.pathname === "/api/event") return new Response(": connected\n\n", { headers: { "content-type": "text/event-stream" } })
      return json({ error: "not found" }, 404)
    },
  })
}

function internals(instance: Conversation) {
  return instance as unknown as {
    ctx: { id: { toString(): string } }
    transport?: (port: number) => { fetch(input: Request | string | URL): Promise<Response> }
  }
}

async function clearSettings(): Promise<void> {
  await runInDurableObject(settings(), async (_instance, state) => state.storage.deleteAll())
}

async function setup(key: string, options: { waitStatus?: number; generation?: string; calls?: string[]; unknownContext?: boolean; priorOnly?: boolean; toolContinuation?: boolean; compaction?: boolean; pastTurn?: boolean; firstTurn?: boolean; missingBaseline?: boolean } = {}) {
  const stub = env.CONVERSATION.getByName(key)
  return runInDurableObject(stub, async (instance, storage) => {
    await storage.storage.deleteAll()
    const conversationID = internals(instance).ctx.id.toString()
    const reservationID = `reservation-${key}`
    const hold = await settings().fetch("https://settings/usage/reserve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationID, reservationID, costUSD: 0.1 }),
    })
    expect(hold.ok).toBe(true)
    const reserved = await hold.json() as { date: string }
    await storage.storage.put("state", {
      sessionID,
      phase: "running",
      runStartedAt: Date.now() - (options.pastTurn ? 24 * 60 * 60_000 : 0) - 10_000,
      turnBaseline: options.missingBaseline || options.firstTurn ? undefined : "baseline-operator",
      budgetReservation: { reservationID, date: reserved.date, dispatched: true },
      seen: [], pending: {},
    } satisfies ConversationState)
    internals(instance).transport = fakeContainer(options)
    return { conversationID, reservationID, date: reserved.date }
  })
}

async function call(path: string, init: RequestInit = {}) {
  return SELF.fetch(`https://harness.test${path}`, { ...init, headers: { ...API, ...init.headers } })
}

function path(key: string, query: string) {
  return `/api/conversations/${encodeURIComponent(key)}/accounting/reconciliation${query}`
}

async function reconciliationSnapshot(key: string) {
  const local = await runInDurableObject(env.CONVERSATION.getByName(key), async (_, { storage }) => ({
    state: await storage.get<ConversationState>("state"), alarm: await storage.getAlarm(),
  }))
  const rows = await runInDurableObject(settings(), (_, { storage }) => storage.list())
  return { local, rows }
}

async function exportReconciliation(key: string, approval: OperatorReconciliationProposal, now: number) {
  const { conversationID, operator, approvalReference, evidenceReference, quiescence } = approval
  const scope = {
    tenantID: "default", agentID: "default", conversationKey: key,
    accountingConversationID: conversationID, contentMode: "metadata" as const,
  }
  const reject = vi.fn((): never => { throw new Error("Unexpected effect during metadata export") })
  const readOnly = <T extends DurableObjectStorage | DurableObjectTransaction>(storage: T) => new Proxy(storage, {
    get(target, field) {
      if (field === "list") return target.list.bind(target)
      if (field === "get") return target.get.bind(target)
      return reject()
    },
  })
  const conversation = await runInDurableObject(env.CONVERSATION.getByName(key), async (_, { storage }) => {
    const reader = readOnly(storage)
    const state = await new ConversationStore(reader).get()
    return readConversationAccountabilitySource(reader, state, { now, accountingConversationID: conversationID })
  })
  const central = await runInDurableObject(settings(), (_, { storage }) => storage.transaction(tx =>
    readSettingsAccountabilitySource(readOnly(tx), { conversationID, now })))
  const envelope = await exportAccountabilityBundle({
    scope, conversation, settings: central, exportID: ACCOUNTABILITY_EXPORT_ID, now,
  })
  const verified = await verifyAccountabilityBundle(envelope, {
    expected: scope, canaries: [operator, approvalReference, evidenceReference, quiescence.runtimeGeneration, "private prompt"],
  })
  expect(reject).not.toHaveBeenCalled()
  expect(verified.ok).toBe(true)
  expect(envelope.bundle.complete).toBe(true)
  return envelope
}

describe("operator reconciliation control plane", () => {
  beforeEach(clearSettings)

  it("requires API auth and validates the preview kind without touching central holds", async () => {
    const key = "C1:operator-auth"
    const seeded = await setup(key)
    expect((await SELF.fetch(`https://harness.test${path(key, "?kind=observed_actual")}`)).status).toBe(401)
    expect((await call(path(key, "?kind=estimate"))).status).toBe(400)
    const ledger = await (await settings().fetch(`https://settings/usage/cutover?conversationID=${encodeURIComponent(seeded.conversationID)}&reservationID=${seeded.reservationID}`)).json() as { holds: unknown[] }
    expect(ledger.holds).toHaveLength(1)
  })

  it("previews exact settled actuals and commits once, preserving receipt on retry", async () => {
    onTestFinished(() => { vi.useRealTimers() })
    const now = vi.getRealSystemTime()
    vi.setSystemTime(now)
    const key = "C1:operator-observed-control"
    const calls: string[] = []
    await runInDurableObject(settings(), (_, { storage }) => storage.put("settings", defaultSettings({})))
    const seeded = await setup(key, { calls })
    const previewResponse = await call(path(key, "?kind=observed_actual"))
    expect(previewResponse.status, await previewResponse.clone().text()).toBe(200)
    const preview = await previewResponse.json() as {
      canApply: boolean
      proposal: Omit<OperatorReconciliationProposal, "operator" | "approvalReference">
      evidence: Record<string, unknown>
      accounting: Record<string, unknown>
    }
    expect(preview).toMatchObject({ canApply: true, evidence: { assistantMessageID: "assistant-operator", usageDate: seeded.date } })
    expect(preview.proposal).toMatchObject({
      conversationID: seeded.conversationID, sessionID, reservationID: seeded.reservationID,
      originDate: seeded.date, usageDate: seeded.date, kind: "observed_actual",
      actualCostUSD: 0.0017703, input: 5885, output: 4, assistantMessageID: "assistant-operator",
    })
    expect(preview.accounting).toMatchObject({
      reservationUSD: 0.1,
      historicalOriginDateAttribution: { beforeUSD: 0.1, afterUSD: 0.0017703 },
      currentBudget: { reportedSpendBeforeUSD: 0, reportedSpendAfterUSD: 0.0017703, reservedBeforeUSD: 0.1, reservedAfterUSD: 0 },
    })
    expect(JSON.stringify(preview)).not.toContain("private prompt")
    expect(calls.some((entry) => entry.includes("/prompt"))).toBe(false)

    const proposal = {
      ...preview.proposal,
      operator: "reviewer@example.test",
      approvalReference: "approved-case-17",
    }
    const submit = () => call(path(key, ""), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(proposal),
    })
    const first = await submit()
    expect(first.status).toBe(200)
    const applied = await first.json() as { ok: boolean; localCleared: boolean; receipt: { receiptID: string } }
    expect(applied).toMatchObject({ ok: true, localCleared: true })
    const after = await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, storage) => ({
      state: await storage.storage.get<ConversationState>("state"),
      inner: await (await instance.fetch(new Request("https://conversation/recovery"))).json(),
    }))
    expect(after.state?.budgetReservation).toBeUndefined()
    expect(after.state?.phase).toBe("idle")
    expect(after.state?.operatorReconciliation).toMatchObject({ receiptID: applied.receipt.receiptID, kind: "observed_actual" })
    const { receiptID } = applied.receipt
    expect(receiptID).toBe(proposal.receiptID)
    expect(after.inner).toMatchObject({ local: { operatorReconciliation: { receiptID } } })

    const newerReservationID = "newer-reservation-after-reconciliation"
    const newerHold = await settings().fetch("https://settings/usage/reserve", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationID: seeded.conversationID, reservationID: newerReservationID, costUSD: 0.1 }),
    })
    expect(newerHold.ok).toBe(true)
    const newerDate = (await newerHold.json() as { date: string }).date
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => {
      await storage.storage.put("state", {
        ...(await storage.storage.get<ConversationState>("state")),
        budgetReservation: { reservationID: newerReservationID, date: newerDate, dispatched: true },
      })
    })
    const successor = { conversationID: seeded.conversationID, reservationID: newerReservationID, date: newerDate, costUSD: 0.1 }
    const retirement = { ...seeded, operatorReceiptID: receiptID, released: true, reason: "released" }
    const before = await reconciliationSnapshot(key)
    expect(before.local.state?.budgetReservation).toMatchObject({ reservationID: newerReservationID, date: newerDate, dispatched: true })
    expect(before.rows.get("reservation:" + seeded.conversationID)).toMatchObject(successor)
    expect(before.rows.get(operatorReceiptKey(receiptID))).toMatchObject(proposal)
    expect(before.rows.get(reservationRetirementKey(seeded.conversationID, seeded.reservationID))).toMatchObject(retirement)

    const staleReplay = async () => {
      const retry = await submit()
      expect(retry.status).toBe(409)
      expect(await retry.json()).toEqual({ error: "central receipt exists, but the local owner or work changed" })
    }
    const runtimeCalls = [...calls]
    await staleReplay()
    expect(calls).toEqual(runtimeCalls)
    const retainedNewOwner = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => storage.storage.get<ConversationState>("state"))
    expect(retainedNewOwner?.budgetReservation).toMatchObject({ reservationID: newerReservationID, date: newerDate })

    await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    await evictDurableObject(settings())
    const unexpectedRuntime = vi.fn((): never => { throw new Error("Unexpected runtime access during replay") })
    await runInDurableObject(env.CONVERSATION.getByName(key), instance => { internals(instance).transport = unexpectedRuntime })
    const exported = await exportReconciliation(key, proposal, now)
    const rows = (kind: string) => exported.records.filter(row => row.kind === kind)
    expect(exported.bundle.unknowns).toEqual({ unresolvedHoldCount: 1, unknownCostCount: 0, unreconciledFlag: false })
    expect(rows("usage.hold")).toMatchObject([{ source: { store: "settings" }, payload: { ...successor, state: "held" } }])
    expect(rows("usage.settlement")).toMatchObject([{ payload: {
      state: "hold", sessionID, turnID: null, holdActive: true, holdDispatched: true, reservationID: newerReservationID,
      operatorReconciliation: { receiptID, reservationID: seeded.reservationID, kind: "observed_actual" },
    } }])
    const usage = { input: 5885, output: 4, costUSD: 0.0017703 }
    const { conversationID, reservationID, date } = seeded
    expect(rows("usage.aggregate")).toMatchObject([{ payload: { ...usage, conversationID, date, sourced: true } }])
    expect(rows("usage.model_call")).toMatchObject([{ payload: {
      ...usage, conversationID, sessionID, date, assistantMessageID: "assistant-operator",
      sourceKind: "operator_observed", operatorReceiptID: receiptID, sourceID: `operator-reconciliation:${receiptID}`,
    } }])
    expect(rows("usage.reconciliation")).toMatchObject([{
      payload: { conversationID, sessionID, reservationID, receiptID, kind: "observed_actual", actualCostUSD: usage.costUSD },
      redactions: ["evidenceReference", "approvalReference", "operator", "quiescence"].map(field => ({ field, omitted: true })),
    }])
    expect(rows("usage.retirement")).toMatchObject([{ payload: retirement }])
    expect(rows("policy.snapshot")).toHaveLength(1)
    expect(exported.records).toHaveLength(7)
    expect(JSON.stringify(exported)).not.toContain("READY")
    await staleReplay()
    expect(await exportReconciliation(key, proposal, now)).toStrictEqual(exported)
    const reopened = await reconciliationSnapshot(key)
    assertNoAccountingWrite(before.rows, reopened.rows)
    expect(reopened.local).toStrictEqual(before.local)

    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => {
      await storage.storage.put("state", { ...(await storage.storage.get<ConversationState>("state")), budgetReservation: undefined })
    })
    const replay = await submit()
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ ok: true, replayed: true, localCleared: false })
    const ledger = await (await settings().fetch(`https://settings/usage/cutover?conversationID=${encodeURIComponent(seeded.conversationID)}&reservationID=${seeded.reservationID}`)).json() as { retirement?: { operatorReceiptID?: string } }
    expect(ledger.retirement?.operatorReceiptID).toBe(applied.receipt.receiptID)
    assertNoAccountingWrite(before.rows, (await reconciliationSnapshot(key)).rows)
    expect(unexpectedRuntime).not.toHaveBeenCalled()
  })

  it("keeps unknown previews null and refuses when native wait cannot be verified", async () => {
    const key = "C1:operator-unknown-control"
    const seeded = await setup(key, { waitStatus: 503 })
    const failed = await call(path(key, "?kind=acknowledged_unknown"))
    expect(failed.status).toBe(409)
    const stateAfterFailure = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => storage.storage.get<ConversationState>("state"))
    expect(stateAfterFailure?.budgetReservation).toMatchObject({ reservationID: seeded.reservationID, dispatched: true })

    const retryKey = "C1:operator-unknown-preview"
    const retrySeed = await setup(retryKey, { unknownContext: true })
    const preview = await (await call(path(retryKey, "?kind=acknowledged_unknown"))).json() as { proposal: Record<string, unknown>; accounting: Record<string, unknown> }
    expect(preview.proposal).toMatchObject({ kind: "acknowledged_unknown", usageDate: null, actualCostUSD: null, input: null, output: null })
    expect(preview.proposal).not.toHaveProperty("assistantMessageID")
    expect(preview.accounting).toMatchObject({ reservationUSD: 0.1, currentBudget: { reservedBeforeUSD: 0.2, reservedAfterUSD: 0.1 } })
    const before = await settings().fetch(`https://settings/usage/cutover?conversationID=${encodeURIComponent(retrySeed.conversationID)}&reservationID=${retrySeed.reservationID}`)
    expect(((await before.json()) as { holds: unknown[] }).holds).toHaveLength(1)

    const proposal = { ...preview.proposal, operator: "reviewer@example.test", approvalReference: "unknown-approved-1", acceptUnknownRisk: true }
    const applied = await call(path(retryKey, ""), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(proposal) })
    expect(applied.status).toBe(200)
    expect(await applied.json()).toMatchObject({ ok: true, localCleared: true, receipt: { kind: "acknowledged_unknown", actualCostUSD: null } })
    const recovery = await (await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(retryKey)}/recovery`, { headers: API })).json() as {
      local: { historicalUsageUnreconciled: boolean; operatorReconciliation: { kind: string; actualCostUSD: number | null } }
    }
    expect(recovery.local).toMatchObject({ historicalUsageUnreconciled: true, operatorReconciliation: { kind: "acknowledged_unknown", actualCostUSD: null } })
    const usageToday = await (await settings().fetch("https://settings/usage/today")).json() as Record<string, unknown>
    expect(usageToday).toMatchObject({ historicalUsageUnreconciled: true, unknownReconciliationCount: 1 })
  })

  it("exports the original hold's acknowledged unknown after Conversation interruption and Settings eviction without charging or applying twice", async () => {
    onTestFinished(() => { vi.useRealTimers() })
    vi.setSystemTime(vi.getRealSystemTime())
    const key = "C1:operator-unknown-export"
    const calls: string[] = []
    await runInDurableObject(settings(), (_, { storage }) => storage.put("settings", defaultSettings({})))
    const owner = await setup(key, { unknownContext: true, calls })
    const { conversationID, reservationID, date } = owner
    const preview = await call(path(key, "?kind=acknowledged_unknown"))
    expect(preview.status).toBe(200)
    const { proposal } = await preview.json() as { proposal: Omit<OperatorReconciliationProposal, "operator" | "approvalReference"> }
    const { receiptID, evidenceSHA256 } = proposal
    const unknown = { kind: "acknowledged_unknown", actualCostUSD: null, usageDate: null }
    expect(proposal).toMatchObject({ ...unknown, conversationID, sessionID, reservationID, originDate: date, input: null, output: null })
    expect(proposal).not.toHaveProperty("acceptUnknownRisk")
    expect(evidenceSHA256).toBe(proposal.quiescence.contextDigest)
    const reviewed = { ...proposal, operator: "CANARY_operator", approvalReference: "CANARY_approval" }
    const approval = { ...reviewed, acceptUnknownRisk: true as const }
    const apply = (body: OperatorReconciliationProposal) => call(path(key, ""), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const held = await reconciliationSnapshot(key)
    const refusal = await apply(reviewed)
    expect(refusal.status).toBe(400)
    expect(await refusal.json()).toEqual({
      error: "acknowledged_unknown requires null amounts, no assistant id, and acceptUnknownRisk true",
    })
    const before = await exportReconciliation(key, approval, Date.now())
    expect(before.records).toHaveLength(3)
    expect(before.records.filter(row => row.kind === "usage.hold")).toMatchObject([{ payload: { ...owner, state: "held", costUSD: 0.1 } }])
    expect(before.records.filter(row => row.kind === "usage.settlement")).toMatchObject([{
      payload: { state: "hold", sessionID, reservationID, holdActive: true, holdDispatched: true, operatorReconciliation: null },
    }])
    expect(before.bundle.unknowns).toEqual({ unknownCostCount: 0, unresolvedHoldCount: 1, unreconciledFlag: false })
    const refused = await reconciliationSnapshot(key)
    expect(refused.local).toStrictEqual(held.local)
    assertNoAccountingWrite(held.rows, refused.rows)
    expect(calls.filter(entry => entry.endsWith("/wait"))).toHaveLength(1)

    const response = await apply(approval)
    expect(response.status).toBe(200)
    const marker = { ...unknown, receiptID, reservationID }
    const retirement = { ...owner, operatorReceiptID: receiptID, released: true, reason: "released" }
    expect(await response.json()).toMatchObject({ ok: true, localCleared: true, replayed: false, receipt: marker, retirement })
    const closed = await reconciliationSnapshot(key)
    expect(closed.local.state).toMatchObject({ phase: "idle", sessionID, operatorReconciliation: marker })
    expect(closed.local.state?.budgetReservation).toBeUndefined()
    expect(closed.rows.has("reservation:" + conversationID)).toBe(false)
    expect(closed.rows.get(operatorOwnerKey(conversationID, reservationID))).toBe(receiptID)
    expect(closed.rows.get(operatorReceiptKey(receiptID))).toMatchObject(approval)
    expect(closed.rows.get(reservationRetirementKey(conversationID, reservationID))).toMatchObject(retirement)
    expect([...closed.rows.keys()].filter(name => name.startsWith("usage:") || name.startsWith("usage-source:"))).toEqual([])
    expect(calls.filter(entry => entry.endsWith("/wait"))).toHaveLength(2)
    expect(calls.some(entry => entry.includes("/prompt"))).toBe(false)

    await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    await evictDurableObject(settings())
    const unexpectedRuntime = vi.fn((): never => { throw new Error("Unexpected runtime action after reconciliation") })
    await runInDurableObject(env.CONVERSATION.getByName(key), instance => { internals(instance).transport = unexpectedRuntime })
    const now = Date.now()
    const after = await exportReconciliation(key, approval, now)
    // An acknowledged liability is still unknown. There is no usage row to count as unpriced.
    expect(after.bundle.unknowns).toEqual({ unknownCostCount: 0, unresolvedHoldCount: 0, unreconciledFlag: true })
    const rows = (kind: string) => after.records.filter(row => row.kind === kind)
    expect(after.records).toHaveLength(4)
    expect(rows("policy.snapshot")).toHaveLength(1)
    expect(rows("usage.settlement")).toMatchObject([{ payload: {
      state: "reconciled", sessionID, turnID: null, reservationID: null,
      holdActive: false, holdDispatched: null, operatorReconciliation: marker,
    } }])
    expect(rows("usage.retirement")).toMatchObject([{ payload: retirement }])
    expect(rows("usage.reconciliation")).toMatchObject([{
      payload: { ...marker, conversationID, sessionID, originDate: date, input: null, output: null, assistantMessageID: null, evidenceSHA256 },
      redactions: [
        ...["evidenceReference", "approvalReference", "operator"].map(field => ({
          field, class: "content", rule: "omit_reference_text", omitted: true,
        })),
        { field: "quiescence", class: "metadata", rule: "redact_unrecorded_fields", omitted: true },
      ],
    }])
    expect(unexpectedRuntime).not.toHaveBeenCalled()
    await evictDurableObject(env.CONVERSATION.getByName(key))
    await runInDurableObject(env.CONVERSATION.getByName(key), instance => { internals(instance).transport = unexpectedRuntime })
    expect(await exportReconciliation(key, approval, now)).toStrictEqual(after)
    expect(unexpectedRuntime).not.toHaveBeenCalled()
    const replay = await apply(approval)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ ok: true, localCleared: false, replayed: true, receipt: marker, retirement })
    expect(await exportReconciliation(key, approval, now)).toStrictEqual(after)
    const reopened = await reconciliationSnapshot(key)
    expect(reopened.local).toStrictEqual(closed.local)
    // The route may update the conversation index through waitUntil. The ledger must not change.
    assertNoAccountingWrite(closed.rows, reopened.rows)
    expect(unexpectedRuntime).not.toHaveBeenCalled()
  })

  it("exports observed usage once for the original assistant and retired hold across restart and replay", async () => {
    onTestFinished(() => { vi.useRealTimers() })
    const now = vi.getRealSystemTime()
    vi.setSystemTime(now)
    const key = "C1:operator-observed-export"
    const calls: string[] = []
    await runInDurableObject(settings(), (_, { storage }) => storage.put("settings", defaultSettings({})))
    const owner = await setup(key, { calls })
    const { conversationID, reservationID, date } = owner
    const preview = await call(path(key, "?kind=observed_actual"))
    expect(preview.status).toBe(200)
    const { proposal } = await preview.json() as { proposal: Omit<OperatorReconciliationProposal, "operator" | "approvalReference"> }
    const { receiptID } = proposal
    const assistantMessageID = "assistant-operator"
    const usage = { costUSD: 0.0017703, input: 5885, output: 4 }
    const marker = { kind: "observed_actual", receiptID, reservationID, usageDate: date, actualCostUSD: usage.costUSD }
    const observed = {
      ...marker, conversationID, sessionID, originDate: date, assistantMessageID,
      input: usage.input, output: usage.output, evidenceSHA256: proposal.quiescence.contextDigest,
    }
    expect(proposal).toMatchObject(observed)
    expect(proposal).not.toHaveProperty("acceptUnknownRisk")
    const approval = { ...proposal, operator: "CANARY_reviewer", approvalReference: "CANARY_observed" }
    const apply = () => call(path(key, ""), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(approval),
    })
    const held = await reconciliationSnapshot(key)
    expect(held.local.state?.budgetReservation).toMatchObject({ reservationID, date, dispatched: true })
    expect(held.rows.get("reservation:" + conversationID)).toMatchObject({ ...owner, costUSD: 0.1 })

    const result = await apply()
    expect(result.status).toBe(200)
    const retirement = { ...owner, reason: "released", released: true, operatorReceiptID: receiptID }
    expect(await result.json()).toMatchObject({ ok: true, localCleared: true, replayed: false, receipt: marker, retirement })
    expect(calls.filter(entry => entry.endsWith("/wait"))).toHaveLength(2)
    expect(calls.some(entry => entry.includes("/prompt"))).toBe(false)

    const closed = await reconciliationSnapshot(key)
    expect(closed.local.state).toMatchObject({ sessionID, phase: "idle", operatorReconciliation: marker })
    expect(closed.local.state?.budgetReservation).toBeUndefined()
    expect(closed.rows.has("reservation:" + conversationID)).toBe(false)
    expect(closed.rows.get(operatorOwnerKey(conversationID, reservationID))).toBe(receiptID)
    expect(closed.rows.get(operatorReceiptKey(receiptID))).toMatchObject(approval)
    expect(closed.rows.get(reservationRetirementKey(conversationID, reservationID))).toMatchObject(retirement)
    expect(closed.rows.get(operatorCoverageKey(conversationID, sessionID, assistantMessageID))).toMatchObject({
      ...usage, assistantMessageID, receiptID, conversationID, sessionID, date,
    })
    const sourceID = `operator-reconciliation:${receiptID}`
    const source = { ...usage, date, assistantMessageID, sourceKind: "operator_observed", operatorReceiptID: receiptID }
    const aggregate = { ...usage, sourced: true }
    const sourceKey = "usage-source:" + JSON.stringify([conversationID, sessionID, sourceID])
    const aggregateKey = `usage:${date}:${conversationID}`
    expect([...closed.rows.keys()].filter(name => name.startsWith("usage-source:"))).toEqual([sourceKey])
    expect([...closed.rows.keys()].filter(name => name.startsWith("usage:"))).toEqual([aggregateKey])
    expect(closed.rows.get(sourceKey)).toMatchObject(source)
    expect(closed.rows.get(aggregateKey)).toMatchObject(aggregate)

    await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    await evictDurableObject(settings())
    const unexpectedRuntime = vi.fn((): never => { throw new Error("Unexpected runtime access after observed usage") })
    await runInDurableObject(env.CONVERSATION.getByName(key), instance => { internals(instance).transport = unexpectedRuntime })
    const after = await exportReconciliation(key, approval, now)
    expect(after.bundle.unknowns).toEqual({ unknownCostCount: 0, unresolvedHoldCount: 0, unreconciledFlag: false })
    const rows = (kind: string) => after.records.filter(row => row.kind === kind)
    expect(after.records).toHaveLength(6)
    expect(rows("policy.snapshot")).toHaveLength(1)
    expect(rows("usage.settlement")).toMatchObject([{ payload: {
      state: "reconciled", sessionID, turnID: null, holdActive: false,
      reservationID: null, holdDispatched: null, operatorReconciliation: marker,
    } }])
    expect(rows("usage.retirement")).toMatchObject([{ payload: retirement }])
    expect(rows("usage.reconciliation")).toMatchObject([{
      payload: observed,
      redactions: ["evidenceReference", "approvalReference", "operator", "quiescence"].map(field => ({ field, omitted: true })),
    }])
    expect(JSON.stringify(after)).not.toContain("READY")
    expect(rows("usage.model_call")).toMatchObject([{ payload: { ...source, conversationID, sessionID, sourceID } }])
    expect(rows("usage.aggregate")).toMatchObject([{ payload: { ...aggregate, conversationID, date, legacyOpening: null } }])

    const replay = await apply()
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ ok: true, replayed: true, localCleared: false, receipt: marker, retirement })
    expect(await exportReconciliation(key, approval, now)).toStrictEqual(after)
    const reopened = await reconciliationSnapshot(key)
    assertNoAccountingWrite(closed.rows, reopened.rows)
    expect(reopened.local).toStrictEqual(closed.local)
    expect(unexpectedRuntime).not.toHaveBeenCalled()
  })

  it.each([
    ["multi-step assistant usage", { toolContinuation: true }],
    ["compaction usage", { compaction: true }],
    ["prior-turn-only context", { priorOnly: true }],
    ["missing turn baseline", { missingBaseline: true }],
  ] as const)("blocks observed import for %s without touching the hold", async (label, options) => {
    const key = `C1:operator-ambiguous-${label.replaceAll(" ", "-")}`
    const seeded = await setup(key, options)
    const response = await call(path(key, "?kind=observed_actual"))
    expect(response.status).toBe(409)
    const state = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => storage.storage.get<ConversationState>("state"))
    expect(state?.budgetReservation).toMatchObject({ reservationID: seeded.reservationID, dispatched: true })
    const ledger = await settings().fetch(`https://settings/usage/cutover?conversationID=${encodeURIComponent(seeded.conversationID)}&reservationID=${seeded.reservationID}`)
    expect(((await ledger.json()) as { holds: unknown[] }).holds).toHaveLength(1)
  })

  it("labels first-turn actual attribution as context-and-timing evidence", async () => {
    const key = "C1:operator-first-turn"
    const seeded = await setup(key, { firstTurn: true })
    const response = await call(path(key, "?kind=observed_actual"))
    expect(response.status).toBe(200)
    const preview = await response.json() as { proposal: Record<string, unknown>; evidence: Record<string, unknown> }
    expect(preview.proposal).toMatchObject({ kind: "observed_actual", assistantMessageID: "assistant-operator" })
    expect(preview.evidence).toMatchObject({
      source: "first_turn_context_and_timing",
      attributionLimit: expect.stringContaining("no prompt ID proves exclusivity"),
    })
    expect(preview.proposal).toMatchObject({ conversationID: seeded.conversationID })
  })

  it("subtracts a past-origin reservation from current reserved funds without changing today's actual spend", async () => {
    const key = "C1:operator-past-origin"
    const seeded = await setup(key, { pastTurn: true })
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000).toISOString().slice(0, 10)
    const today = new Date().toISOString().slice(0, 10)
    await runInDurableObject(settings(), async (_instance, runtime) => {
      const hold = await runtime.storage.get<Record<string, unknown>>(`reservation:${seeded.conversationID}`)
      await runtime.storage.put(`reservation:${seeded.conversationID}`, { ...hold, date: yesterday })
    })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
      const state = await runtime.storage.get<ConversationState>("state")
      await runtime.storage.put("state", {
        ...state,
        budgetReservation: { ...state?.budgetReservation, date: yesterday },
      })
    })
    const unrelated = await settings().fetch("https://settings/usage/reserve", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationID: "unrelated-current-reservation", reservationID: "unrelated-today", costUSD: 0.1 }),
    })
    expect(unrelated.ok).toBe(true)
    const response = await call(path(key, "?kind=observed_actual"))
    expect(response.status).toBe(200)
    const preview = await response.json() as { proposal: Record<string, unknown>; accounting: Record<string, any> }
    expect(preview.proposal).toMatchObject({ originDate: yesterday, usageDate: yesterday })
    expect(preview.accounting.currentBudget).toMatchObject({
      date: today, reportedSpendBeforeUSD: 0, reportedSpendAfterUSD: 0,
      reservedBeforeUSD: 0.2, reservedAfterUSD: 0.1,
    })
  })

  it("rejects queued or stale proposals without changing a hold", async () => {
    const key = "C1:operator-queued"
    const seeded = await setup(key)
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => {
      await storage.storage.put("state", {
        ...(await storage.storage.get<ConversationState>("state")),
        queue: [{ id: "q-later", enqueuedAt: 1, source: "http", text: "later", attempts: 0 }],
      })
    })
    const blocked = await call(path(key, "?kind=observed_actual"))
    expect(blocked.status).toBe(409)
    const state = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => storage.storage.get<ConversationState>("state"))
    expect(state?.budgetReservation).toMatchObject({ reservationID: seeded.reservationID, dispatched: true })
    expect(state?.queue?.[0]?.text).toBe("later")
  })

  it("rejects a stale reviewed local snapshot without retiring the central hold", async () => {
    const key = "C1:operator-stale-review"
    const seeded = await setup(key)
    const preview = await (await call(path(key, "?kind=observed_actual"))).json() as { proposal: Record<string, unknown> }
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => {
      await storage.storage.put("state", {
        ...(await storage.storage.get<ConversationState>("state")),
        settlementError: "changed after preview",
      })
    })
    const stale = await call(path(key, ""), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...preview.proposal, operator: "reviewer@example.test", approvalReference: "stale-review" }),
    })
    expect(stale.status).toBe(409)
    const local = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, storage) => storage.storage.get<ConversationState>("state"))
    expect(local?.budgetReservation).toMatchObject({ reservationID: seeded.reservationID, dispatched: true })
    const central = await (await settings().fetch(`https://settings/usage/cutover?conversationID=${encodeURIComponent(seeded.conversationID)}&reservationID=${seeded.reservationID}`)).json() as { holds: unknown[] }
    expect(central.holds).toHaveLength(1)
  })
})
