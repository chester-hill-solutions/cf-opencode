import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { beforeAll, expect, it, vi } from "vitest"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { admitTurn, newTurn, turnDigest, TURN_KEY_LIMIT, TURN_RETENTION_COUNT, TURN_RETENTION_MS } from "../src/turns"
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

async function abandonKeyedTurn(name: string, verified: boolean) {
  const digest = await turnDigest({ text: order.goal, delivery: "queue", workOrder: order })
  const acceptedAt = Date.now() - TURN_RETENTION_MS - 60_000
  const turn = newTurn({ state: "running", delivery: "queue", digest, acceptedAt })
  return runInDurableObject(env.CONVERSATION.getByName(name), async (instance, runtime) => {
    const conversationID = runtime.id.toString(), reservationID = "hold-" + turn.id
    const hold = await settings().fetch("https://settings/usage/reserve", {
      method: "POST", body: JSON.stringify({ conversationID, reservationID, costUSD: 0.1 }),
    })
    expect(hold.ok).toBe(true)
    const { date } = await hold.json<{ date: string }>()
    const store = new ConversationStore(runtime.storage)
    const startedAt = Date.now() - TURN_TIMEOUT_MS - 60_000, sessionID = "private-session"
    const active = { ...turn, startedAt, sessionID, reservationID, executionBaseline: 0 }
    expect((await store.beginTurn(active, { active: true, key, workOrder: order })).kind).toBe("created")
    await store.patch({ phase: "running", sessionID, runStartedAt: startedAt, budgetReservation: { reservationID, date, dispatched: true } })
    if (verified) {
      await store.markTurnStopRequested(turn.id)
      await store.patch({ usageExecution: { sessionID, startedSeq: 1, latestStepSeq: 2, terminalSeq: 3, terminalOutcome: "interrupted" } })
      await store.observeTurnStop(turn.id)
    }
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
    return { id: turn.id, reservationID, conversationID }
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
