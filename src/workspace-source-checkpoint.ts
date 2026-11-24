import { WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES, type WorkspacePatchRevision } from "./workspace-patch"

export const WORKSPACE_SOURCE_CHECKPOINT = "/workspace/review/source-checkpoint"
export const SOURCE_PATCH_LIMIT = WORKSPACE_PATCH_MAX_BYTES + WORKSPACE_PATCH_HEADER_MAX_BYTES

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
  workspaceFailure: CheckpointFailure | null
}

export async function sourceCheckpointSHA256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
}
