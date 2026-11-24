import { parseWorkspacePatchRevision, type WorkspacePatchRevision } from "./workspace-patch"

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

const bindingIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function parseWorkspaceRevision(value: unknown): WorkspaceRevisionSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing revision metadata.")
  const input = value as Record<string, unknown>
  const { bindingID, base, commit, tree, remoteHead } = input
  if (Object.keys(input).length !== 5 || typeof bindingID !== "string" || !bindingIDPattern.test(bindingID)) {
    throw new Error("Invalid revision binding.")
  }
  const revision = parseWorkspacePatchRevision(base, commit, tree)
  if (remoteHead === null) return { bindingID, ...revision, remoteHead }
  const { commit: remote } = parseWorkspacePatchRevision(base, remoteHead, tree)
  return { bindingID, ...revision, remoteHead: remote }
}
