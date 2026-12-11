import { expect, test } from "bun:test"
import { comparisonProfile } from "../src/conversation/workspace-review-comparison"
import type { WorkspaceCheckRequest, WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceCheckExecution } from "../src/workspace-check-dispatch"
import { checkBinding } from "./fixtures/workspace-check"

const request: WorkspaceCheckRequest = {
  requestID: "22222222-2222-4222-8222-222222222222", expectedBindingID: checkBinding.bindingID,
  commitOID: "d".repeat(40), argv: ["bun", "test"], imageID: `sha256:${"1".repeat(64)}`, timeoutMs: 1000,
}
const log = { sha256: "a".repeat(64), bytes: 0, capturedBytes: 0, truncated: false }
const receipt: WorkspaceCheckLocalReceipt = {
  schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding: checkBinding,
  treeOID: "e".repeat(40), sourceSHA256: "f".repeat(64), platform: "linux/amd64", startedAt: 1, finishedAt: 2,
  outcome: "passed", exitCode: 0, cleanupConfirmed: true, freshness: { before: "matched", after: "matched" },
  worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: log, stderr: log },
}
const execution: WorkspaceCheckExecution = {
  schemaVersion: 1, requestID: request.requestID, status: "completed", queuedAt: 1, target: null,
  attempt: { attemptID: "a", collectorID: "collector", claimRequestID: "b", claimedAt: 1 },
  receipt, completedAt: 2, completionSHA256: "b".repeat(64), cleanupReconciledAt: null,
  logs: { key: "fixture", sha256: "c".repeat(64) }, notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 },
}

test("retained evidence is grouped by exact checker inputs and runtime identity", () => {
  const baseline = comparisonProfile(execution)
  expect(baseline).toBeDefined()
  const failed = { ...receipt, outcome: "failed" as const, exitCode: 1, request: { ...request, commitOID: "c".repeat(40) } }
  expect(comparisonProfile({ ...execution, receipt: failed })).toBe(baseline)
  for (const request of [{ ...failed.request, argv: ["bun", "run", "test"] },
    { ...failed.request, imageID: `sha256:${"2".repeat(64)}` }, { ...failed.request, timeoutMs: 2000 }]) {
    expect(comparisonProfile({ ...execution, receipt: { ...failed, request } })).not.toBe(baseline)
  }
  expect(comparisonProfile({ ...execution, receipt: { ...failed, platform: "linux/arm64" } })).not.toBe(baseline)
  const attempt = { attemptID: "a", collectorID: "other-collector", claimRequestID: "b", claimedAt: 1 }
  expect(comparisonProfile({ ...execution, attempt })).not.toBe(baseline)
})

test("ambiguous or stale receipts never carry a comparable outcome", () => {
  const mismatches: Partial<WorkspaceCheckLocalReceipt>[] = [
    { freshness: { before: "matched", after: "unknown" } }, { outcome: "cleanup_unknown", cleanupConfirmed: false },
    { outcome: "timeout" }, { outcome: "failed", exitCode: null },
  ]
  for (const change of mismatches) expect(comparisonProfile({ ...execution, receipt: { ...receipt, ...change } })).toBeUndefined()
  const machine = { state: "measured" as const, machineIdentitySHA256: "2".repeat(64), receiptSHA256: "3".repeat(64), startedAt: 1, stoppedAt: 2 }
  expect(comparisonProfile({ ...execution, receipt: { ...receipt, machineExecution: machine } })).toBeUndefined()
  expect(comparisonProfile({ ...execution, machineIdentitySHA256: machine.machineIdentitySHA256,
    receipt: { ...receipt, machineExecution: machine } })).not.toBe(comparisonProfile(execution))
})
