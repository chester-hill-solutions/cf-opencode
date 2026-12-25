import type { WorkspaceCheckIntent, WorkspaceCheckRequest } from "../workspace-check"
import { WorkspaceRepositoryValidationError } from "../workspace-repository"
import { backend } from "../blood/backend"

type Binding = WorkspaceCheckIntent["binding"]
type Target = WorkspaceCheckRequest["target"]
export type CheckReadOptions = { signal?: AbortSignal; ancestor?: string; target?: Target }

export class CheckError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

export function isOID(value: unknown): value is string {
  return backend.workspaceCheckSourceIsOID(value)
}

/** Source metadata uses separate control endpoints for the bound base and working HEAD. */
export function checkHeadRequest(binding: Binding, { ancestor, target }: CheckReadOptions): {
  path: string
  body: { workspaceRepository: Binding; ancestor: string | undefined }
} {
  return backend.workspaceCheckSourceHeadRequest({ binding, ancestor, target })
}

export function snapshotRequest(intent: WorkspaceCheckIntent): {
  path: string
  body: { workspaceRepository: Binding } | { workspaceRepository: Binding; commit: string }
} {
  return backend.workspaceCheckSourceSnapshotRequest({ intent })
}

export function checkedHead(value: unknown, binding: Binding, target?: Target): { commit: string; tree: string } {
  const decision = backend.workspaceCheckSourceCheckedHead({
    value: value ?? null,
    valueUndefined: value === undefined,
    binding,
    target: target ?? null,
  })
  if (decision.kind === "ok") return { commit: decision.commit, tree: decision.tree }
  if (decision.kind === "nullish") {
    // Preserve the original native TypeError for a null/undefined response body.
    const body = value as Record<string, unknown>
    void body
    void body.workspaceRepository
  }
  if (decision.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  throw new CheckError(decision.status, decision.code)
}
