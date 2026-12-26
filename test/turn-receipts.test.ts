import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { beforeAll, expect, it, vi } from "vitest"
import type { ConversationQuota } from "../src/conversation/quota"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { quotaRefusal } from "../src/tenancy-quota-contract"
import { admitTurn, newTurn, turnDigest, TURN_KEY_LIMIT, TURN_RETENTION_COUNT, TURN_RETENTION_MS } from "../src/turns"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const week = 7 * 24 * 60 * 60 * 1000
const key = "lost-acknowledgement"
const order = { goal: "private fixture goal", context: "private fixture context" }

let tenantToken = ""
beforeAll(async () => { tenantToken = await defaultTenantKey(env) })

function request(conversation: string, suffix: "" | "/replay", text = order.goal, token = tenantToken) {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey(conversation))}/messages${suffix}`, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ text, idempotencyKey: key, workOrder: { context: order.context } }),
  })
}

async function fillHistory(store: ConversationStore, count: number, keyed: boolean) {
  // Fill through the production sweep without hundreds of SQLite round trips.
  let state = await store.get()
  for (let index = 1; index <= count; index++) {
    const turn = newTurn({ state: "completed", delivery: "queue", digest: "later-" + index })
    const { next } = admitTurn(state, turn, { key: keyed ? "later-" + index : undefined })
    if (!next) throw new Error("Expected a distinct submission")
    state = next
  }
  await store.patch({ turns: state.turns, turnKeys: state.turnKeys })
}

it("replays a lost acknowledgement through detail pruning and restart until exactly seven days", async () => {
  const conversation = "retained-submission"
  const stub = () => env.CONVERSATION.getByName(defaultConversationKey(conversation))
  const acceptedAt = Date.now()
  const digest = await turnDigest({ text: order.goal, delivery: "queue", workOrder: order })
  const fresh = () => newTurn({ state: "accepted", delivery: "queue", digest })
  const clock = vi.spyOn(Date, "now").mockReturnValue(acceptedAt)
  const original = fresh()
  try {
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      expect((await store.beginTurn(original, { key, workOrder: order })).kind).toBe("created")
      await store.transitionTurn(original.id, { state: "completed", finishedAt: acceptedAt })
      expect(await store.turnWorkOrder({ ...original, hasWorkOrder: true })).toEqual(order)
      await fillHistory(store, TURN_RETENTION_COUNT, false)
    })

    // A read can reach the retention boundary before the next write sweeps history.
    clock.mockReturnValue(acceptedAt + TURN_RETENTION_MS)
    const beforeSweep = await request(conversation, "/replay")
    expect(beforeSweep.status).toBe(200)
    expect(await beforeSweep.json()).toMatchObject({ replayed: true, turn: { id: original.id } })
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
      expect(await store.getTurn(original.id)).toBeUndefined()
      const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
      expect([...receipts.values()]).toMatchObject([{ id: original.id, digest, state: "completed", acceptedAt }])
      expect((await runtime.storage.list({ prefix: "submissionExpiry:" })).size).toBe(1)
      const persisted = JSON.stringify([...(await runtime.storage.list())])
      expect(persisted).not.toContain(key)
      expect(persisted).not.toContain(order.goal)
      expect(persisted).not.toContain(order.context)
      await store.patch({ sessionID: "unrelated-session" })
    })
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)

    clock.mockReturnValue(acceptedAt + week - 1)
    expect((await request(conversation, "/replay", order.goal, "wrong-token")).status).toBe(401)
    expect((await request("other-conversation", "/replay")).status).toBe(410)
    const replies = await Promise.all([request(conversation, "/replay"), request(conversation, ""), request(conversation, "")])
    for (const response of replies) {
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body).toMatchObject({ replayed: true, duplicate: true, turn: { id: original.id, state: "completed" } })
      expect(body).not.toHaveProperty("turn.workOrder")
      expect(JSON.stringify(body)).not.toContain("unrelated-session")
    }
    for (const suffix of ["", "/replay"] as const) {
      const conflict = await request(conversation, suffix, "different goal")
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: original.id })
    }
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      expect(await store.beginTurn(fresh(), { key })).toMatchObject({ kind: "replayed", turn: { id: original.id } })
      const state = await store.get()
      expect(state.queue).toEqual([])
      expect(state.budgetReservation).toBeUndefined()
      expect(state.turns).toHaveLength(TURN_RETENTION_COUNT)
    })

    clock.mockReturnValue(acceptedAt + week)
    expect((await request(conversation, "/replay")).status).toBe(410)
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      // The expired lookup is read-only. Admission collects the row and its expiry marker.
      expect((await runtime.storage.list({ prefix: "submissionReceipt:" })).size).toBe(1)
      const next = fresh()
      expect(await store.beginTurn(next, { key })).toMatchObject({ kind: "created", turn: { id: next.id } })
      expect((await runtime.storage.list({ prefix: "submissionReceipt:" })).size).toBe(0)
      expect((await runtime.storage.list({ prefix: "submissionExpiry:" })).size).toBe(0)
    })
  } finally { clock.mockRestore() }
})

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")

async function beginKeyedDispatch(runtime: DurableObjectState, verified: boolean, sessionID: string, startedAt: number) {
  const digest = await turnDigest({ text: order.goal, delivery: "queue", workOrder: order })
  const acceptedAt = Date.now() - TURN_RETENTION_MS - 60_000
  const turn = newTurn({ state: "running", delivery: "queue", digest, acceptedAt })
  const conversationID = runtime.id.toString(), reservationID = "hold-" + turn.id
  const hold = await settings().fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID, reservationID, costUSD: 0.1 }),
  })
  expect(hold.ok).toBe(true)
  const { date } = await hold.json<{ date: string }>()
  const store = new ConversationStore(runtime.storage)
  const active = { ...turn, startedAt, sessionID, reservationID, executionBaseline: 0 }
  expect((await store.beginTurn(active, { active: true, key, workOrder: order })).kind).toBe("created")
  await store.patch({ phase: "running", sessionID, runStartedAt: startedAt, budgetReservation: { reservationID, date, dispatched: true } })
  if (verified) {
    await store.markTurnStopRequested(turn.id)
    await store.patch({ usageExecution: { sessionID, startedSeq: 1, latestStepSeq: 2, terminalSeq: 3, terminalOutcome: "interrupted" } })
    await store.observeTurnStop(turn.id)
  }
  return { id: turn.id, reservationID, conversationID, date }
}

async function abandonKeyedTurn(name: string, verified: boolean) {
  return runInDurableObject(env.CONVERSATION.getByName(name), async (instance, runtime) => {
    const dispatch = await beginKeyedDispatch(runtime, verified, "private-session", Date.now() - TURN_TIMEOUT_MS - 60_000)
    // Exercise the stop without acquiring a native lease for the synthetic container.
    instance.transport = () => { throw new Error("Recovery and replay must not borrow a runtime") }
    const container = { running: true, async destroy() { this.running = false }, async setInactivityTimeout() {} }
    Object.defineProperty(Reflect.get(instance, "ctx") as object, "container", { configurable: true, value: container })
    const recovery = "https://conversation/recovery"
    const { snapshotID } = await (await instance.fetch(new Request(recovery))).json<{ snapshotID: string }>()
    const result = await instance.fetch(new Request(recovery, {
      method: "POST", body: JSON.stringify({ action: "abandon", expectedSnapshotID: snapshotID }),
    }))
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ abandoned: true })
    expect(container.running).toBe(false)
    return dispatch
  })
}

it.each([false, true])("keeps usage unknown on pruned operator abandonment (verified stop=%s)", async verified => {
  const conversation = "abandon-replay-" + verified
  const name = defaultConversationKey(conversation)
  const { id, reservationID, conversationID } = await abandonKeyedTurn(name, verified)
  const detail = () => SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(name)}/turns/${id}`, {
    headers: { authorization: "Bearer " + tenantToken },
  })
  const expected = {
    id, state: verified ? "cancelled" : "failed", accounting: { state: "unknown" },
    cancellation: { requested: true, observedStop: verified, settled: true },
  }
  const checkReplay = async () => {
    for (const suffix of ["/replay", ""] as const) {
      const response = await request(conversation, suffix)
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body).toMatchObject({ replayed: true, duplicate: true, turn: expected })
      if (verified) expect(body).not.toHaveProperty("turn.failureReason")
      else expect(body).toHaveProperty("turn.failureReason", "operator_abandoned")
    }
  }
  expect(await (await detail()).json()).toMatchObject({ turn: expected })
  await checkReplay()
  const stub = () => env.CONVERSATION.getByName(name)
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await fillHistory(store, TURN_RETENTION_COUNT - 1, false)
    await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
    expect(await store.getTurn(id)).toBeUndefined()
    const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
    expect([...receipts.values()]).toMatchObject([{ id }])
    expect(JSON.stringify([...receipts])).not.toContain("private")
  })
  await evictDurableObject(stub())
  const missing = await detail()
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ error: "unknown_turn" })
  await checkReplay()
  for (const suffix of ["/replay", ""] as const) {
    const conflict = await request(conversation, suffix, "different goal")
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: id })
  }
  const query = new URLSearchParams({ conversationID, reservationID })
  const ledger = await settings().fetch("https://settings/usage/cutover?" + query)
  expect(await ledger.json()).toMatchObject({ rows: [], holds: [], retirement: { reason: "released", reservationID } })
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    expect(state.queue).toEqual([])
    expect(state.budgetReservation).toBeUndefined()
    expect(state.turns).toHaveLength(TURN_RETENTION_COUNT)
  })
})

async function stopKeyedTurnForQuota(name: string, verified: boolean, partial: boolean) {
  return runInDurableObject(env.CONVERSATION.getByName(name), async (instance, runtime) => {
    const dispatch = await beginKeyedDispatch(runtime, verified, "private-session", Date.now() - 5_000)
    const store = new ConversationStore(runtime.storage)
    if (partial) await store.appendEvent({ type: "assistant", turnID: dispatch.id, text: "private partial" })
    const container = { running: true, async destroy() { this.running = false }, async setInactivityTimeout() {} }
    Object.defineProperty(Reflect.get(instance, "ctx") as object, "container", { configurable: true, value: container })
    const quota = Reflect.get(instance, "quota") as ConversationQuota
    await quota.stopLeaseForQuota(quotaRefusal({ limit: "containers", scope: "tenant", used: 2, max: 1 }))
    expect(container.running).toBe(false)
    expect(await store.getTurn(dispatch.id)).toMatchObject({ blocked: { code: "quota_exceeded", state: "stopped" } })
    return dispatch
  })
}

it.each([
  { verified: false, partial: false },
  { verified: false, partial: true },
  { verified: true, partial: true },
])("replays a quota stop through pruning (verified=$verified, partial=$partial)", async ({ verified, partial }) => {
  const conversation = "quota-replay-" + verified + "-" + partial
  const name = defaultConversationKey(conversation)
  const stub = () => env.CONVERSATION.getByName(name)
  const { id, reservationID, conversationID, date } = await stopKeyedTurnForQuota(name, verified, partial)
  const read = (suffix: "" | "/reply") => SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(name)}/turns/${id}${suffix}`, {
    headers: { authorization: "Bearer " + tenantToken },
  })
  const expected = {
    id, state: verified ? "cancelled" : "failed",
    cancellation: { requested: verified, observedStop: verified, settled: false },
  }
  const output = { available: partial, replay: partial ? "retained" : "expired" }
  const restart = () => expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await restart()
  const detail = await (await read("")).json()
  expect(await (await read("/reply")).json()).toEqual({ ...output, reply: partial ? "private partial" : "" })
  const retained = await (await request(conversation, "/replay")).json()
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await fillHistory(store, TURN_RETENTION_COUNT - 1, false)
    await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
    expect(await store.getTurn(id)).toBeUndefined()
    const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
    expect([...receipts.values()]).toMatchObject([{ id }])
    expect(JSON.stringify([...receipts])).not.toMatch(/private|reservationID|sessionID|blocked|quota_exceeded/)
  })
  await restart()
  expect((await read("/reply")).status).toBe(404)
  for (const suffix of ["/replay", ""] as const) {
    const response = await request(conversation, suffix)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ replayed: true, duplicate: true, turn: { ...expected, accounting: { state: "unknown" } } })
    expect(JSON.stringify(body)).not.toMatch(/private|reservationID|sessionID|blocked|quota_exceeded/)
    if (verified) expect(body).not.toHaveProperty("turn.failureReason")
    else expect(body).toHaveProperty("turn.failureReason", "quota_stopped")
    const conflict = await request(conversation, suffix, "changed payload")
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: id })
  }
  expect(detail).toMatchObject({ turn: { output, blocked: { code: "quota_exceeded", state: "stopped" } } })
  expect(retained).toMatchObject({ replayed: true, duplicate: true })
  for (const body of [detail, retained]) {
    expect(body).toMatchObject({ turn: { ...expected, accounting: { state: "held" } } })
    if (verified) expect(body).not.toHaveProperty("turn.failureReason")
    else expect(body).toHaveProperty("turn.failureReason", "quota_stopped")
  }
  const ledger = await settings().fetch("https://settings/usage/cutover?" + new URLSearchParams({ conversationID, reservationID }))
  expect(await ledger.json()).toMatchObject({ rows: [], holds: [{ reservationID, costUSD: 0.1 }] })
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    expect(state).toMatchObject({ phase: "idle", budgetReservation: { reservationID, date, dispatched: true }, queue: [] })
    expect(state.turnID).toBeUndefined()
    expect(state.turns).toHaveLength(TURN_RETENTION_COUNT)
  })
})

async function loseKeyedSession(name: string, verified: boolean) {
  return runInDurableObject(env.CONVERSATION.getByName(name), async (instance, runtime) => {
    const sessionID = "ses_private_lost"
    const dispatch = await beginKeyedDispatch(runtime, verified, sessionID, Date.now() - 5_000)
    const store = new ConversationStore(runtime.storage)
    await store.appendEvent({ type: "assistant", turnID: dispatch.id, text: "private partial" })
    let polls = 0
    instance.transport = port => ({
      async fetch(input: Request | string | URL) {
        const path = new URL(input instanceof Request ? input.url : input.toString()).pathname
        if (port === 4001) {
          if (path === "/status") return Response.json({ initialized: true })
          if (path === "/start") return Response.json(accountingPolicyStart)
          if (path === "/configure") return Response.json({ ok: true })
        }
        if (path === "/api/config") return Response.json(accountingPolicyConfig)
        if (path === "/api/session/" + sessionID + "/context") {
          polls++
          return Response.json({ data: { message: "Session not found: private diagnostic" } }, { status: 404 })
        }
        if (path === "/api/session/" + sessionID + "/permission") return Response.json({ data: [] })
        throw new Error("Unexpected runtime request")
      },
    })
    const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
    await scheduler.schedule("turn:observe", Date.now(), {
      sessionID, reservationID: dispatch.reservationID, reservationDate: dispatch.date, reason: "lost-session",
    })
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    expect(polls).toBeGreaterThan(0)
    expect(await store.get()).toMatchObject({ phase: "idle", closedTurn: { reason: "session_missing" } })
    return dispatch
  })
}

it("does not infer a final answer from an empty snapshot when the session was lost", async () => {
  const name = defaultConversationKey("missing-empty-snapshot")
  const turn = newTurn({ state: "failed", delivery: "queue", digest: "lost" })
  await runInDurableObject(env.CONVERSATION.getByName(name), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await store.beginTurn({ ...turn, startedAt: turn.acceptedAt, finishedAt: Date.now(), failureReason: "session_missing" })
    await store.appendEvent({ type: "assistant", turnID: turn.id, text: "" })
  })
  const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(name)}/turns/${turn.id}/reply`, {
    headers: { authorization: "Bearer " + tenantToken },
  })
  expect(await response.json()).toEqual({ available: false, replay: "expired", reply: "" })
})

it.each([false, true])("replays a missing session through pruning without inferring spend (verified stop=%s)", async verified => {
  const conversation = "missing-replay-" + verified
  const name = defaultConversationKey(conversation)
  const { id, reservationID, conversationID, date } = await loseKeyedSession(name, verified)
  const read = (suffix: "" | "/reply") => SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(name)}/turns/${id}${suffix}`, {
    headers: { authorization: "Bearer " + tenantToken },
  })
  const checkReplay = async (accounting: "held" | "unknown") => {
    for (const suffix of ["/replay", ""] as const) {
      const response = await request(conversation, suffix)
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body).toMatchObject({ replayed: true, duplicate: true, turn: {
        id, state: verified ? "cancelled" : "failed", accounting: { state: accounting },
        cancellation: { requested: verified, observedStop: verified, settled: false },
      } })
      if (verified) expect(body).not.toHaveProperty("turn.failureReason")
      else expect(body).toHaveProperty("turn.failureReason", "session_missing")
      expect(JSON.stringify(body)).not.toContain(reservationID)
      expect(JSON.stringify(body)).not.toMatch(/private (partial|diagnostic)/)
      if (accounting === "unknown") {
        expect(body).not.toHaveProperty("sessionID")
        expect(body).not.toHaveProperty("turn.sessionID")
        expect(body).not.toHaveProperty("turn.workOrder")
      }
    }
  }
  expect(await (await read("")).json()).toMatchObject({ turn: {
    id, progress: { kind: verified ? "stop_confirmed" : "failed" }, attention: "settlement", accounting: { state: "held" },
  } })
  expect(await (await read("/reply")).json()).toEqual({ available: true, replay: "retained", reply: "private partial" })
  await checkReplay("held")
  const stub = () => env.CONVERSATION.getByName(name)
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await fillHistory(store, TURN_RETENTION_COUNT - 1, false)
    await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
    expect(await store.getTurn(id)).toBeUndefined()
    const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
    expect([...receipts.values()]).toMatchObject([{ id, failureReason: "session_missing" }])
    expect(JSON.stringify([...receipts])).not.toMatch(/private|reservationID|sessionID/)
    expect(JSON.stringify([...receipts])).not.toContain(reservationID)
  })
  await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  expect((await read("/reply")).status).toBe(404)
  await checkReplay("unknown")
  const ledger = await settings().fetch("https://settings/usage/cutover?" + new URLSearchParams({ conversationID, reservationID }))
  expect(await ledger.json()).toMatchObject({ rows: [], holds: [{ reservationID, costUSD: 0.1 }] })
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    expect(state).toMatchObject({ phase: "idle", budgetReservation: { reservationID, date, dispatched: true }, queue: [] })
    expect(state.turnID).toBeUndefined()
    expect(state.turns).toHaveLength(TURN_RETENTION_COUNT)
  })
})

it.each([
  { observedOutcome: "completed", verified: false },
  { observedOutcome: "failed", verified: false },
  { observedOutcome: "unknown", verified: false },
  { observedOutcome: "completed", verified: true },
] as const)("protects a pruned unresolved receipt past seven days ($observedOutcome, verified=$verified)", async ({ observedOutcome, verified }) => {
  const conversation = "compacted-outcome-" + observedOutcome + "-" + verified
  const stub = () => env.CONVERSATION.getByName(defaultConversationKey(conversation))
  const digest = await turnDigest({ text: order.goal, delivery: "queue", workOrder: order })
  const acceptedAt = Date.now() - week - 60_000
  const original = newTurn({ state: "unknown", delivery: "queue", digest, acceptedAt })
  const finishedAt = acceptedAt + 2000
  const cancellation = verified ? { requested: true, observedStop: true, verified: true as const, settled: false } : undefined
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const result = await store.beginTurn({
      ...original, observedOutcome, startedAt: acceptedAt + 1000, finishedAt, cancellation,
      sessionID: "private-session", reservationID: "private-hold",
    }, { key, workOrder: order })
    expect(result.kind).toBe("created")
    await fillHistory(store, TURN_RETENTION_COUNT - 1, false)
    await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
    expect(await store.getTurn(original.id)).toBeUndefined()
    const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
    expect([...receipts.values()]).toMatchObject([{ id: original.id, state: "unknown", observedOutcome, finishedAt }])
    expect(JSON.stringify([...receipts])).not.toMatch(/private|sessionID|reservationID/)
    expect((await runtime.storage.list({ prefix: "submissionExpiry:" })).size).toBe(0)
  })
  await evictDurableObject(stub())
  for (const suffix of ["/replay", ""] as const) {
    const response = await request(conversation, suffix)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ replayed: true, duplicate: true, turn: {
      id: original.id, state: verified ? "cancelled" : observedOutcome, finishedAt: new Date(finishedAt).toISOString(),
      cancellation: { requested: verified, observedStop: verified, settled: false }, accounting: { state: "unknown" },
    } })
    expect(JSON.stringify(body)).not.toMatch(/observedOutcome|private|sessionID|reservationID|digest|workOrder|failureReason/)
    const conflict = await request(conversation, suffix, "changed payload")
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: original.id })
  }
  await runInDurableObject(stub(), async (_instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    expect(state.turnID).toBeUndefined()
    expect(state.budgetReservation).toBeUndefined()
    expect(state.queue).toEqual([])
    expect(state.turns).toHaveLength(TURN_RETENTION_COUNT)
  })
})

it("protects an unresolved turn beyond seven days even after its key rolls out of the index", async () => {
  const stub = env.CONVERSATION.getByName("unresolved-submission")
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const original = newTurn({ state: "accepted", delivery: "queue", digest: "original" })
      await store.beginTurn(original, { key })
      await store.transitionTurn(original.id, { state: "unknown" })
      await fillHistory(store, TURN_KEY_LIMIT - 1, true)
      await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "burst" }), { key: "burst" })
      expect((await store.get()).turnKeys?.[key]).toBeUndefined()

      clock.mockReturnValue(start + week + 1)
      await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
      expect(await store.getTurn(original.id)).toBeUndefined()
      const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
      expect([...receipts.values()]).toMatchObject([{ id: original.id, state: "unknown" }])
      expect(JSON.stringify([...receipts])).not.toContain(key)
      expect((await runtime.storage.list({ prefix: "submissionExpiry:" })).size).toBe(0)
      const restarted = new ConversationStore(runtime.storage)
      const attempt = (digest: string) => restarted.beginTurn(newTurn({ state: "accepted", delivery: "queue", digest }), { key })
      expect(await attempt("original")).toMatchObject({ kind: "replayed", turn: { id: original.id, state: "unknown" } })
      expect(await attempt("changed")).toMatchObject({ kind: "conflict", turnID: original.id })
    })
  } finally { clock.mockRestore() }
})

it("isolates the same key by tenant and agent and permits a retry after pre-dispatch abandonment", async () => {
  for (const [tenantID, agentID] of [["a", "one"], ["b", "one"], ["b", "two"]] as const) {
    const stub = env.CONVERSATION.getByName(conversationKey({ tenantID, agentID }, "same-conversation"))
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const fresh = () => newTurn({ state: "accepted", delivery: "queue", digest: tenantID + agentID })
      const first = fresh()
      expect((await store.beginTurn(first, { key })).kind).toBe("created")
      expect(await store.abandonTurn(first.id, key)).toBe(true)
      expect((await runtime.storage.list({ prefix: "submissionReceipt:" })).size).toBe(0)
      const next = fresh()
      expect(await store.beginTurn(next, { key })).toMatchObject({ kind: "created", turn: { id: next.id } })
      expect((await runtime.storage.list({ prefix: "submissionReceipt:" })).size).toBe(0)
      expect((await runtime.storage.list({ prefix: "submissionExpiry:" })).size).toBe(0)
    })
  }
})

it("preserves verified stop flags without private runtime details after pruning", async () => {
  const conversation = "cancelled-submission"
  const digest = await turnDigest({ text: order.goal, delivery: "queue", workOrder: order })
  const original = newTurn({ state: "accepted", delivery: "queue", digest })
  const flags = { requested: true, observedStop: true, settled: true, verified: true } as const
  const clock = vi.spyOn(Date, "now").mockReturnValue(original.acceptedAt)
  try {
    await runInDurableObject(env.CONVERSATION.getByName(defaultConversationKey(conversation)), async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      await store.beginTurn(original, { key, workOrder: order })
      await store.transitionTurn(original.id, {
        state: "cancelled", finishedAt: original.acceptedAt + 2, sessionID: "private-session", reservationID: "private-hold",
        cancellation: { ...flags, requestedAt: original.acceptedAt + 1, observedAt: original.acceptedAt + 2 },
      })
      await fillHistory(store, TURN_RETENTION_COUNT, false)
      clock.mockReturnValue(original.acceptedAt + 4 * 24 * 60 * 60 * 1000)
      await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "sweep" }))
      expect(await store.getTurn(original.id)).toBeUndefined()
      const receipts = await runtime.storage.list({ prefix: "submissionReceipt:" })
      expect([...receipts.values()]).toMatchObject([{ id: original.id, state: "cancelled" }])
      expect([...receipts.values()][0]).toHaveProperty("cancellation", flags)
      const persisted = JSON.stringify([...receipts])
      expect(persisted).not.toContain("private")
      expect(persisted).not.toContain(key)
    })
    const response = await request(conversation, "/replay")
    expect(response.status).toBe(200)
    const body = await response.json<{ turn: { cancellation: unknown } }>()
    expect(body).toMatchObject({ replayed: true, turn: { id: original.id, state: "cancelled" } })
    expect(body.turn.cancellation).toEqual({ requested: true, observedStop: true, settled: true })
  } finally { clock.mockRestore() }
})
