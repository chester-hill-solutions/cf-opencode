import { expect, test } from "bun:test"
import { objectiveDecisionPacket, pinObjectiveCheck } from "../src/objective-acceptance"
import type { ObjectiveRecord } from "../src/objective-record"
import type { WorkspaceCheckIntent, WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceCheckExecution } from "../src/workspace-check-dispatch"
import { checkBinding, checkRequest, checkSnapshot } from "./fixtures/workspace-check"

const record: ObjectiveRecord = {
  schemaVersion: 1, tenantID: "team", agentID: "agent", objectiveID: crypto.randomUUID(), history: [],
  current: {
    workOrder: { goal: "Check the fixture", acceptanceCriteria: "Show the expected output", context: "private details" },
    revision: 1, recordedAt: 10, spendCeilingUSD: 0, unresolvedDecisions: [],
  },
}

async function check() {
  const { tree, commit, snapshotSHA256: sourceSHA256 } = await checkSnapshot()
  const request = await checkRequest()
  const subject = "5".repeat(64)
  const intent: WorkspaceCheckIntent = {
    ...request, schemaVersion: 1, mode: "committed_only", binding: checkBinding, status: "exported",
    checksNotRun: true, createdAt: 11, source: { treeOID: tree, sourceSHA256 }, worktreeChanges: "unverified",
  }
  const pin = await pinObjectiveCheck(record, subject, intent)
  const log = { sha256: "1".repeat(64), bytes: 0, capturedBytes: 0, truncated: false }
  const receipt: WorkspaceCheckLocalReceipt = {
    schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding: checkBinding,
    treeOID: tree, sourceSHA256, platform: "linux/amd64", startedAt: 15, finishedAt: 17,
    outcome: "passed", exitCode: 0, cleanupConfirmed: true, freshness: { before: "matched", after: "matched" },
    worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated",
    logs: { stdout: log, stderr: log },
  }
  const execution: WorkspaceCheckExecution = {
    schemaVersion: 1, requestID: request.requestID, status: "completed", queuedAt: 12, target: null,
    attempt: { attemptID: crypto.randomUUID(), collectorID: crypto.randomUUID(), claimRequestID: crypto.randomUUID(), claimedAt: 14 },
    receipt, completedAt: 18, completionSHA256: "4".repeat(64), cleanupReconciledAt: null,
    logs: { key: "private-log", sha256: log.sha256 }, notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 },
  }
  const selection = { subject, pin, binding: checkBinding, head: { commit, tree, observedAt: 19 }, execution }
  return { selection, receipt, intent }
}

test("unbound objectives are never accepted, even when a model claims success", async () => {
  const claim = { ...record, accepted: true, status: "completed", decision: { accepted: true } }
  const packet = await objectiveDecisionPacket(claim)
  expect(packet).toEqual(await objectiveDecisionPacket(structuredClone(record)))
  expect(packet).toMatchObject({
    accepted: false, costUSD: null, status: "unverified", reason: "result_unbound", result: null, check: null,
  })
  expect(packet.requires.join(" ")).toContain("authorized review")
  expect(packet.residualRisks.join(" ")).toContain("Publication requires separate authorization")
})

test("a scoped, independent receipt verifies the exact checked bytes without claiming the whole goal", async () => {
  const { selection } = await check()
  const packet = await objectiveDecisionPacket(record, selection)
  expect(packet).toMatchObject({
    accepted: false, costUSD: null, status: "verified", reason: "check_passed", objectiveRevision: 1,
    result: { bindingID: checkBinding.bindingID, base: checkBinding.baseCommit, commit: selection.head.commit, tree: selection.head.tree },
    check: { requestID: selection.execution.requestID, outcome: "passed", completionSHA256: selection.execution.completionSHA256 },
  })
  for (const hidden of [selection.subject, "private-log", "private details", "check.ts", "fixture"]) {
    expect(JSON.stringify(packet)).not.toContain(hidden)
  }
})

test("changes to either objective input or criteria invalidate old proof, including same-text reversion", async () => {
  const { selection } = await check()
  const { current } = record
  for (const patch of [{ revision: 3 }, { spendCeilingUSD: 1 }, { workOrder: { ...current.workOrder, context: "updated" } }]) {
    const next = { ...record, current: { ...current, ...patch } }
    expect(await objectiveDecisionPacket(next, selection)).toMatchObject({ status: "stale", reason: "input_changed", accepted: false })
  }
  const changed = { ...current.workOrder, acceptanceCriteria: "Different contract" }
  const packet = await objectiveDecisionPacket({ ...record, current: { ...current, revision: 2, workOrder: changed } }, selection)
  expect(packet).toMatchObject({ status: "stale", reason: "criteria_changed", accepted: false })
  const pending = { ...current, unresolvedDecisions: ["Which release?"] }
  expect(await objectiveDecisionPacket({ ...record, current: pending }, selection)).toMatchObject({
    status: "blocked", reason: "unresolved_decisions", accepted: false,
  })
})

test("changed commit or tree, absent observations and a different binding cannot borrow evidence", async () => {
  const { selection } = await check()
  for (const key of ["tree", "commit"]) {
    const head = { ...selection.head, [key]: "7".repeat(40) }
    expect(await objectiveDecisionPacket(record, { ...selection, head })).toMatchObject({ status: "stale", result: null })
  }
  for (const scope of [{ tenantID: "another" }, { agentID: "other" }, { objectiveID: crypto.randomUUID() }]) {
    const packet = await objectiveDecisionPacket({ ...record, ...scope }, selection)
    expect(packet).toMatchObject({ status: "stale", reason: "input_changed", result: null, check: null })
  }
  const binding = { ...checkBinding, bindingID: crypto.randomUUID() }
  for (const patch of [{ binding }, { head: null }, { subject: "8".repeat(64) }, { head: { ...selection.head, observedAt: 12 } }]) {
    expect(await objectiveDecisionPacket(record, { ...selection, ...patch })).toMatchObject({ status: "unverified", check: null })
  }
})

test("a newer claim, interruption, failure or stale collector cannot inherit an earlier passing result", async () => {
  const { selection, receipt } = await check()
  const run = selection.execution
  const pending = { ...run, status: "claimed" as const, receipt: null, completedAt: null, completionSHA256: null, logs: null }
  expect(await objectiveDecisionPacket(record, { ...selection, execution: pending })).toMatchObject({ status: "unverified" })
  for (const patch of [{ cleanupReconciledAt: 19 }, { machineIdentitySHA256: "2".repeat(64), machinePlatform: "linux/amd64" as const }]) {
    const packet = await objectiveDecisionPacket(record, { ...selection, execution: { ...run, ...patch } })
    expect(packet).toMatchObject({ status: "unverified", accepted: false, check: null })
  }
  for (const outcome of ["failed", "timeout", "oom", "not_run", "collector_error", "cleanup_unknown"] as const) {
    const execution = { ...run, receipt: { ...receipt, outcome, exitCode: null, cleanupConfirmed: outcome !== "cleanup_unknown" } }
    const packet = await objectiveDecisionPacket(record, { ...selection, execution })
    expect(packet).toMatchObject({ status: outcome === "failed" ? "blocked" : "unverified", accepted: false, check: { outcome } })
  }
  for (const after of ["unknown", "stale"] as const) {
    const execution = { ...run, receipt: { ...receipt, freshness: { ...receipt.freshness, after } } }
    expect((await objectiveDecisionPacket(record, { ...selection, execution })).status).toBe(after === "stale" ? "stale" : "unverified")
  }
})

test("relabelled checks, owner changes, altered commands and fabricated results fail closed", async () => {
  const { selection, receipt, intent } = await check()
  for (const patch of [
    { request: { ...receipt.request, argv: ["true"] } }, { request: { ...receipt.request, imageID: "sha256:" + "0".repeat(64) } },
    { sourceSHA256: "1".repeat(64) }, { treeOID: "3".repeat(40) }, { accepted: true }, { cleanupConfirmed: false },
  ]) {
    const execution = { ...selection.execution, receipt: { ...receipt, ...patch } }
    expect(await objectiveDecisionPacket(record, { ...selection, execution })).toMatchObject({ status: "unverified", check: null })
  }
  const prior = { ...intent, createdAt: record.current.recordedAt - 1 }
  await expect(pinObjectiveCheck(record, selection.subject, prior)).rejects.toThrow()
  const base = { ...intent, target: "bound_base" as const, commitOID: checkBinding.baseCommit }
  await expect(pinObjectiveCheck(record, selection.subject, base)).rejects.toThrow()
})
