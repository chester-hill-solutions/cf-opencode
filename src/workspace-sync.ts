export type WorkspaceSyncMode = "manual" | "keep-synced"
export type WorkspaceSyncOutcome = "synced" | "current" | "no-branch" | "local-ahead" | "diverged" | "dirty" | "changed" | "unavailable"

export function workspaceSyncMode(value: unknown): value is WorkspaceSyncMode {
  return value === "manual" || value === "keep-synced"
}

export function workspaceSyncCommit(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
}

export function workspaceSyncOutcome(value: unknown): value is WorkspaceSyncOutcome {
  return value === "synced" || value === "current" || value === "no-branch" || value === "local-ahead" ||
    value === "diverged" || value === "dirty" || value === "changed" || value === "unavailable"
}

export interface WorkspaceSyncStatus {
  mode: WorkspaceSyncMode
  result: { outcome: WorkspaceSyncOutcome; at: number } | null
  syncedAt: number | null
}
