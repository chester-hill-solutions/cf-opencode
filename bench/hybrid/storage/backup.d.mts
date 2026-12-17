import type { WorkspaceObjectAPI } from "../../../runtime/stow/workspace.mjs"

interface RestoreDestination extends WorkspaceObjectAPI {
  create(): Promise<void>
  list(cursor?: string): Promise<{ keys: string[]; truncated: boolean; next?: string }>
}

export interface WorkspaceCheckpoint {
  workspaceID: string
  revisionID: string
  sha256: string
}

export function readWorkspaceCheckpoint(api: WorkspaceObjectAPI, workspaceID: string): Promise<WorkspaceCheckpoint>
export function exportWorkspaceObjects(api: WorkspaceObjectAPI, revisionID: string, workspaceID?: string): Promise<unknown>
export function restoreWorkspaceObjects(api: RestoreDestination, snapshot: unknown, checkpoint: WorkspaceCheckpoint): Promise<{ restoredObjects: number; restoredBytes: number }>
