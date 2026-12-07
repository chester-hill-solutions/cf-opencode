import { WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES, type WorkspacePatchRevision } from "./workspace-patch"

export const WORKSPACE_SOURCE_CHECKPOINT = "/workspace/review/source-checkpoint"
/** The same bounded patch is returned to the runtime to reconcile Git-owned entries. */
export const WORKSPACE_SOURCE_RESTORE = "/workspace/review/source-restore"
export const SOURCE_PATCH_LIMIT = WORKSPACE_PATCH_MAX_BYTES + WORKSPACE_PATCH_HEADER_MAX_BYTES

/** Outcome of reconciling Git-owned entries after the Stow side is restored. */
export interface SourceRestoreResult {
  status: "reconciled" | "skipped"
  reason?: "head_mismatch"
  created: number
  updated: number
  removed: number
  unchanged: number
}

export type SourceRestoreFailure = "unavailable" | "conflict" | "head_mismatch"

export function parseSourceRestore(value: unknown): SourceRestoreResult {
  const input = value as Record<string, unknown>
  if (!input || typeof input !== "object" ||
    !((input.status === "reconciled" && input.reason === undefined) ||
      (input.status === "skipped" && input.reason === "head_mismatch"))) throw new Error("Invalid source restore result.")
  const count = (name: string) => {
    const value = input[name]
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid source restore result.")
    return value
  }
  return { status: input.status, reason: input.reason, created: count("created"), updated: count("updated"), removed: count("removed"), unchanged: count("unchanged") }
}

export interface SourceCheckpointReceipt extends WorkspacePatchRevision {
  bindingID: string
  capturedAt: number
  sha256: string
  bytes: number
}

export interface StoredSourceCheckpoint extends SourceCheckpointReceipt {
  key: string
  encrypted: boolean
}

export type CheckpointFailure = { at: number; phase: "source" | "prepare" | "workspace" | "state" | "publish"; reason: "timeout" | "unavailable" | "size_limit" }

export interface SourceCheckpointStatus {
  source: SourceCheckpointReceipt | null
  workspaceCheckpointAt: number | null
  checkpointPending: boolean
  activityAfterCapture: boolean | null
  sourceFailure: CheckpointFailure | null
  sourceRestoreFailure: SourceRestoreFailure | null
  workspaceFailure: CheckpointFailure | null
}

export async function sourceCheckpointSHA256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
}
