import type { ConversationState, ConversationStore } from "../state"
import { workspaceRevisionBackend as backend } from "../blood/api-workspace-revision"
import { newTurn, turnDigest, waitingKey } from "../turns"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import { type WorkspaceRevisionSelection, WorkspaceRevisionBlocked, type WorkspaceRevisionTurn } from "../workspace-revision"
import type { ConversationAdmissions, QueueAdmissionOutcome } from "./admissions"
import type { MessageRequest } from "./requests"
import { queueAcceptedReceipt, queueRefusalReceipt, refusedTurnReceipt } from "./turn-replies"
import type { ConversationWorkspaceChecks } from "./workspace-checks"

type EnqueuedOutcome = Extract<QueueAdmissionOutcome, { kind: "enqueued" }>
type RefusedQueueOutcome = Extract<QueueAdmissionOutcome, { kind: "replayed" | "conflict" | "expired" }>
type RevisionReplyPlan = { error: string; status: number; code: string; cacheControl: string }

function revisionError(plan: RevisionReplyPlan): Response {
  return Response.json({ ok: false, error: plan.error, code: plan.code }, {
    status: plan.status,
    headers: { "cache-control": plan.cacheControl },
  })
}

function revisionReceipt(store: ConversationStore, result: QueueAdmissionOutcome, turn: ReturnType<typeof newTurn>): Promise<Response> | Response {
  const plan = backend.workspaceRevisionReceiptPlan({
    kind: result.kind,
    duplicate: result.kind === "enqueued" ? result.duplicate : null,
    turn: result.kind === "enqueued" ? result.turn ?? null : null,
  })
  if (plan.action === "conflict") return revisionError(plan)
  if (plan.action === "accepted") return queueAcceptedReceipt(result as EnqueuedOutcome, turn)
  if (plan.action === "refused") return refusedTurnReceipt(store, result as RefusedQueueOutcome)
  return queueRefusalReceipt(result as Exclude<QueueAdmissionOutcome, EnqueuedOutcome>)
}

export interface RevisionSubmission {
  key: string
  review: WorkspaceRevisionSelection
  prompt: string
  digest: string
}

/** Both submission and read-only lookup use the original ordered, parsed selection. */
export async function describeRevision(input: MessageRequest, prompt: string, key?: string): Promise<RevisionSubmission | Response> {
  // The caller already supplied the formatted prompt, including any user prefix.
  const plan = backend.workspaceRevisionSubmitPlan({
    text: prompt, key: key ?? null, replaceQueue: input.replaceQueue ?? null,
    delivery: input.delivery === undefined ? "queue" : input.delivery ?? "",
    user: null, revision: input.revision ?? null,
  })
  if (plan.action === "reply") return revisionError(plan)
  const digest = await turnDigest({ text: plan.digestText, delivery: "revision" })
  return { key: plan.key as string, review: plan.review, prompt, digest }
}

function revisionConflict() {
  return revisionError({ error: "idempotency_conflict", status: 409, code: "WORKSPACE_REVISION_KEY_CONFLICT", cacheControl: "no-store" })
}

/** Legacy waiting entries can predate the turn key index. Never adopt an unproven one. */
export function waitingRevisionReceipt(store: ConversationStore, state: ConversationState, revision: RevisionSubmission) {
  const prior = waitingKey(state, revision.key, state.queue?.length ?? 0, revision.digest)
  if (!prior) return undefined
  return prior.kind === "enqueued" ? revisionConflict() : refusedTurnReceipt(store, prior)
}

export async function submitWorkspaceRevision(
  deps: { store: ConversationStore; admissions: ConversationAdmissions },
  { key, review, prompt, digest }: RevisionSubmission,
): Promise<Response> {
  const state = await deps.store.get()
  const session = backend.workspaceRevisionSessionPlan({ sessionID: state.sessionID ?? null })
  if (session.action === "reply") return revisionError(session)
  const turn = {
    ...newTurn({ delivery: "queue", digest, state: "queued" }),
    revision: { ...review, sessionID: session.sessionID },
  }
  const result = await deps.admissions.enqueue(prompt, undefined, {
    idempotencyKey: key,
    turn,
  })
  return revisionReceipt(deps.store, result, turn)
}

function revisionBinding(state: ConversationState, revision: WorkspaceRevisionTurn): WorkspaceRepositoryReceipt {
  const plan = backend.workspaceRevisionBindingGate({
    state: { sessionID: state.sessionID, workspaceRepository: state.workspaceRepository },
    revision,
  })
  if (plan.action !== "continue") throw new WorkspaceRevisionBlocked(plan.code)
  return parseWorkspaceRepositoryReceipt(state.workspaceRepository)
}

export async function verifyWorkspaceRevision(
  revision: WorkspaceRevisionTurn,
  store: Pick<ConversationStore, "get">,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead">,
  credential: (repository: string) => Promise<string | undefined>,
): Promise<void> {
  const binding = revisionBinding(await store.get(), revision)
  const head = await checks.reviewHead(binding, revision.remoteHead ?? undefined)
  const checkout = backend.workspaceRevisionCheckoutGate({ head: head ?? null, revision })
  if (checkout.action !== "continue") throw new WorkspaceRevisionBlocked(checkout.code)
  let remote: string | null | undefined
  try {
    remote = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token: await credential(binding.repository) })
  } catch { throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_REMOTE_UNVERIFIED") }
  const remoteGate = backend.workspaceRevisionRemoteGate({
    remote: remote === undefined ? null : remote,
    remotePresent: remote !== undefined,
    revision,
  })
  if (remoteGate.action !== "continue") throw new WorkspaceRevisionBlocked(remoteGate.code)
}
