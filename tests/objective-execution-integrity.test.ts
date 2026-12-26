import { expect, test } from "bun:test"
import type { ObjectiveExecution } from "../src/objective-execution"
import { validObjectiveExecution as valid } from "../src/objective-execution-integrity"
import type { ObjectiveRecord } from "../src/objective-record"

const plan: ObjectiveRecord = {
  schemaVersion: 1, objectiveID: crypto.randomUUID(), tenantID: "tenant", agentID: "agent", history: [],
  current: { revision: 1, recordedAt: 10, spendCeilingUSD: 0.266, unresolvedDecisions: [],
    workOrder: { goal: "Explain the total", acceptanceCriteria: "Include units" } },
}
const review = {
  schemaVersion: 1, expectedRevision: 1, turnID: "turn_" + crypto.randomUUID(),
  replySHA256: "c".repeat(64), verdict: "refuse", rationale: "Missing units", reviewedAt: 40, role: "owner",
} as const
const completed: ObjectiveExecution = {
  schemaVersion: 1, profile: "one-response-v1", objectiveRevision: 1, current: true,
  inputSHA256: "a".repeat(64), criteriaSHA256: "b".repeat(64), turnID: review.turnID,
  authorizedAt: 20, role: "owner", model: "openai/gpt-6-luna", reservationUSD: 0.266,
  state: "completed", costUSD: 0.03, settlement: "settled", replySHA256: review.replySHA256, finishedAt: 30, review,
}
const prior = { ...completed, current: false }
const edited = { ...plan, history: [plan.current], current: { ...plan.current, revision: 2, recordedAt: 50, spendCeilingUSD: 0 } }

test("acceptance and refusal stay bound to the original settled result after a plan edit", () => {
  expect(valid(completed, plan)).toBe(true)
  expect(valid(prior, edited)).toBe(true)
  expect(valid({ ...prior, review: { ...review, verdict: "accept" } }, edited)).toBe(true)
  expect(valid(completed, edited)).toBe(false)
  expect(valid(prior, plan)).toBe(false)
  expect(valid(prior, { ...edited, history: [] })).toBe(false)
  expect(valid({ ...prior, review: { ...review, reviewedAt: 51 } }, edited)).toBe(false)
  expect(valid({ ...prior, review: null, authorizedAt: 51, finishedAt: 52 }, edited)).toBe(false)
  expect(valid({ ...prior, review: null, finishedAt: 52 }, edited)).toBe(true)
})

test("reviews cannot attach to a different turn, revision, reply or time window", () => {
  for (const patch of [{ turnID: "turn_" + crypto.randomUUID() }, { expectedRevision: 2 },
    { replySHA256: "d".repeat(64) }, { reviewedAt: 29 }, { rationale: "  " }]) {
    expect(valid({ ...completed, review: { ...review, ...patch } }, plan)).toBe(false)
  }
  for (const patch of [{ replySHA256: null }, { costUSD: null }, { authorizedAt: 9 }, { finishedAt: 19 },
    { objectiveRevision: 2 }, { finishedAt: null }]) {
    expect(valid({ ...completed, ...patch }, plan)).toBe(false)
  }
  for (const patch of [{ spendCeilingUSD: 0.265 }, { unresolvedDecisions: ["Which currency?"] }]) {
    expect(valid(completed, { ...plan, current: { ...plan.current, ...patch } })).toBe(false)
  }
})

test("unsettled, absent or failed replies cannot carry a review", () => {
  const missing = { ...completed, costUSD: null, finishedAt: null, replySHA256: null, review: null }
  for (const settlement of ["held", "unknown"] as const) {
    expect(valid({ ...completed, settlement }, plan)).toBe(false)
    expect(valid({ ...completed, settlement, review: null }, plan)).toBe(true)
    for (const state of ["pending", "unknown"] as const) {
      const waiting = { ...missing, state, settlement }
      expect(valid(waiting, plan)).toBe(true)
      expect(valid({ ...waiting, current: false }, edited)).toBe(true)
      expect(valid({ ...waiting, settlement: "settled" }, plan)).toBe(false)
      for (const patch of [{ review }, { replySHA256: review.replySHA256 }, { costUSD: 0 }]) {
        expect(valid({ ...waiting, ...patch }, plan)).toBe(false)
      }
    }
  }
  const failed = { ...missing, state: "failed", finishedAt: 30, costUSD: 0 } as const
  expect(valid(failed, plan)).toBe(true)
  expect(valid({ ...failed, costUSD: null, settlement: "held" }, plan)).toBe(false)
  expect(valid({ ...failed, state: "unknown", costUSD: null, settlement: "held" }, plan)).toBe(true)
  expect(valid({ ...failed, state: "pending", costUSD: null, settlement: "held" }, plan)).toBe(false)
  expect(valid({ ...failed, review }, plan)).toBe(false)
  expect(valid({ ...failed, replySHA256: review.replySHA256 }, plan)).toBe(false)
})
