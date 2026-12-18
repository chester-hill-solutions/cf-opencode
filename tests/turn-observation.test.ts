import { describe, expect, it } from "bun:test"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { resolveTurnDeadline, type TurnDeadlineContext } from "../src/turn-deadline"
import { projectTurnObservation } from "../src/turn-observation"
import { transitionedTurn, type TurnRecord } from "../src/turns"
import type { ConversationState } from "../src/state"

const startedAt = 1_000_000
const running: ConversationState = {
  phase: "running",
  sessionID: "session-a",
  runStartedAt: startedAt,
  seen: [],
  pending: {},
}

describe("projectTurnObservation", () => {
  it("keeps the exact legacy projection before, at and after thirty minutes", () => {
    for (const minutes of [29, 30, 31]) {
      const elapsedMs = minutes * 60_000
      expect(projectTurnObservation(running, startedAt + elapsedMs)).toStrictEqual({
        policy: "observe_and_alert", thresholdMs: 30 * 60_000, executionDeadlineEnforced: false,
        runStartedAt: startedAt, elapsedMs, overdue: minutes >= 30, timeoutObserved: false,
        timeoutObservedAt: null, settlement: "active",
      })
    }
  })

  it("marks a running turn overdue at the threshold boundary", () => {
    const observation = projectTurnObservation(running, startedAt + TURN_TIMEOUT_MS)

    expect(observation).toMatchObject({
      policy: "observe_and_alert",
      thresholdMs: TURN_TIMEOUT_MS,
      executionDeadlineEnforced: false,
      elapsedMs: TURN_TIMEOUT_MS,
      overdue: true,
      timeoutObserved: false,
      settlement: "active",
    })
  })

  it("does not apply a previous turn timeout record to a newer run", () => {
    const observation = projectTurnObservation(
      { ...running, runStartedAt: startedAt + 1, budgetReservation: { reservationID: "new", dispatched: true } },
      startedAt + TURN_TIMEOUT_MS,
      { sessionID: "session-a", runStartedAt: startedAt, observedAt: startedAt + TURN_TIMEOUT_MS },
    )

    expect(observation.timeoutObserved).toBe(false)
    expect(observation.timeoutObservedAt).toBeNull()
    expect(observation.settlement).toBe("active")
  })

  it("projects the same persisted timeout after a restart and preserves legacy records without timestamps", () => {
    const timeoutRecord = { sessionID: "session-a", runStartedAt: startedAt }
    const first = projectTurnObservation(running, startedAt + TURN_TIMEOUT_MS + 5, timeoutRecord)
    const afterRestart = projectTurnObservation({ ...running }, startedAt + TURN_TIMEOUT_MS + 5, timeoutRecord)

    expect(afterRestart).toEqual(first)
    expect(afterRestart.timeoutObserved).toBe(true)
    expect(afterRestart.timeoutObservedAt).toBeNull()
  })

  it("reports a timed out dispatched hold as paused without claiming execution stopped", () => {
    const observation = projectTurnObservation(
      {
        ...running,
        budgetReservation: { reservationID: "hold-a", dispatched: true },
        settlementError: "turn exceeded its time limit",
      },
      startedAt + TURN_TIMEOUT_MS,
      { sessionID: "session-a", runStartedAt: startedAt, observedAt: startedAt + TURN_TIMEOUT_MS },
    )

    expect(observation).toMatchObject({
      overdue: true,
      timeoutObserved: true,
      timeoutObservedAt: startedAt + TURN_TIMEOUT_MS,
      settlement: "paused",
      executionDeadlineEnforced: false,
    })
    expect(observation).not.toHaveProperty("runtimeStopped")
  })

  it("does not infer a paused settlement from a timeout record alone", () => {
    const observation = projectTurnObservation(
      { ...running, budgetReservation: { reservationID: "hold-a", dispatched: true } },
      startedAt + TURN_TIMEOUT_MS,
      { sessionID: "session-a", runStartedAt: startedAt, observedAt: startedAt + TURN_TIMEOUT_MS },
    )

    expect(observation.timeoutObserved).toBe(true)
    expect(observation.settlement).toBe("active")
  })

  it("keeps settlement unknown when an idle legacy state has no run timestamp", () => {
    const observation = projectTurnObservation({ phase: "idle", seen: [], pending: {} }, startedAt)

    expect(observation).toMatchObject({
      runStartedAt: null,
      elapsedMs: null,
      overdue: false,
      timeoutObserved: false,
      timeoutObservedAt: null,
      settlement: "unknown",
      executionDeadlineEnforced: false,
    })
  })
})

describe("deadline preview in turn observations", () => {
  const reservation = { reservationID: "dispatch-a", dispatched: true }
  const active: ConversationState = { ...running, turnID: "turn-a", budgetReservation: reservation }
  const tracked: TurnRecord = {
    id: "turn-a", state: "running", sessionID: running.sessionID, reservationID: reservation.reservationID,
    delivery: "queue", digest: "synthetic", acceptedAt: startedAt - 900_000, startedAt,
  }
  const context: TurnDeadlineContext = {
    policy: resolveTurnDeadline({ enabled: true, maxActiveMs: 40 * 60_000, maxWallMs: 60 * 60_000 }),
    reservationID: reservation.reservationID, turnID: "turn-a", runStartedAt: startedAt,
  }
  const now = startedAt + 31 * 60_000

  it("adds only a non-enforcing preview to a matching dispatch without inventing an observed timeout", () => {
    const legacy = projectTurnObservation(active, now)
    expect(legacy).not.toHaveProperty("deadlinePreview")
    expect(projectTurnObservation(active, now, null, context)).toStrictEqual({
      ...legacy,
      deadlinePreview: {
        enforced: false, asOfMs: now, due: "steer", stopReason: null,
        activeElapsedMs: 31 * 60_000, wallElapsedMs: 31 * 60_000,
        remainingActiveMs: 9 * 60_000, remainingWallMs: 29 * 60_000, remainingMs: 9 * 60_000,
      },
    })
    expect(projectTurnObservation(active, now, null, { ...context, policy: null })).toStrictEqual(legacy)
  })

  it("omits stale, incomplete and pre-dispatch bindings", () => {
    for (const stale of [
      { reservationID: "other" }, { turnID: "other" }, { turnID: undefined }, { runStartedAt: startedAt + 1 },
    ]) {
      expect(projectTurnObservation(active, now, null, { ...context, ...stale })).not.toHaveProperty("deadlinePreview")
    }
    const unbound: Partial<ConversationState>[] = [
      { turnID: undefined }, { runStartedAt: undefined }, { budgetReservation: undefined },
      { budgetReservation: { ...reservation, dispatched: false } },
    ]
    for (const patch of unbound) {
      expect(projectTurnObservation({ ...active, ...patch }, now, null, context)).not.toHaveProperty("deadlinePreview")
    }
    expect(projectTurnObservation(
      { ...active, budgetReservation: { ...reservation, reservationID: "" } }, now, null, { ...context, reservationID: "" },
    )).not.toHaveProperty("deadlinePreview")
  })

  it("cannot project an active deadline after execution ends or outside the running phase", () => {
    const inactive: Partial<ConversationState>[] = [
      { phase: "idle" }, { phase: "admitting" }, { phase: "queued" }, { phase: "settling" }, { phase: undefined },
      { turnCompletion: { turnID: "turn-a", at: now, outcome: "completed" } },
      { closedTurn: { at: now, reason: "settlement_expired" } },
    ]
    for (const patch of inactive) {
      const state = { ...active, ...patch }
      expect(projectTurnObservation(state, now, null, context)).toStrictEqual(projectTurnObservation(state, now))
    }
  })

  it("suppresses the preview only after a verified stop of this turn, even before billing settles", () => {
    const requested = { requested: true, observedStop: false, settled: false }
    const verified = { ...requested, observedStop: true, verified: true } as const
    const pending = { ...tracked, cancellation: requested }
    const unverified = { ...tracked, cancellation: { ...requested, observedStop: true } }
    const stopped = { ...tracked, cancellation: verified }
    const previous: TurnRecord = {
      ...tracked, id: "previous", state: "cancelled", reservationID: "previous-hold",
      startedAt: startedAt - 100, finishedAt: startedAt - 1, cancellation: { ...verified, settled: true },
    }
    const ongoing = projectTurnObservation({ ...active, turns: [pending] }, now, null, context)
    expect(ongoing.deadlinePreview?.due).toBe("steer")
    expect(projectTurnObservation({ ...active, turns: [unverified] }, now, null, context)).toStrictEqual(ongoing)
    expect(projectTurnObservation({ ...active, turns: [previous, pending] }, now, null, context)).toStrictEqual(ongoing)
    expect(projectTurnObservation({ ...active, turns: [stopped] }, now, null, context)).not.toHaveProperty("deadlinePreview")
  })

  it("drops the original dispatch preview when the terminal transition releases its active turn ID", () => {
    const state = { ...active, turns: [tracked] }
    expect(projectTurnObservation(state, now, null, context).deadlinePreview?.due).toBe("steer")
    const moved = transitionedTurn(state, tracked.id, { state: "failed", finishedAt: now })
    if (!moved) throw new Error("Expected a tracked turn transition")
    expect(moved.next.turnID).toBeUndefined()
    expect(moved.next).toMatchObject({ phase: "running", budgetReservation: reservation, runStartedAt: startedAt })
    expect(projectTurnObservation(moved.next, now, null, context)).not.toHaveProperty("deadlinePreview")
  })

  it("compares completion times for legacy dispatches without a turn ID", () => {
    const legacy = { ...running, budgetReservation: reservation }
    const evidence = { policy: context.policy, reservationID: reservation.reservationID, runStartedAt: startedAt }
    const fresh = projectTurnObservation(legacy, now, null, evidence)
    expect(fresh.deadlinePreview?.due).toBe("steer")
    const completion = (at: number) => projectTurnObservation({
      ...legacy, turnCompletion: { turnID: "historical", at, outcome: "completed" },
    }, now, null, evidence)
    expect(completion(startedAt - 1)).toStrictEqual(fresh)
    expect(completion(startedAt)).not.toHaveProperty("deadlinePreview")
    expect(completion(now)).not.toHaveProperty("deadlinePreview")
  })

  it("requires fresh evidence after a closed dispatch gives way to a successor in the same session", () => {
    const closed: ConversationState = { ...active, closedTurn: { at: now, reason: "session_missing" } }
    expect(projectTurnObservation(closed, now, null, context)).not.toHaveProperty("deadlinePreview")
    const successor: ConversationState = {
      ...closed, closedTurn: undefined, turnID: "turn-b", runStartedAt: now + 1,
      budgetReservation: { reservationID: "dispatch-b", dispatched: true },
    }
    expect(projectTurnObservation(successor, now + 2, null, context)).not.toHaveProperty("deadlinePreview")
    const current = { ...context, turnID: "turn-b", runStartedAt: now + 1, reservationID: "dispatch-b" }
    const fresh = projectTurnObservation(successor, now + 2, null, current)
    expect(fresh.deadlinePreview).toMatchObject({ due: null, activeElapsedMs: 1, wallElapsedMs: 1 })
    const stale: ConversationState = {
      ...successor, closedTurn: closed.closedTurn, turnCompletion: { turnID: "turn-a", at: now, outcome: "completed" },
    }
    expect(projectTurnObservation(stale, now + 2, null, current)).toStrictEqual(fresh)
  })

  it("starts at dispatch and ignores queue age, tool activity and settlement delays", () => {
    const state: ConversationState = {
      ...active, settlementError: "usage awaiting confirmation",
      settlementProgress: { pausedAt: startedAt + 100, lastAttemptAt: now, attempts: 1 },
      turns: [{ ...tracked, lastToolActivityAt: now - 1 }],
    }
    const observed = projectTurnObservation(state, now, null, context)
    expect(observed).toMatchObject({
      settlement: "paused", timeoutObserved: false, executionDeadlineEnforced: false,
      deadlinePreview: { due: "steer", activeElapsedMs: now - startedAt, wallElapsedMs: now - startedAt },
    })
  })

  it("keeps public preview boundaries free of private clock, policy and reservation fields", () => {
    const sensitiveState: ConversationState = {
      ...active, budgetReservation: { reservationID: "private-hold-id", dispatched: true },
    }
    const sensitive: TurnDeadlineContext = {
      ...context, reservationID: "private-hold-id", previousNowMs: startedAt + 23 * 60_000,
      completedWaitMs: 4 * 60_000,
    }
    const observe = (minutes: number) =>
      projectTurnObservation(sensitiveState, startedAt + minutes * 60_000, null, sensitive)
    for (const [minutes, due] of [
      [23.99, null], [24, "warn"], [33.99, "warn"], [34, "steer"],
      [43.99, "steer"], [44, "stop"], [45, "stop"],
    ] as const) {
      const observed = observe(minutes)
      expect(observed).toMatchObject({ policy: "observe_and_alert", executionDeadlineEnforced: false })
      expect(observed.deadlinePreview).toMatchObject({ enforced: false, due, stopReason: due === "stop" ? "active" : null })
      const serialized = JSON.stringify(observed)
      for (const hidden of [
        "private-hold-id", "turnDeadlineClock", "previousNowMs", "completedWaitMs",
        "openQuestions", "openApprovals", "warnAfterMs", "steerAfterMs", "stopAfterMs", "wallAfterMs",
      ]) {
        expect(serialized.includes(hidden)).toBe(false)
      }
      const preview = observed.deadlinePreview
      if (!preview) throw new Error("missing deadline preview")
      expect(Object.keys(preview).sort()).toEqual([
        "activeElapsedMs", "asOfMs", "due", "enforced", "remainingActiveMs",
        "remainingMs", "remainingWallMs", "stopReason", "wallElapsedMs",
      ])
    }
    const waiting = projectTurnObservation(sensitiveState, startedAt + 50 * 60_000, null, {
      ...sensitive, waiting: { kind: "question", sinceMs: startedAt + 30 * 60_000 },
    })
    expect(waiting.deadlinePreview).toMatchObject({
      due: null, activeElapsedMs: 26 * 60_000, wallElapsedMs: 50 * 60_000,
    })
  })
})
