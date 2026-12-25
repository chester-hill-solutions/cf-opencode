import type { ConversationState, ConversationStore } from "../state"
import { backend } from "../blood/backend"
import { newTurn, turnDigest } from "../turns"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import { WorkspaceRevisionBlocked, type WorkspaceRevisionTurn } from "../workspace-revision"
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

export async function submitWorkspaceRevision(
  deps: { store: ConversationStore; admissions: ConversationAdmissions },
  input: MessageRequest,
  text: string,
  key: string | undefined,
): Promise<Response> {
  const plan = backend.workspaceRevisionSubmitPlan({
    text,
    key: key ?? null,
    replaceQueue: input.replaceQueue ?? null,
    delivery: input.delivery ?? null,
    user: input.user ?? null,
    revision: input.revision ?? null,
  })
  if (plan.action === "reply") return revisionError(plan)

  const state = await deps.store.get()
  const session = backend.workspaceRevisionSessionPlan({ sessionID: state.sessionID ?? null })
  if (session.action === "reply") return revisionError(session)
  const digest = await turnDigest({ text: plan.digestText, delivery: "revision" })
  const turn = {
    ...newTurn({ delivery: "queue", digest, state: "queued" }),
    revision: { ...plan.review, sessionID: session.sessionID },
  }
  const result = await deps.admissions.enqueue(plan.prompt, undefined, {
    idempotencyKey: plan.key as string,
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
  credential: () => Promise<string | undefined>,
): Promise<void> {
  const binding = revisionBinding(await store.get(), revision)
  const head = await checks.reviewHead(binding, revision.remoteHead ?? undefined)
  const checkout = backend.workspaceRevisionCheckoutGate({ head: head ?? null, revision })
  if (checkout.action !== "continue") throw new WorkspaceRevisionBlocked(checkout.code)
  let remote: string | null | undefined
  try {
    remote = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token: await credential() })
  } catch { throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_REMOTE_UNVERIFIED") }
  const remoteGate = backend.workspaceRevisionRemoteGate({
    remote: remote === undefined ? null : remote,
    remotePresent: remote !== undefined,
    revision,
  })
  if (remoteGate.action !== "continue") throw new WorkspaceRevisionBlocked(remoteGate.code)
}
