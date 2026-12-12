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

async function executed() {
  const pilot = await example()
  const digest = "67fcb22eca3395daed33fd2f4e5dfb347a16b0a4e0ca75356df42a65ff19a67e"
  const consumer = "8282b887d277c69994cebc67c7c9066f648e19c9"
  const tree = "f6b33aa0ad84aabb17a75c7288f27c3e2166405b"
  const workers = pilot.workers.map(row => ({
    ...row, sessionID: "ses_" + row.slot, toolCallID: "edit_" + row.slot, observedContractSHA256: digest,
    tree: row.slot === "contract" ? "5971fa6932c1777aaf3eca7afa100c9f2fc69254" : consumer,
  }))
  const sessions = workers.map(({ slot, turnID, sessionID, toolCallID }) => ({
    slot, turnID, sessionID, toolCallID, messageID: "msg_" + turnID, originalPrompts: 1, completedEdits: 1,
    verifiedEvents: 5, coldReplay: "matched", historySHA256: slot === "contract" ? digest : "b".repeat(64),
  }))
  const first = sessions[0]
  if (!first) throw new Error("Missing contract session")
  const { turnID, sessionID, toolCallID, messageID } = first
  const contexts = workers.map(({ slot, turnID }) => ({
    slot, turnID, contextSHA256: digest, gaps: [], inclusion: "observed", modelConsumption: "unknown",
    ...(slot === "contract" ? { delivery: "none", dependency: "base" } :
      { delivery: "delivered", deliveryDigest: pilot.coordination.message.digest, dependency: "changed" }),
  }))
  const attempts = sessions.map(({ slot, turnID, sessionID }, i) => ({
    slot, turnID, sessionID, status: "accepted", startedMs: i * 10, finishedMs: i * 10 + 8, durationMs: 8,
    interruptedMs: i * 10 + 4, resumedMs: i * 10 + 5, recoveryMs: 1, localProviderCalls: 3, externalProviderCalls: 0, paidUSD: 0,
  }))
  return {
    ...pilot, kind: "local-objective-execution", workers,
    history: pilot.history.slice(0, 1).map(row => ({ ...row, tree, contractSHA256: digest, consumerTree: consumer })),
    integration: { ...pilot.integration, tree, contractSHA256: digest, consumerTree: consumer, consumerInputSHA256: digest },
    recoveredSession: { turnID, sessionID, toolCallID, messageID, originalPrompts: 1, completedEdits: 1 },
    execution: {
      recoveredSessions: sessions, contexts, status: "accepted", incorporation: "confirmed", findings: [],
      checkerSHA256: "833e087fd9818dd4db140d7d563dbd263c72926f252ae9374a513e5c8d5f3221",
      metrics: { attempts, provider: "scripted-loopback", liveModelSuccess: "unmeasured", taskAttempts: 2, successfulTasks: 2,
        rejectedTasks: 0, unknownTasks: 0, elapsedMs: 18, localProviderCalls: 6, externalProviderCalls: 0, paidUSD: 0 },
    },
  }
}

test("isolates scripted execution receipts and binds both replay histories to their own workers", async () => {
  const input = await executed()
  const { execution } = input
  expect((await reviewReceipt(input)).problems).toEqual([])
  const changed = (patch: object) => reviewReceipt({ ...input, execution: { ...execution, ...patch } })
  expect((await changed({ checkerSHA256: "0".repeat(64) })).problems.length).toBeGreaterThan(0)
  for (const patch of [
    { recoveredSessions: [...execution.recoveredSessions].reverse() }, { contexts: [...execution.contexts].reverse() },
    { recoveredSessions: execution.recoveredSessions.map(row => ({ ...row, completedEdits: 2 })) },
    { metrics: { ...execution.metrics, localProviderCalls: 5 } }, { metrics: { ...execution.metrics, paidUSD: 1 } },
    { metrics: { ...execution.metrics, attempts: [...execution.metrics.attempts].reverse() } },
  ]) await expect(changed(patch)).rejects.toThrow()
})
