import { describe, expect, it } from "bun:test"
import { classifyRecovery, type RecoveryAuthority } from "../src/recovery"
import type { ConversationState } from "../src/state"

const now = Date.now()
const live = { admitting: false, pumping: false }

const authority: RecoveryAuthority = {
  conversationID: "conv-1",
  snapshotID: "authority-snapshot",
  holds: [{ conversationID: "conv-1", reservationID: "res-1", date: "2026-12-08", kind: "reservation" }],
  legacyRows: [],
}

function dispatched(startedAt?: number, runStartedAt?: number): ConversationState {
  return {
    phase: "running",
    sessionID: "ses_live",
    turnID: "turn-1",
    turns: [{
      id: "turn-1",
      state: "running",
      acceptedAt: now - 40 * 60_000,
      ...(startedAt === undefined ? {} : { startedAt }),
      delivery: "queue",
      digest: "turn-digest",
    }],
    ...(runStartedAt === undefined ? {} : { runStartedAt }),
    queue: [],
    seen: [],
    pending: {},
    budgetReservation: { reservationID: "res-1", dispatched: true, date: "2026-12-08" },
  }
}

function classify(state: ConversationState) {
  return classifyRecovery({ conversationID: "conv-1", state, authority, live })
}

describe("dispatched recovery classification", () => {
  it("offers force_stop and abandon when the turn itself is past its deadline", () => {
    expect(classify(dispatched(now - 31 * 60_000))).toEqual({
      kind: "dispatched",
      blockers: [],
      actions: ["retry", "force_stop", "abandon"],
    })
  })

  it("keeps a fresh turn to retry only", () => {
    expect(classify(dispatched(now - 5 * 60_000)).actions).toEqual(["retry"])
  })

  it("prefers an explicit dispatch marker over the older turn record", () => {
    expect(classify(dispatched(now - 40 * 60_000, now - 60_000)).actions).toEqual(["retry"])
  })

  it("does not invent a deadline when neither marker exists", () => {
    expect(classify(dispatched()).actions).toEqual(["retry"])
  })
})
