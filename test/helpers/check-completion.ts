import type { WorkspaceCheckCollectorClaim } from "../../src/workspace-check-dispatch"
import { workspaceCheckRequestFrom, type WorkspaceCheckLocalReceipt } from "../../src/workspace-check"

const enc = new TextEncoder()
export async function hash(value: string): Promise<string> { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)))].map(byte => byte.toString(16).padStart(2, "0")).join("") }
export async function completion(claim: WorkspaceCheckCollectorClaim, cleanup = true, machineIdentitySHA256?: string) {
  const empty = { sha256: await hash(""), bytes: 0, capturedBytes: 0, truncated: false }
  const intent = claim.workspaceCheck, now = Date.now()
  if (!intent.source) throw new Error("Missing collector source")
  const receipt: WorkspaceCheckLocalReceipt = { schemaVersion: 1, mode: "committed_only", provenance: "local_operator",
    request: workspaceCheckRequestFrom(intent), binding: intent.binding, treeOID: intent.source.treeOID,
    sourceSHA256: intent.source.sourceSHA256, platform: "linux/amd64", startedAt: now, finishedAt: now,
    outcome: cleanup ? "passed" : "cleanup_unknown", exitCode: 0, cleanupConfirmed: cleanup, freshness: { before: "matched", after: "matched" },
    worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: empty, stderr: empty },
    ...(machineIdentitySHA256 ? { machineExecution: { state: "measured" as const, startedAt: now, stoppedAt: now,
      machineIdentitySHA256, receiptSHA256: await hash("verified QEMU result") } } : {}) }
  return { collectorID: claim.collectorID, claimRequestID: claim.claimRequestID, attemptID: claim.attemptID, receipt, logs: { stdoutBase64: "", stderrBase64: "" } }
}
