import { backend } from "./blood/backend"
import { WorkspaceCheckValidationError, type WorkspaceCheckIntent, type WorkspaceCheckLocalReceipt } from "./workspace-check"
import type { SlackTarget } from "./state"

export const CHECK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export interface WorkspaceCheckCollectorClaimRequest { collectorID: string; claimRequestID: string; imageID: string }
export interface WorkspaceCheckCollectorClaim extends WorkspaceCheckCollectorClaimRequest {
  attemptID: string
  conversationKey: string
  workspaceCheck: WorkspaceCheckIntent
}
export interface WorkspaceCheckCollectorCompletion { collectorID: string; claimRequestID: string; attemptID: string; receipt: WorkspaceCheckLocalReceipt; logs: { stdoutBase64: string; stderrBase64: string } }
export interface WorkspaceCheckExecution {
  schemaVersion: 1
  requestID: string
  status: "queued" | "claimed" | "completed"
  queuedAt: number
  target: SlackTarget | null
  attempt: { attemptID: string; collectorID: string; claimRequestID: string; claimedAt: number } | null
  receipt: WorkspaceCheckLocalReceipt | null
  completedAt: number | null
  completionSHA256: string | null
  cleanupReconciledAt: number | null
  logs: { key: string; sha256: string } | null
  notification: { status: "not_requested" | "pending" | "delivered"; attempts: number; nextAttemptAt: number }
  /** Pinned at queue time; absent legacy rows normalize to null. */
  machineIdentitySHA256?: string | null
  machinePlatform?: "linux/amd64" | "linux/arm64" | null
}
export class WorkspaceCheckDispatchError extends Error {
  constructor() { super("Check collector metadata is invalid."); this.name = "WorkspaceCheckDispatchError" }
}

function unwrap<T>(result: { ok: boolean; code: string; value: T | null }): T {
  if (!result.ok || result.value === null) {
    if (result.code === "INVALID_WORKSPACE_CHECK") throw new WorkspaceCheckValidationError()
    throw new WorkspaceCheckDispatchError()
  }
  return result.value
}

export function parseWorkspaceCheckCollectorClaimRequest(value: unknown): WorkspaceCheckCollectorClaimRequest {
  return unwrap(backend.parseWorkspaceCheckCollectorClaimRequest<WorkspaceCheckCollectorClaimRequest>(value))
}

export function parseWorkspaceCheckCollectorClaim(value: unknown): WorkspaceCheckCollectorClaim {
  return unwrap(backend.parseWorkspaceCheckCollectorClaim<WorkspaceCheckCollectorClaim>(value))
}

export function parseWorkspaceCheckCollectorCompletion(value: unknown): WorkspaceCheckCollectorCompletion {
  return unwrap(backend.parseWorkspaceCheckCollectorCompletion<WorkspaceCheckCollectorCompletion>(value))
}

export function parseWorkspaceCheckExecution(value: unknown): WorkspaceCheckExecution {
  return unwrap(backend.parseWorkspaceCheckExecution<WorkspaceCheckExecution>(value))
}
