import { describe, expect, test } from "bun:test"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { newTurn } from "../src/turns"
import { ConversationTurnRetry, type TurnRetryOptions } from "../src/conversation/turn-retry"
import {
  recordAcceptedSteering,
  recordTurnRetryPromptFailure,
  scheduleCallerContinuation,
  scheduleTurnRetry,
} from "../src/conversation/turn-retry-state"
import { TURN_RETRY_LIMIT } from "../src/conversation/failure-policy"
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
  beforeLock?: (store: ConversationStore) => Promise<void> | void
  wrapStore?: (store: ConversationStore) => TurnRetryOptions["store"]
} = {}) {
  const storage = fakeStorage()
  const store = new ConversationStore(storage as unknown as KeyValueStorage)
  const prompts: Array<Record<string, unknown>> = []
  const events: ConversationEvent[] = []
  const starts: Array<{ sessionID: string; operation: string; source: string }> = []
  const jobs: Array<{ at: number; payload?: unknown }> = []
  const client = { session: { prompt: async (input: { sessionID: string; text: string; delivery: string }) => {
    prompts.push(input)
    await options.prompt?.(input, store)
  } } } as unknown as Client
  const retry = new ConversationTurnRetry({
    conversationID: "conversation-safety",
    store: options.wrapStore ? options.wrapStore(store) : store,
    withLock: async task => {
      await options.beforeLock?.(store)
      return task()
    },
    runtime: {
      startup: (sessionID, operation, source) => {
        starts.push({ sessionID, operation, source })
        return { aboiteau: { source } }
      },
      withClient: async <T>(fn: (client: Client) => Promise<T>): Promise<T> => {
        await options.withClient?.(store)
        return fn(client)
      },
    },
    delivery: {
      count: async () => {},
      event: async (event) => { events.push(event) },
    },
    jobs: { schedule: async (_kind, at, payload) => { jobs.push({ at, payload }) } },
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
  return { storage, store, retry, prompts, events, starts, jobs, setup }
}

function retryOf(state: ConversationState) {
  if (!state.turnRetry) throw new Error("fixture retry missing")
  return state.turnRetry
}

describe("same-turn retry delivery safety", () => {
  test("a caller continuation re-arms one exhausted retry, replays its receipt and keeps the hold", async () => {
    const h = harness()
    const turnID = await h.setup()
    const state = await h.store.get()
    const now = Date.now()
    await h.store.patch({
      turnRetry: { ...retryOf(state), attempts: TURN_RETRY_LIMIT, promptedAt: now - 1 },
      turnCompletion: { turnID, at: now - 2, outcome: "failed", assistantMessageID: "a_terminal" },
    })
    expect(await scheduleCallerContinuation(h.store, { turnID, key: "caller-1", now }))
      .toEqual({ kind: "scheduled", attempt: TURN_RETRY_LIMIT, nextAttemptAt: now })
    const armed = await h.store.get()
    expect(armed.turnRetry).toMatchObject({ nextAttemptAt: now, afterMessageID: "a_terminal" })
    expect(armed.turnRetry?.promptedAt).toBeUndefined()
    expect(armed.budgetReservation).toEqual(state.budgetReservation)
    expect(await scheduleCallerContinuation(h.store, { turnID, key: "caller-1", now: now + 1 }))
      .toEqual({ kind: "replayed", attempt: TURN_RETRY_LIMIT, nextAttemptAt: now })
    expect(await scheduleCallerContinuation(h.store, { turnID, key: "caller-2", now }))
      .toEqual({ kind: "exists" })
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a_terminal" })
    expect(h.prompts).toHaveLength(1)
  })

  test("a caller continuation refuses a settled hold, pending delivery, a live retry and a foreign turn", async () => {
    const h = harness()
    const turnID = await h.setup()
    expect(await scheduleCallerContinuation(h.store, { turnID: "turn_other", key: "k", now: 1 }))
      .toEqual({ kind: "foreign" })
    expect(await scheduleCallerContinuation(h.store, { turnID, key: "k", now: 1 }))
      .toEqual({ kind: "unavailable" })
    const state = await h.store.get()
    await h.store.patch({
      turnRetry: { ...retryOf(state), attempts: TURN_RETRY_LIMIT, delivery: { token: "t", at: 1, state: "unknown" } },
    })
    expect(await scheduleCallerContinuation(h.store, { turnID, key: "k", now: 1 }))
      .toEqual({ kind: "delivery_pending" })
    await h.store.patch({
      turnRetry: { ...retryOf(state), attempts: TURN_RETRY_LIMIT }, budgetReservation: undefined,
    })
    expect(await scheduleCallerContinuation(h.store, { turnID, key: "k", now: 1 }))
      .toEqual({ kind: "hold_settled" })
  })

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
    expect(h.starts).toEqual([{ sessionID: "ses_safety", operation: "hold-safety", source: "retry" }])
    expect(h.prompts[0]).toMatchObject({ sessionID: "ses_safety", metadata: { aboiteau: { source: "retry" } } })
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
    const steeredTurn = await steered.setup()
    await recordAcceptedSteering(steered.store, { turnID: steeredTurn, sessionID: "ses_safety", at: Date.now() })
    expect(await steered.retry.resume(await steered.store.get())).toEqual({ baseline: "a1" })
    expect(steered.prompts).toEqual([])
    expect(steered.events).toEqual([])
  })

  test("accepts steering before a retry exists without scheduling a pre-steer failure", async () => {
    const acceptedAt = 1_700_000_000_000
    const h = harness()
    const turnID = await h.setup({ turnRetry: undefined })
    await recordAcceptedSteering(h.store, { turnID, sessionID: "ses_safety", at: acceptedAt })
    const outcome = await h.retry.retry(await h.store.get(), {
      message: "Service unavailable", at: acceptedAt - 10, id: "a1",
    }, [])
    const after = await h.store.get()
    expect(outcome).toBe("superseded")
    expect(h.jobs).toEqual([])
    expect(h.events).toEqual([])
    expect(h.prompts).toEqual([])
    expect(after.turnRetry).toMatchObject({
      turnID, attempts: 0, afterMessageID: "a1", supersededAt: acceptedAt,
    })
    expect(await h.retry.resume(await h.store.get())).toEqual({ baseline: "a1" })
    expect(h.prompts).toEqual([])
  })

  test("normalizes seconds failure timestamps for post-steer retry scheduling", async () => {
    const acceptedAt = 1_700_000_000_000
    const h = harness()
    const turnID = await h.setup({ turnRetry: undefined })
    await recordAcceptedSteering(h.store, { turnID, sessionID: "ses_safety", at: acceptedAt })
    const outcome = await h.retry.retry(await h.store.get(), {
      message: "Service unavailable", at: Math.floor((acceptedAt + 1000) / 1000), id: "a1",
    }, [])
    expect(outcome).toBe("scheduled")
    expect(h.prompts).toEqual([])
    expect(h.jobs).toHaveLength(1)
    expect((await h.store.get()).turnRetry).toMatchObject({ turnID, attempts: 1, afterMessageID: "a1" })
    expect((await h.store.get()).turnRetry?.supersededAt).toBeUndefined()
  })

  test("bounds steering timestamp skew, future timestamps and absent timestamps", async () => {
    const acceptedAt = 1_700_000_000_000
    const run = async (failureAt: number | undefined, now: number, messageIDs?: string[]) => {
      const h = harness()
      const turnID = await h.setup({ turnRetry: undefined })
      await recordAcceptedSteering(h.store, { turnID, sessionID: "ses_safety", at: acceptedAt })
      const outcome = await scheduleTurnRetry(h.store, {
        turnID, sessionID: "ses_safety", failureID: "a1", failureAt,
        reason: "Service unavailable", now, messageIDs,
      })
      return { h, outcome }
    }
    expect((await run(undefined, acceptedAt + 10_000)).outcome.kind).toBe("superseded")
    expect((await run(undefined, acceptedAt + 10_000, ["a1"])).outcome.kind).toBe("superseded")
    expect((await run(acceptedAt + 500, acceptedAt + 10_000)).outcome.kind).toBe("superseded")
    expect((await run(acceptedAt + 501, acceptedAt + 10_000)).outcome.kind).toBe("scheduled")
    // A future pre-steer timestamp is clamped to controller observation time
    // inside the skew window and cannot bypass steering.
    expect((await run(acceptedAt + 100_000, acceptedAt + 100)).outcome.kind).toBe("superseded")
  })

  test("uses steering message ordering before timestamp fallback", async () => {
    const acceptedAt = 1_700_000_000_000
    const run = async (messageIDs: string[], failureAt?: number) => {
      const h = harness()
      const turnID = await h.setup({ turnRetry: undefined })
      await recordAcceptedSteering(h.store, {
        turnID, sessionID: "ses_safety", at: acceptedAt, messageID: "msg_steer_1",
      })
      const outcome = await scheduleTurnRetry(h.store, {
        turnID, sessionID: "ses_safety", failureID: "a1", failureAt,
        reason: "Service unavailable", now: acceptedAt + 10_000, messageIDs,
      })
      return outcome.kind
    }
    expect(await run(["a0", "msg_steer_1", "a1"])).toBe("scheduled")
    expect(await run(["a0", "a1", "msg_steer_1"], acceptedAt + 60_000)).toBe("superseded")
  })

  test("serializes retry scheduling behind steering accepted at the lock", async () => {
    const acceptedAt = 1_700_000_000_000
    let injected = false
    const h = harness({ beforeLock: async (store) => {
      if (injected) return
      injected = true
      const state = await store.get()
      if (!state.turnID) throw new Error("missing turn")
      await recordAcceptedSteering(store, {
        turnID: state.turnID, sessionID: "ses_safety", at: acceptedAt,
      })
    } })
    const turnID = await h.setup({ turnRetry: undefined })
    const outcome = await h.retry.retry(await h.store.get(), {
      message: "Service unavailable", at: acceptedAt - 10, id: "a1",
    }, [])
    expect(outcome).toBe("superseded")
    expect(h.jobs).toEqual([])
    expect(h.prompts).toEqual([])
    expect((await h.store.get()).turnRetry).toMatchObject({
      turnID, attempts: 0, afterMessageID: "a1", supersededAt: acceptedAt,
    })
  })

  test("refuses a retry prompt when the locked turn reservation or run changed", async () => {
    const edits: Array<Partial<ConversationState>> = [
      { budgetReservation: { reservationID: "other-hold", date: "2026-12-19", dispatched: true } },
      { budgetReservation: { reservationID: "hold-safety", date: "2026-12-20", dispatched: true } },
      { runStartedAt: 101 },
    ]
    for (const edit of edits) {
      let applied = false
      const h = harness({ withClient: async (store) => {
        if (applied) return
        applied = true
        await store.patch(edit)
      } })
      await h.setup()
      const state = await h.store.get()
      expect(await h.retry.resume(state)).toBeUndefined()
      expect(h.prompts).toEqual([])
      const after = await h.store.get()
      expect(after.turnRetry?.delivery).toBeUndefined()
      expect(after.turnRetry?.promptedAt).toBeUndefined()
    }
  })

  test("prompt preparation failure does not back off a stopped, terminal or superseded retry", async () => {
    let stopped = false
    const h = harness({ withClient: async (store) => {
      if (stopped) throw new Error("runtime unavailable")
      stopped = true
      await store.markTurnStopRequested((await store.get()).turnID)
      throw new Error("runtime unavailable")
    } })
    await h.setup()
    const before = await h.store.get()
    expect(await h.retry.resume(before)).toBeUndefined()
    expect((await h.store.get()).turnRetry).toEqual(before.turnRetry)

    const terminal = harness()
    const terminalTurn = await terminal.setup()
    const current = await terminal.store.get()
    await terminal.store.patch({
      turns: current.turns?.map(turn => turn.id === terminalTurn ? { ...turn, state: "failed" as const, finishedAt: Date.now() } : turn),
    })
    expect(await recordTurnRetryPromptFailure(terminal.store, {
      turnID: terminalTurn, attempts: 1, afterMessageID: "a1", nextAttemptAt: 123,
    })).toBeUndefined()
    expect((await terminal.store.get()).turnRetry).toEqual(current.turnRetry)

    const superseded = harness()
    const supersededTurn = await superseded.setup()
    await recordAcceptedSteering(superseded.store, { turnID: supersededTurn, sessionID: "ses_safety", at: 20 })
    expect(await recordTurnRetryPromptFailure(superseded.store, {
      turnID: supersededTurn, attempts: 1, afterMessageID: "a1", nextAttemptAt: 123,
    })).toBeUndefined()
    expect((await superseded.store.get()).turnRetry?.promptFailures).toBeUndefined()
    expect((await superseded.store.get()).turnRetry?.nextAttemptAt).toBe(0)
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
    for (const delivery of ["unknown", "dispatching"] as const) {
      const deliveryState: ConversationState = {
        ...state, turnRetry: { ...state.turnRetry, delivery: { token: "t", at: 1, state: delivery } },
      }
      expect(turnProgress(deliveryState, turn).kind).toBe("running")
      expect(conversationProgress(deliveryState).retry).toMatchObject({ delivery: "unknown", prompted: false })
      expect(conversationProgress(deliveryState).lastProgress).toMatchObject({ turnID, kind: "running" })
    }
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
