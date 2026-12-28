import { workBackend as backend } from "./blood/api-work"
import type { WorkspacePatchRevision } from "./workspace-patch"

export interface WorkspaceRevisionSelection extends WorkspacePatchRevision {
  bindingID: string
  remoteHead: string | null
}

export type WorkspaceRevisionBlock =
  | "WORKSPACE_REVISION_SESSION_CHANGED"
  | "WORKSPACE_REVISION_BINDING_CHANGED"
  | "WORKSPACE_REVISION_REMOTE_CHANGED"
  | "WORKSPACE_REVISION_REMOTE_UNVERIFIED"
  | "WORKSPACE_REVISION_CHECKOUT_CHANGED"
  | "WORKSPACE_REVISION_CHECKOUT_UNVERIFIED"
  | "WORKSPACE_REVISION_SESSION_UNAVAILABLE"

export interface WorkspaceRevisionStatus extends WorkspaceRevisionSelection {
  blocked?: WorkspaceRevisionBlock
}

export interface WorkspaceRevisionTurn extends WorkspaceRevisionStatus {
  sessionID: string
}

export class WorkspaceRevisionBlocked extends Error {
  constructor(readonly code: WorkspaceRevisionBlock) { super(code) }
}

/** Parse revision metadata; validation runs in blood/backend/workspace_revision.blood. */
export function parseWorkspaceRevision(value: unknown): WorkspaceRevisionSelection {
  const result = backend.parseWorkspaceRevision(value)
  if (!result.ok) throw new Error(result.error)
  return {
    bindingID: result.bindingID,
    base: result.base,
    commit: result.commit,
    tree: result.tree,
    remoteHead: result.remoteHead,
  }
}
