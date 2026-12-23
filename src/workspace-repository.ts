import { backend } from "./blood/backend"
import { logEvent } from "./log"

/** Immutable, credential-free identity for the opt-in workspace binding workflow. */
export interface WorkspaceRepositorySelection {
  repository: string
  baseBranch: string
  workingBranch: string
  /** Optional immutable starting point that must be reachable from baseBranch. */
  expectedBaseCommit?: string
}

export interface WorkspaceRepositoryBinding extends WorkspaceRepositorySelection {
  schemaVersion: 1
  bindingID: string
  status: "pending" | "bound"
  baseCommit: string | null
}

export interface WorkspaceRepositoryReceipt extends WorkspaceRepositoryBinding {
  status: "bound"
  baseCommit: string
}

export interface WorkspaceRepositoryImportIdentity {
  schemaVersion: 1
  bindingID: string
  revisionID: string
  commit: string
  tree: string
  snapshotSHA256: string
}

export class WorkspaceRepositoryValidationError extends Error {
  readonly code = "INVALID_WORKSPACE_REPOSITORY"
  constructor() {
    super("Workspace repository metadata is invalid or unsupported.")
    this.name = "WorkspaceRepositoryValidationError"
  }
}

export class WorkspaceRepositoryConflictError extends Error {
  readonly code = "WORKSPACE_REPOSITORY_CONFLICT"
  /** Bounded operator-facing reason from the Git action, when one exists. */
  constructor(readonly detail?: string) {
    super("Workspace repository binding conflicts with existing workspace state.")
    this.name = "WorkspaceRepositoryConflictError"
  }
}

/** A trusted import may have committed despite a lost or unavailable acknowledgement. */
export class WorkspaceRepositoryImportUnavailableError extends Error {
  readonly code = "WORKSPACE_REPOSITORY_IMPORT_UNAVAILABLE"
  constructor() {
    super("Trusted workspace repository import is unavailable; retry the same selection.")
    this.name = "WorkspaceRepositoryImportUnavailableError"
  }
}

/** The reason a binding action failed, if the error carries one. */
export function repositoryConflictDetail(error: unknown): string | undefined {
  return error instanceof WorkspaceRepositoryConflictError ? error.detail : undefined
}

/** Read a binding-conflict response into the typed error, keeping its reason. */
export async function repositoryConflictFrom(response: Response): Promise<WorkspaceRepositoryConflictError> {
  const body = await response.json().catch(() => undefined) as { detail?: unknown; error?: unknown; timings?: unknown } | undefined
  const detail = typeof body?.detail === "string" ? body.detail.slice(0, 600) : undefined
  // The container's timings say how far the start got; a bare conflict names
  // no reason, so record what it did report.
  logEvent("repository.start.failed", { status: response.status, error: body?.error ?? null, detail: detail ?? null, timings: body?.timings ?? null })
  return new WorkspaceRepositoryConflictError(detail)
}

function unwrap<T>(result: { ok: boolean; value: T | null }): T {
  if (!result.ok || result.value === null) throw new WorkspaceRepositoryValidationError()
  return result.value
}

export function parseWorkspaceBranch(value: unknown): string {
  return unwrap(backend.parseWorkspaceBranch(value))
}

export function parseWorkspaceRepositoryURL(value: unknown): string {
  return unwrap(backend.parseWorkspaceRepositoryURL(value))
}

export function validBaseCommit(value: unknown): value is string {
  return backend.validBaseCommit(value)
}

/** A browser list needs only this label and the immutable receipt identity. */
export type BranchReference = Pick<WorkspaceRepositoryBinding, "workingBranch" | "bindingID">

export function branchReference(value: unknown): BranchReference {
  return unwrap(backend.branchReference(value))
}

export function parseWorkspaceRepositorySelection(value: unknown): WorkspaceRepositorySelection {
  return unwrap(backend.parseWorkspaceRepositorySelection(value))
}

export function sameWorkspaceRepositorySelection(left: WorkspaceRepositorySelection, right: WorkspaceRepositorySelection): boolean {
  return backend.sameWorkspaceRepositorySelection(left, right)
}

/** Persisted bindings and control receipts must already carry canonical identity. */
export function parseWorkspaceRepositoryBinding(value: unknown): WorkspaceRepositoryBinding {
  return unwrap(backend.parseWorkspaceRepositoryBinding(value))
}

export function parseWorkspaceRepositoryReceipt(value: unknown): WorkspaceRepositoryReceipt {
  const binding = unwrap(backend.parseWorkspaceRepositoryReceipt(value))
  if (binding.status !== "bound" || binding.baseCommit === null) throw new WorkspaceRepositoryValidationError()
  return { ...binding, status: "bound", baseCommit: binding.baseCommit }
}

export function parseWorkspaceRepositoryImportIdentity(value: unknown): WorkspaceRepositoryImportIdentity {
  return unwrap(backend.parseWorkspaceRepositoryImportIdentity(value))
}
