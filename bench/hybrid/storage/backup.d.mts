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

export interface WorkspaceRestoreResult {
  restoredObjects: number
  restoredBytes: number
  resumedObjects?: number
}

export function readWorkspaceCheckpoint(api: WorkspaceObjectAPI, workspaceID: string): Promise<WorkspaceCheckpoint>
export function exportWorkspaceObjects(api: WorkspaceObjectAPI, revisionID: string, workspaceID?: string): Promise<unknown>
/** Verifies snapshot/checkpoint/head format only; destination ancestry is checked during staged restore before head publication. */
export function verifyWorkspaceSnapshot(snapshot: unknown, checkpoint: WorkspaceCheckpoint): Promise<WorkspaceRestoreResult>
export function restoreWorkspaceObjects(api: RestoreDestination, snapshot: unknown, checkpoint: WorkspaceCheckpoint): Promise<WorkspaceRestoreResult>
export function restoreWorkspaceObjectsResuming(api: RestoreDestination, snapshot: unknown, checkpoint: WorkspaceCheckpoint): Promise<WorkspaceRestoreResult>
