import { WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER } from "../workspace-check-stream"
import type { ConversationState } from "../state"
import type { WorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import type { WorkspaceCheckIntent, WorkspaceCheckRequest } from "../workspace-check"
import { WorkspaceRepositoryValidationError } from "../workspace-repository"
import { backend } from "../blood/backend"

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

export function bindingDecision(state: ConversationState, binding: WorkspaceCheckIntent["binding"]) {
  return backend.workspaceChecksBindingDecision({
    workspaceRepository: state.workspaceRepository ?? null,
    binding: binding ?? null,
  }).kind
}
/** Check the recorded owner and repository before a native check claims work or applies its result. */
export function matchesWorkspaceCheckTurnOwner(state: ConversationState, owner: WorkspaceCheckTurnOwner,
  binding: WorkspaceCheckIntent["binding"]): boolean {
  return backend.workspaceChecksTurnOwnerMatches({ state, owner, binding })
}

export function cancel(stream: ReadableStream<Uint8Array> | null): void {
  try { void stream?.cancel().catch(() => {}) } catch { /* Best effort on an already closed or locked stream. */ }
}

export function uploadDescriptor(response: Response) {
  const body = response.body
  const decision = backend.workspaceChecksUploadDescriptor({
    bodyPresent: body !== null,
    bytesHeader: response.headers.get(WORKSPACE_CHECK_BYTES_HEADER),
    digest: response.headers.get(WORKSPACE_CHECK_DIGEST_HEADER),
  })
  if (!decision.ok || !body) {
    cancel(body)
    throw new CheckError(decision.status, decision.code)
  }
  return { bytes: decision.bytes, digest: decision.digest, body }
}
