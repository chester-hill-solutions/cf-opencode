import { expect, test } from "bun:test"
import { sha256Hex } from "../src/control-auth"
import type { ObjectiveExecution } from "../src/objective-execution"
import { readGoal, type Goal } from "../web/objective/goal-data"
import { canDecide, canRead, canRequest, canSettle, verifyResult } from "../web/objective/goal-response"

const objectiveID = "15eb6b88-2249-4577-98c4-bba4e908728b"
const agent = { tenantID: "one", agentID: "two" }
const current = { revision: 1, recordedAt: 1, spendCeilingUSD: 0.266, unresolvedDecisions: [],
  workOrder: { goal: "Review me", acceptanceCriteria: "Give one example" } }
const goal: Goal = { ...agent, schemaVersion: 1, objectiveID, current, history: [], execution: null, availability: "ready" }
const reply = "Exact bytes\n  two spaces ✓"
const replySHA256 = await sha256Hex(reply)
const run: ObjectiveExecution = {
  schemaVersion: 1, profile: "one-response-v1", turnID: "turn_" + objectiveID, objectiveRevision: 1, role: "owner",
  model: "openai/gpt-6-luna", authorizedAt: 2, reservationUSD: 0.266, inputSHA256: "0".repeat(64), criteriaSHA256: "1".repeat(64),
  state: "completed", costUSD: 0.002, settlement: "settled", finishedAt: 3, current: true, replySHA256, review: null,
}

test("request requires explicit current eligibility, complete plan, funded ceiling and known absence of a previous attempt", () => {
  expect(canRequest(goal)).toBeTrue()
  for (const availability of [undefined, "owner_required", "budget", "disabled", "already_started", "unavailable",
    "model_required", "key_required", "open_decisions"] as const) {
    expect(canRequest({ ...goal, availability })).toBeFalse()
  }
  for (const execution of [undefined, run, { ...run, current: false }]) expect(canRequest({ ...goal, execution })).toBeFalse()
  for (const patch of [{ spendCeilingUSD: 0 }, { spendCeilingUSD: 0.2659 }, { unresolvedDecisions: ["Which source?"] }]) {
    expect(canRequest({ ...goal, current: { ...current, ...patch } })).toBeFalse()
  }
})

test("browser rejects a forged or contradictory response before offering any decision", async () => {
  const result = { schemaVersion: 1, turnID: run.turnID, objectiveRevision: 1, replySHA256, reply }
  expect(await verifyResult(result, run)).toEqual(reply)
  for (const patch of [{ reply: reply.trimEnd() + " " }, { replySHA256: "2".repeat(64) }, { turnID: "turn_" + crypto.randomUUID() },
    { objectiveRevision: 2 }, { extra: "content" }]) await expect(verifyResult({ ...result, ...patch }, run)).rejects.toThrow()
  for (const patch of [{ current: false }, { settlement: "held", review: {} }, { state: "unknown" }, { finishedAt: 1 }]) {
    expect(() => readGoal({ ...goal, execution: { ...run, ...patch } }, objectiveID, agent)).toThrow()
  }
})

test("viewing historical text, reconciling a hold and recording an owner decision are separate actions", () => {
  expect(canDecide(run)).toBeTrue()
  expect(canSettle(run)).toBeFalse()
  const prior = { ...run, current: false }
  expect(canRead(prior)).toBeTrue()
  expect(canDecide(prior)).toBeFalse()
  expect(canSettle({ ...prior, settlement: "held" })).toBeTrue()
  expect(canDecide({ ...run, settlement: "held" })).toBeFalse()
  const unknown = { ...run, state: "unknown", settlement: "held", costUSD: null, replySHA256: null } as const
  expect(canSettle(unknown)).toBeFalse()
  expect(canDecide(unknown)).toBeFalse()
  expect(canRead(unknown)).toBeFalse()
  const failure = { ...run, state: "failed", settlement: "held", replySHA256: null } as const
  expect(canSettle(failure)).toBeTrue()
  expect(canRead(failure)).toBeFalse()
  expect(canDecide(failure)).toBeFalse()
})
