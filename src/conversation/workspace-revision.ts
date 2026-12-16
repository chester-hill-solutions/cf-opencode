import type { ConversationState, ConversationStore } from "../state"
import { newTurn, turnDigest, waitingKey } from "../turns"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import { parseWorkspaceRevision, WorkspaceRevisionBlocked, type WorkspaceRevisionTurn } from "../workspace-revision"
import type { ConversationAdmissions, QueueAdmissionOutcome } from "./admissions"
import type { MessageRequest } from "./requests"
import { queueAcceptedReceipt, queueRefusalReceipt, refusedTurnReceipt } from "./turn-replies"
import type { ConversationWorkspaceChecks } from "./workspace-checks"

function revisionError(error: string, status: number, code: string): Response {
  return Response.json({ ok: false, error, code }, { status, headers: { "cache-control": "no-store" } })
}

export interface RevisionSubmission {
  key: string
  review: ReturnType<typeof parseWorkspaceRevision>
  prompt: string
  digest: string
}

/** Both submission and read-only lookup use the original ordered, parsed selection. */
export async function describeRevision(input: MessageRequest, prompt: string, key?: string): Promise<RevisionSubmission | Response> {
  if (!key || input.replaceQueue || (input.delivery !== undefined && input.delivery !== "queue")) {
    return revisionError("A revision requires an idempotency key and ordinary queue delivery.", 400, "INVALID_WORKSPACE_REVISION")
  }
  let review: RevisionSubmission["review"]
  try { review = parseWorkspaceRevision(input.revision) }
  catch { return revisionError("A revision requires the reviewed binding, base, commit, tree and expected remote head (SHA or null).", 400, "INVALID_WORKSPACE_REVISION") }
  const digest = await turnDigest({ text: JSON.stringify([review, prompt]), delivery: "revision" })
  return { key, review, prompt, digest }
}

function revisionConflict() {
  return revisionError("idempotency_conflict", 409, "WORKSPACE_REVISION_KEY_CONFLICT")
}

/** Legacy waiting entries can predate the turn key index. Never adopt an unproven one. */
export function waitingRevisionReceipt(store: ConversationStore, state: ConversationState, revision: RevisionSubmission) {
  const prior = waitingKey(state, revision.key, state.queue?.length ?? 0, revision.digest)
  if (!prior) return undefined
  return prior.kind === "enqueued" ? revisionConflict() : refusedTurnReceipt(store, prior)
}

function revisionReceipt(store: ConversationStore, result: QueueAdmissionOutcome, turn: ReturnType<typeof newTurn>): Promise<Response> | Response {
  if (result.kind === "enqueued") {
    return result.duplicate && !result.turn
      ? revisionConflict()
      : queueAcceptedReceipt(result, turn)
  }
  if (result.kind === "replayed" || result.kind === "conflict" || result.kind === "expired") return refusedTurnReceipt(store, result)
  return queueRefusalReceipt(result)
}

export async function submitWorkspaceRevision(
  deps: { store: ConversationStore; admissions: ConversationAdmissions },
  { key, review, prompt, digest }: RevisionSubmission,
): Promise<Response> {
  const state = await deps.store.get()
  if (!state.sessionID) return revisionError("There is no existing conversation session to revise.", 409, "WORKSPACE_REVISION_SESSION_UNAVAILABLE")
  const turn = { ...newTurn({ delivery: "queue", digest, state: "queued" }), revision: { ...review, sessionID: state.sessionID } }
  const result = await deps.admissions.enqueue(prompt, undefined, { idempotencyKey: key, turn })
  return revisionReceipt(deps.store, result, turn)
}

function revisionBinding(state: ConversationState, revision: WorkspaceRevisionTurn): WorkspaceRepositoryReceipt {
  if (state.sessionID !== revision.sessionID) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_SESSION_CHANGED")
  const stored = state.workspaceRepository
  if (stored?.status !== "bound" || stored.bindingID !== revision.bindingID || stored.baseCommit !== revision.base) {
    throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_BINDING_CHANGED")
  }
  return parseWorkspaceRepositoryReceipt(stored)
}

export async function verifyWorkspaceRevision(
  revision: WorkspaceRevisionTurn,
  store: Pick<ConversationStore, "get">,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead">,
  credential: (repository: string) => Promise<string | undefined>,
): Promise<void> {
  const binding = revisionBinding(await store.get(), revision)
  const head = await checks.reviewHead(binding, revision.remoteHead ?? undefined)
  if (!head) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_CHECKOUT_UNVERIFIED")
  if (head.commit !== revision.commit || head.tree !== revision.tree) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_CHECKOUT_CHANGED")
  let remote: string | null
  try {
    remote = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token: await credential(binding.repository) })
  } catch { throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_REMOTE_UNVERIFIED") }
  if (remote !== revision.remoteHead) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_REMOTE_CHANGED")
}
