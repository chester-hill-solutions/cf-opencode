/** Workspace sync value guards; the checks run in blood/backend/workspace_sync.blood. */
import { workspaceSyncBackend as backend } from "./blood/api-workspace-sync"

export type WorkspaceSyncMode = "manual" | "keep-synced"
export type WorkspaceSyncOutcome = "synced" | "current" | "no-branch" | "local-ahead" | "diverged" | "dirty" | "changed" | "unavailable"

export function workspaceSyncMode(value: unknown): value is WorkspaceSyncMode {
  return backend.workspaceSyncMode(value)
}

export function workspaceSyncCommit(value: unknown): value is string {
  return backend.workspaceSyncCommit(value)
}

export function workspaceSyncOutcome(value: unknown): value is WorkspaceSyncOutcome {
  return backend.workspaceSyncOutcome(value)
}

export interface WorkspaceSyncStatus {
  mode: WorkspaceSyncMode
  result: { outcome: WorkspaceSyncOutcome; at: number } | null
  syncedAt: number | null
}
