import { describe, expect, test } from "bun:test"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { newTurn } from "../src/turns"
import { ConversationTurnRetry, type TurnRetryOptions } from "../src/conversation/turn-retry"
import { supersedeTurnRetry } from "../src/conversation/turn-retry-state"
import { conversationProgress, turnProgress } from "../src/work-progress"
import type { makeClient } from "../src/opencode"
import type { ConversationEvent } from "../src/events"

type Client = ReturnType<typeof makeClient>

function fakeStorage() {
  const map = new Map<string, unknown>()
  const storage = {
    map,
    async get<T>(key: string): Promise<T | undefined> { return map.get(key) as T | undefined },
    async put(key: string, value: unknown): Promise<void> { map.set(key, value) },
    async delete(key: string): Promise<boolean> { return map.delete(key) },
    async transaction<T>(callback: () => Promise<T>): Promise<T> {
      const snapshot = structuredClone([...map.entries()])
      try {
        return await callback()
      } catch (error) {
        map.clear()
        for (const [key, value] of snapshot) map.set(key, value)
        throw error
      }
    },
  }
  return storage
}

function harness(options: {
  prompt?: (input: unknown, store: ConversationStore) => Promise<void>
  withClient?: (store: ConversationStore) => Promise<void>
  wrapStore?: (store: ConversationStore) => TurnRetryOptions["store"]
} = {}) {
  const storage = fakeStorage()
  const store = new ConversationStore(storage as unknown as KeyValueStorage)
  const prompts: Array<Record<string, unknown>> = []
  const events: ConversationEvent[] = []
  const client = { session: { prompt: async (input: { sessionID: string; text: string; delivery: string }) => {
    prompts.push(input)
    await options.prompt?.(input, store)
  } } } as unknown as Client
  const retry = new ConversationTurnRetry({
    conversationID: "conversation-safety",
    store: options.wrapStore ? options.wrapStore(store) : store,
    withLock: task => task(),
    runtime: {
      withClient: async <T>(fn: (client: Client) => Promise<T>): Promise<T> => {
        await options.withClient?.(store)
        return fn(client)
      },
    },
    delivery: {
      count: async () => {},
      event: async (event) => { events.push(event) },
    },
    jobs: { schedule: async () => {} },
  })
  const setup = async (overrides: Partial<ConversationState> = {}) => {
    const turn = newTurn({ state: "running", delivery: "queue", digest: "fixture-safety" })
    await store.patch({
      phase: "running",
      sessionID: "ses_safety",
      turnID: turn.id,
      turns: [turn],
      runStartedAt: 100,
      budgetReservation: { reservationID: "hold-safety", date: "2026-12-19", dispatched: true },
      turnRetry: {
        turnID: turn.id, attempts: 1, afterMessageID: "a1",
        nextAttemptAt: 0, reason: "Service unavailable",
      },
      ...overrides,
    })
    if (!overrides.workspaceRepository) {
      await storage.put("state", { ...await store.get(), workspaceRepository: {
        schemaVersion: 1, bindingID: "binding-safety", repository: "https://github.com/example/safety",
        baseBranch: "main", workingBranch: "task/safety", status: "bound", baseCommit: "b".repeat(40),
      } })
    }
    return turn.id
  }
  return { storage, store, retry, prompts, events, setup }
}

describe("same-turn retry delivery safety", () => {
  test("stop recorded while the runtime is prepared prevents the continuation prompt", async () => {
    const h = harness({ withClient: async (store) => { await store.markTurnStopRequested((await store.get()).turnID) } })
    const turnID = await h.setup()
    const state = await h.store.get()
    const resumed = await h.retry.resume(state)
    const after = await h.store.get()
    expect(resumed).toEqual({ baseline: state.turnBaseline })
    expect(h.prompts).toEqual([])
    expect(after.turnRetry?.delivery).toBeUndefined()
    expect(after.turnRetry?.promptedAt).toBeUndefined()
    expect(after.turnID).toBe(turnID)
    expect(after.budgetReservation).toEqual(state.budgetReservation)
    expect((await h.store.getTurn(turnID))?.cancellation?.requested).toBe(true)
  })

  test("stop after the prompt is sent cannot produce a second continuation", async () => {
    const h = harness({ prompt: async (_input, store) => { await store.markTurnStopRequested((await store.get()).turnID) } })
    const turnID = await h.setup()
    const first = await h.retry.resume(await h.store.get())
    const after = await h.store.get()
    expect(first).toEqual({ baseline: "a1" })
    expect(h.prompts).toHaveLength(1)
    expect(after.turnRetry?.promptedAt).toBeTypeOf("number")
    expect(after.turnRetry?.delivery).toBeUndefined()
    expect((await h.store.getTurn(turnID))?.cancellation?.requested).toBe(true)
    // A replayed observation reuses the same baseline and never prompts again.
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    expect(h.prompts).toHaveLength(1)
  })

  test("a successor or superseded retry cannot send the old turn's continuation", async () => {
    const successor = harness({ withClient: async (store) => {
      const next = newTurn({ state: "running", delivery: "queue", digest: "successor" })
      await store.patch({ turnID: next.id, turns: [next] })
    } })
    await successor.setup()
    const oldState = await successor.store.get()
    expect(await successor.retry.resume(oldState)).toBeUndefined()
    expect(successor.prompts).toEqual([])
    expect((await successor.store.get()).turnID).not.toBe(oldState.turnID)

    const steered = harness()
    await steered.setup()
    await supersedeTurnRetry(steered.store, (await steered.store.get()).turnID ?? "", Date.now())
    expect(await steered.retry.resume(await steered.store.get())).toEqual({ baseline: "a1" })
    expect(steered.prompts).toEqual([])
    expect(steered.events).toEqual([])
  })

  test("a prompt send failure after the fence is typed unknown and never rescheduled", async () => {
    const h = harness({ prompt: async () => { throw new Error("lost prompt acknowledgement") } })
    await h.setup()
    const first = await h.retry.resume(await h.store.get())
    const after = await h.store.get()
    expect(first).toEqual({ baseline: "a1" })
    expect(h.prompts).toHaveLength(1)
    expect(after.turnRetry?.promptedAt).toBeUndefined()
    expect(after.turnRetry?.delivery).toMatchObject({ state: "unknown" })
    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({ type: "error", message: expect.stringContaining("outcome is unknown") })
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    expect(h.prompts).toHaveLength(1)
    expect(h.events).toHaveLength(1)
  })

  test("post-send persistence failure does not reschedule a duplicate prompt", async () => {
    let updates = 0
    const h = harness({ wrapStore: (store) => ({
      patch: patch => store.patch(patch),
      getTurn: id => store.getTurn(id),
      update: async (task) => {
        updates++
        if (updates === 2) throw new Error("synthetic state write failure")
        return store.update(task)
      },
    }) })
    await h.setup()
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    const after = await h.store.get()
    expect(h.prompts).toHaveLength(1)
    expect(after.turnRetry?.promptedAt).toBeUndefined()
    expect(after.turnRetry?.delivery).toMatchObject({ state: "unknown" })
    expect(h.events).toHaveLength(1)
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    expect(h.prompts).toHaveLength(1)
    expect(after.budgetReservation).toEqual({ reservationID: "hold-safety", date: "2026-12-19", dispatched: true })
  })

  test("retry progress is suppressed for superseded and unknown deliveries", async () => {
    const h = harness()
    const turnID = await h.setup()
    const state = await h.store.get()
    const turn = await h.store.getTurn(turnID)
    if (!turn || !state.turnRetry) throw new Error("missing retry fixture")
    expect(turnProgress(state, turn).kind).toBe("retrying")
    const supersededState: ConversationState = {
      ...state, turnRetry: { ...state.turnRetry, supersededAt: 10 },
    }
    expect(turnProgress(supersededState, turn).kind).toBe("running")
    expect(conversationProgress(supersededState).retry).toBeNull()
    expect(conversationProgress(supersededState).lastProgress).toMatchObject({ turnID, kind: "running" })
    const unknownState: ConversationState = {
      ...state, turnRetry: { ...state.turnRetry, delivery: { token: "t", at: 1, state: "unknown" } },
    }
    expect(turnProgress(unknownState, turn).kind).toBe("running")
    expect(conversationProgress(unknownState).retry).toMatchObject({ delivery: "unknown", prompted: false })
    expect(conversationProgress(unknownState).lastProgress).toMatchObject({ turnID, kind: "running" })
  })

  test("a crash leaving a dispatching fence recovers as typed unknown without prompting", async () => {
    const h = harness()
    const turnID = await h.setup()
    const before = await h.store.get()
    if (!before.turnRetry) throw new Error("missing retry state")
    await h.store.patch({ turnRetry: { ...before.turnRetry, delivery: { token: "orphan-token", at: 100, state: "dispatching" } } })
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    const after = await h.store.get()
    expect(after.turnID).toBe(turnID)
    expect(h.prompts).toEqual([])
    expect(after.turnRetry?.delivery).toMatchObject({ token: "orphan-token", state: "unknown" })
    expect(h.events).toHaveLength(1)
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    expect(h.prompts).toEqual([])
    expect(h.events).toHaveLength(1)
  })
})
