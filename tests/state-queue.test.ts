import { expect, test } from "bun:test"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state.js"
import { settlement } from "../src/blood/state-queue.js"

const head = { id: "q", turnID: "t", attempts: 0, source: "http", text: "a", enqueuedAt: 1 } as const
const tail = { ...head, id: "other", turnID: "other" }
const turn = { id: "t", queueID: "q", acceptedAt: 1, digest: "d", delivery: "queue", state: "queued" } as const

function fixture(initial: Partial<ConversationState>) {
  let value: unknown = { seen: [], pending: {}, ...initial }
  const calls: string[] = []
  const storage: KeyValueStorage = {
    async get<T>(key: string) {
      calls.push(key === "state" ? "read" : key)
      return key === "state" ? value as T : undefined
    },
    async put(_, next) { calls.push("write"); value = next },
    async delete() { calls.push("delete"); return true },
  }
  return { store: new ConversationStore(storage), calls }
}

test("a claimed head is protected while a waiting tail can still be cancelled", async () => {
  const { store, calls } = fixture({ phase: "admitting", queue: [head, tail], turns: [turn, { ...turn, id: "other", queueID: "other" }] })
  expect(await store.cancelQueuedTurn("t")).toBe("not_queued")
  expect(await store.cancelQueuedTurn("other")).toBe("removed")
  expect(calls).toEqual(["delegationRecord:t", "read", "delegationRecord:other", "read", "write"])
  expect((await store.get()).queue).toEqual([head])
  expect((await store.getTurn("other"))?.state).toBe("cancelled")
})

test("head updates are lazy and preserve tail identity after a rejected transaction", async () => {
  const { store, calls } = fixture({ queue: [head, tail] })
  const error = new Error("update")
  const updates = { get attempts(): number { throw error } }
  expect(await store.updateQueueHead("other", updates)).toBe(false)
  await expect(store.updateQueueHead("q", updates)).rejects.toBe(error)
  expect(await store.updateQueueHead("q", { id: "replace", attempts: 1 })).toBe(true)
  expect(calls).toEqual(["read", "read", "read", "write"])
  const queue = (await store.get()).queue
  expect(queue?.[0]).toEqual({ ...head, attempts: 1 })
  expect(queue?.[1]).toBe(tail)
})

test("quota retry commits the matching head, phase and blocker together", async () => {
  const { store, calls } = fixture({ phase: "admitting", queue: [head, tail], turns: [turn] })
  const blocked = { code: "quota_exceeded", limit: "containers", scope: "account", used: 1, max: 1 } as const
  const updates = { blocked, nextAttemptAt: 5000 }
  expect(await store.updateQueueHead(tail.id, updates, "queued")).toBe(false)
  expect(calls).toEqual(["read"])
  expect(await store.updateQueueHead(head.id, updates, "queued")).toBe(true)
  expect(calls).toEqual(["read", "read", "write"])
  expect(await store.get()).toMatchObject({
    phase: "queued", blocked, queue: [{ ...head, ...updates }, tail], turns: [{ ...turn, blocked }],
  })
})

test("serialized stop observation needs fresh evidence and overrides failure", async () => {
  const { store, calls } = fixture({ turnID: "t", sessionID: "s",
    turns: [{ ...turn, state: "running", sessionID: "s", executionBaseline: 1 }],
    usageExecution: { sessionID: "s", startedSeq: 2, terminalSeq: 3, latestStepSeq: 2, terminalOutcome: "interrupted" },
  })
  expect(await store.markTurnStopRequested(undefined)).toBe(false)
  await Promise.all([store.markTurnStopRequested("t"), store.observeTurnStop("t"), store.settleTurnRecord("t", true)])
  expect(calls).toEqual(["read", "write", "read", "write", "read", "write"])
  expect(await store.getTurn("t")).toMatchObject({ state: "cancelled", cancellation: { verified: true, settled: true } })
})

test("unverified settlement skips observedStop", () => {
  expect(settlement({ requested: true, settled: false, get observedStop(): boolean { throw new Error("unexpected") } }, true)).toBe("failed")
})

test("queue replacement ignores capacity and preserves a running phase", async () => {
  const { store } = fixture({ phase: "running", queue: [head] })
  expect(await store.enqueue(tail, 0, true)).toEqual({ kind: "enqueued", id: "other", position: 1, depth: 1, limit: 0 })
  const next = await store.get()
  expect(next.phase).toBe("running")
  expect(next.queue?.[0]).toBe(tail)
})

test("tool progress is scoped and starts at the later run boundary", async () => {
  const { store, calls } = fixture({
    phase: "running", turnID: "t", sessionID: "s", runStartedAt: 5,
    turns: [{ ...turn, state: "running", sessionID: "s", startedAt: 3 }],
  })
  expect(await store.observeToolActivity("t", "s", Infinity)).toBe(false)
  expect(calls).toEqual([])
  expect(await store.observeToolActivity("t", "s", 4)).toBe(false)
  expect(await store.observeToolActivity("t", "wrong", 5)).toBe(false)
  expect(await store.observeToolActivity("t", "s", 5)).toBe(true)
  expect(await store.observeToolActivity("t", "s", 5)).toBe(false)
  expect(await store.observeToolActivity("t", "s", 6)).toBe(true)
})
