import type { WorkspaceObjectAPI } from "../../../runtime/stow/workspace.mjs"

interface RestoreDestination extends WorkspaceObjectAPI {
  create(): Promise<void>
  list(cursor?: string): Promise<{ keys: string[]; truncated: boolean; next?: string }>
}

export function exportWorkspaceObjects(api: WorkspaceObjectAPI, revisionID: string): Promise<unknown>
export function restoreWorkspaceObjects(api: RestoreDestination, snapshot: unknown, expectedRevisionID: string): Promise<{ restoredObjects: number; restoredBytes: number }>
