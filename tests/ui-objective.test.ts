import { expect, test } from "bun:test"
import { objective, origin, slots } from "../integrations/harness/objective-spec"
import { prepareObjective } from "../src/objective-plan"
import { reviewObjectiveIntegration } from "../src/objective-integration"
import { workTurnURL } from "../src/work-turn-link"
import { fileLimit, openObjective, readReceipt, reviewReceipt } from "../web/objective/receipt"

async function example() {
  const prepared = await prepareObjective(objective)
  const digest = "a".repeat(64)
  const workers = slots.map(slot => {
    const task = prepared.tasks[slot].target
    const turnID = "turn_" + crypto.randomUUID()
    return {
      slot, state: "queued", turnID, workingBranch: task.selection.workingBranch, workURL: workTurnURL(new URL(origin), task.key, turnID),
      paths: [slot + ".json"], observedContractSHA256: digest, commit: "1".repeat(40), tree: "2".repeat(40),
    }
  })
  const turns = workers.map(worker => worker.turnID)
  const candidate = { commit: "3".repeat(40), tree: "4".repeat(40), checkerSHA256: objective.checkerSHA256,
    consumerTree: "2".repeat(40), contractSHA256: digest }
  const records = [false, false, false, true].map(accepted => ({
    ...candidate, accepted, findings: accepted ? [] : ["Stale contract"], consumerInputSHA256: accepted ? digest : "b".repeat(64),
  }))
  const checks = records.map((record, i) => ({ ...record, evidence: reviewObjectiveIntegration(candidate, records.slice(0, i + 1)) }))
  const integration = checks.pop()
  if (!integration) throw new Error("Test must include an integration check")
  return {
    kind: "local-objective-pilot", runID: objective.runID, repository: objective.repository, goal: objective.goal,
    baseCommit: objective.expectedBaseCommit, workers, integration, history: checks,
    recovered: { slot: "contract", turnID: turns[0], originalAdmissionCount: 1, oldGrantRejected: true },
    coordination: { planSHA256: prepared.fingerprint, turns,
      message: { digest, turnID: turns[1], deliveries: 1, incorporation: "unknown", modelConsumption: "unknown" } },
    usage: { providerCalls: 0, paidUSD: 0, spendCeilingUSD: 0 }, publication: "simulated-only", limitations: [],
  }
}

test("replays stale inputs and a successful recheck on the same commit and tree", async () => {
  const input = await example()
  const result = await readReceipt(new Blob([JSON.stringify(input)]))
  expect(result.review?.problems).toEqual([])
  expect(result.review?.checks.map(row => row.recomputed.status)).toEqual(["stale", "stale", "stale", "current"])
  const previous = input.history.at(-1)
  const stale = await reviewReceipt({ ...input, integration: { ...input.integration, consumerInputSHA256: previous?.consumerInputSHA256 } })
  expect(stale.problems.length).toBeGreaterThan(0)
  expect(stale.checks.at(-1)?.consistent).toBe(false)
})

test("missing, changed or unbound evidence cannot earn a current result", async () => {
  const input = await example()
  for (const check of [{ checkerSHA256: "e".repeat(64) }, { consumerTree: "7".repeat(40) }, { evidence: undefined }]) {
    const result = await reviewReceipt({ ...input, integration: { ...input.integration, ...check } })
    expect(result.problems.length).toBeGreaterThan(0)
  }
  for (const change of [{ history: [] }, { usage: undefined }]) {
    expect((await reviewReceipt({ ...input, ...change })).problems.length).toBeGreaterThan(0)
  }
})

test("refuses unscoped, secret-bearing, mismatched and oversized files", async () => {
  const input = await example()
  for (const change of [{ token: "secret" }, { kind: "private" }, { baseCommit: "f".repeat(40) },
    { recovered: { ...input.recovered, turnID: "turn_" + crypto.randomUUID() } },
    { coordination: { ...input.coordination, planSHA256: "a".repeat(64) } }]) {
    await expect(openObjective({ ...input, ...change })).rejects.toThrow()
  }
  await expect(readReceipt(new Blob(["a".repeat(fileLimit + 1)]))).rejects.toThrow()
  await expect(readReceipt(new Blob(["<html>"]))).rejects.toThrow()
})

test("a status file has no implicit result and cannot claim a premature one", async () => {
  const result = await example()
  const file = { id: crypto.randomUUID(), profile: "pilot", state: "interrupted", attention: "Unknown",
    goal: result.goal, baseCommit: result.baseCommit, spendCeilingUSD: 0, planSHA256: result.coordination.planSHA256 }
  expect((await openObjective(file)).review).toBeUndefined()
  await expect(openObjective({ ...file, result })).rejects.toThrow()
  expect((await openObjective({ ...file, result, state: "completed" })).review?.problems).toEqual([])
})
