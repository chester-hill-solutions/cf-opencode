import type { WorkspaceCheckIntent, WorkspaceCheckRequest } from "../workspace-check"
import { type WorkspaceCheckSnapshot, WORKSPACE_BASE_CHECK_HEAD_PATH, WORKSPACE_BASE_CHECK_SNAPSHOT_PATH } from "../workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"

type Binding = WorkspaceCheckIntent["binding"]
type Target = WorkspaceCheckRequest["target"]
export type CheckReadOptions = { signal?: AbortSignal; ancestor?: string; target?: Target }

export interface WorkspaceCheckTurnOwner {
  turnID: string
  sessionID: string
  operationID: string
  revisionID: string
}

export interface EmbeddedWorkspaceCheckSource {
  snapshot(revisionID: string, binding: WorkspaceCheckIntent["binding"]): Promise<WorkspaceCheckSnapshot>
  head(binding: WorkspaceCheckIntent["binding"]): Promise<{ revisionID: string; commit: string; tree: string }>
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export class CheckError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

export function isOID(value: unknown): value is string {
  return typeof value === "string" && oid.test(value)
}

/** Source metadata uses separate control endpoints for the bound base and working HEAD. */
export function checkHeadRequest(binding: Binding, { ancestor, target }: CheckReadOptions) {
  const path = target === "bound_base" ? WORKSPACE_BASE_CHECK_HEAD_PATH : "/workspace/checks/head"
  return { path, body: { workspaceRepository: binding, ancestor } }
}

export function snapshotRequest(intent: WorkspaceCheckIntent) {
  const binding = { workspaceRepository: intent.binding }
  if (intent.target === "bound_base") return { path: WORKSPACE_BASE_CHECK_SNAPSHOT_PATH, body: binding }
  return { path: "/workspace/checks/snapshot", body: { ...binding, commit: intent.commitOID } }
}

export function checkedHead(value: unknown, binding: Binding, target?: Target): { commit: string; tree: string } {
  const body = value as Record<string, unknown>
  if (JSON.stringify(parseWorkspaceRepositoryReceipt(body.workspaceRepository)) !== JSON.stringify(binding) || body.mode !== "committed_only" ||
    body.worktreeChanges !== "unverified" || !isOID(body.commit) || !isOID(body.tree) ||
    body.commit.length !== body.tree.length) throw new CheckError(409, "WORKSPACE_CHECK_HEAD_UNAVAILABLE")
  if (target === "bound_base" && body.commit !== binding.baseCommit) throw new CheckError(409, "WORKSPACE_CHECK_HEAD_UNAVAILABLE")
  return { commit: body.commit, tree: body.tree }
}
