import { describe, expect, it } from "bun:test"
import { SETTLEMENT_BACKOFF_AFTER_MS, settlementStatus } from "../src/settlement"
import type { ConversationState } from "../src/state"

const hold = { reservationID: "r-1", date: "2026-11-24", dispatched: true as const }
const pausedAt = 1_000_000
const progress = { pausedAt, lastAttemptAt: pausedAt + 4_000, attempts: 3, nextRetryAt: pausedAt + 6_000 }
const base: ConversationState = {
  phase: "settling",
  sessionID: "ses_1",
  budgetReservation: hold,
  settlementError: "usage report failed: terminal assistant usage is not acknowledged in the durable log",
  settlementProgress: progress,
  seen: [],
  pending: {},
}

describe("settlementStatus", () => {
  it("reports nothing while settlement has no unresolved error", () => {
    expect(settlementStatus({ ...base, settlementError: undefined })).toBeNull()
  })

  it("reports progress while the fast retry cadence still owns the pause", () => {
    expect(settlementStatus(base, pausedAt + 60_000)).toMatchObject({
      state: "progressing",
      attempts: 3,
      pausedAt,
      lastAttemptAt: pausedAt + 4_000,
      nextRetryAt: pausedAt + 6_000,
      hold: true,
    })
  })

  it("reports a retry once the pause outlives the backoff window", () => {
    expect(settlementStatus(base, pausedAt + SETTLEMENT_BACKOFF_AFTER_MS)).toMatchObject({
      state: "retrying",
      hold: true,
    })
  })

  it("reports an operator when the safe retries are exhausted", () => {
    expect(settlementStatus({
      ...base,
      settlementProgress: { ...progress, nextRetryAt: undefined, exhausted: true },
    }, pausedAt + 1_000)).toMatchObject({
      state: "needs_operator",
      nextRetryAt: null,
      hold: true,
    })
  })

  it("reports an operator when a closed turn can no longer be observed", () => {
    expect(settlementStatus({
      ...base,
      phase: "idle",
      closedTurn: { at: pausedAt + 3_600_000, reason: "settlement_expired", sessionID: "ses_1" },
    }, pausedAt + 3_600_000)).toMatchObject({
      state: "needs_operator",
      hold: true,
    })
  })

  it("does not claim progress for a legacy pause with no retry record", () => {
    expect(settlementStatus({
      ...base,
      settlementProgress: undefined,
    }, pausedAt + 1_000)).toMatchObject({
      state: "retrying",
      attempts: 0,
      pausedAt: null,
      lastAttemptAt: null,
      nextRetryAt: null,
    })
  })

  it("reports a released reservation as no longer held", () => {
    expect(settlementStatus({ ...base, budgetReservation: undefined }, pausedAt + 1_000)).toMatchObject({
      state: "progressing",
      hold: false,
    })
  })
})
