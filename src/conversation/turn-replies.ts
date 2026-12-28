import { turnRepliesBackend as backend } from "../blood/api-turn-replies"
import { branchReceipt } from "./branch-receipt"
import type { ConversationState, ConversationStore, KeyValueStorage, QueuedMessage } from "../state"
import { SLACK_ENGAGEMENT_PATH } from "../adapters/slack"
import { publicTurn, reconcileLostQueueTurn, turnByID, type TurnRecord } from "../turns"
import { withNativeUsage, settlementStatus, turnAttention, turnProgress, turnRetryStatus } from "../work-progress"
import { WORK_REPLY_CURSOR_HEADER } from "../events"
import type { ConversationDeliveryControls } from "./delivery-controls"
import type { QueueAdmissionOutcome } from "./admissions"
import { turnList } from "./turn-list"
import type { NativeExecutionUsage } from "./native-execution-usage"
import type { WorkOrder } from "../work-order"
import { sha256Hex } from "../control-auth"
import { WORK_RUN_TRANSFER_SOURCE_PATH, type WorkRunTransferSnapshot } from "../work-run-transfer"
import { appendDelegationEvent, readIssuedDelegation, readDelegationRecord, type DelegationRecord } from "../delegation-ledger"
import { projectDelegationHandle, publicDelegationSummary } from "../delegation-handle"
import { callerFromRequest, UNKNOWN_CALLER, type TrustedCaller } from "../caller-context"
import type { WorkspaceCheckObservation } from "../workspace-check"
import { previewTurnDeadline, type TurnDeadlinePreview } from "../turn-deadline"
import { loadTurnDeadlineContext } from "./turn-deadline-clock"
import type { ConversationTransactionStorage } from "./mutation"
import { ANSWER_IDEMPOTENCY_KEY_PATTERN } from "../questions"

type UsageReader = Pick<NativeExecutionUsage, "get" | "getMany">

function respond(plan: { status: number; json: boolean; body: unknown }): Response {
  return plan.json ? Response.json(plan.body, { status: plan.status }) : new Response(null, { status: plan.status })
}

/**
 * HTTP answers for turn identity (R1-4a). Every receipt is built here so the
 * message pipeline only decides which answer applies, and status never projects
 * more than the stored turn holds.
 */

/** A key whose turn was pruned: never a 500, never a resurrected turn. */
export function turnExpiredReceipt(): Response {
  return respond(backend.turnReceiptPlan({ kind: "expired", turnID: null, engaged: null }))
}

/** The same key with different content is a conflict, not a replay. */
export function turnConflictReceipt(turnID: string): Response {
  if (!turnID) return Response.json({ ok: false, error: "idempotency_conflict" }, { status: 409 })
  return respond(backend.turnReceiptPlan({ kind: "conflict", turnID, engaged: null }))
}

/** The waiting queue entry behind a key, if it is still queued. */
export interface QueuedEntry {
  id: string
  position: number
  depth: number
}

export function queuedEntry(
  queue: readonly QueuedMessage[],
  matches: (entry: QueuedMessage) => boolean,
): QueuedEntry | undefined {
  const index = queue.findIndex(matches)
  return backend.turnQueuedEntry({ queue, index }) ?? undefined
}

/** The queue receipt fields every replay answer shares. */
export function queuedEntryReceipt(entry: QueuedEntry | undefined): Record<string, unknown> {
  return backend.turnQueuedEntryReceipt({ entry: entry ?? null })
}

/** A queued revision's private session pin is not proof of dispatch to today's session. */
function replaySessionFallback(state: ConversationState, current?: TurnRecord) {
  return current && !current.revision ? state.sessionID : undefined
}

function retainedDelegationFields(record: DelegationRecord | undefined, turn: TurnRecord, state?: ConversationState) {
  if (!record) return {}
  const handle = projectDelegationHandle({ record, turn, state })
  return handle ? { delegation: publicDelegationSummary(record), handle } : {}
}

/** A repeated key answers with the turn it already started. */
export async function turnReplayReceipt(store: ConversationStore, turn: TurnRecord, usage?: UsageReader, storage?: KeyValueStorage): Promise<Response> {
  const state = await store.get()
  const current = turnByID(state, turn.id)
  const observed = reconcileLostQueueTurn(state, current ?? turn)
  const plan = backend.turnReplayPlan({
    state: { queue: state.queue, sessionID: replaySessionFallback(state, current) },
    turn, current: current ?? null, observed,
  })
  if (plan.kind === "in_progress") return Response.json(plan.body, { status: plan.status })
  const [nativeExecution, workOrder, delegation] = await Promise.all([
    usage?.get(observed.id), store.turnWorkOrder(observed), readIssuedDelegation(storage, observed.id),
  ])
  return Response.json({
    ...plan.body,
    turn: { ...publicTurn(observed, { activeReservationID: state.budgetReservation?.reservationID, nativeExecution }), workOrder },
    ...retainedDelegationFields(delegation, observed, state),
  })
}

/** Every non-created turn decision, in one place. */
export type RefusedTurn =
  | { kind: "replayed"; turn: TurnRecord }
  | { kind: "conflict"; turnID: string }
  | { kind: "expired" }

export async function refusedTurnReceipt(
  store: ConversationStore,
  result: RefusedTurn,
  usage?: UsageReader,
  storage?: KeyValueStorage,
): Promise<Response> {
  if (result.kind === "conflict") return turnConflictReceipt(result.turnID)
  if (result.kind === "expired") return turnExpiredReceipt()
  return turnReplayReceipt(store, result.turn, usage, storage)
}

/** Nothing was queued: the caller gets the refusal, never a turn id. */
export function queueRefusalReceipt(result: Exclude<QueueAdmissionOutcome, { kind: "enqueued" }>): Response {
  return respond(backend.turnQueueRefusal(result))
}

/** Accepted and waiting: the turn exists now, but its work has not started. */
export function queueAcceptedReceipt(
  result: Extract<QueueAdmissionOutcome, { kind: "enqueued" }>,
  fallback: TurnRecord,
  workOrder?: WorkOrder,
  delegation?: { record: DelegationRecord; state?: ConversationState },
): Response {
  const turn = result.turn ?? fallback
  const plan = backend.turnQueueAccepted({
    result,
    publicTurn: publicTurn(turn),
    workOrderPresent: workOrder !== undefined,
    workOrder: workOrder ?? null,
  })
  if (!delegation) return respond(plan)
  return Response.json({
    ...(plan.body as Record<string, unknown>),
    ...retainedDelegationFields(delegation.record, turn, delegation.state),
  }, { status: plan.status })
}

/** Cancel exactly one waiting entry or request interruption of a running turn. */
export async function cancelTurn(
  delivery: Pick<ConversationDeliveryControls, "cancel">,
  turnID: string,
  options: { storage?: KeyValueStorage; caller?: TrustedCaller } = {},
): Promise<Response> {
  const result = await delivery.cancel(turnID)
  if (result.ok && options.storage) {
    await appendDelegationEvent(options.storage, turnID, {
      type: "cancel_requested",
      actor: options.caller ?? UNKNOWN_CALLER,
      decision: { kind: "cancel", outcome: "requested" },
    }).catch(() => undefined)
  }
  return respond(backend.turnCancelPlan(result))
}

/** `GET /turns/:id/reply`: the assistant text this conversation still retains. */
export async function turnReplyReceipt(store: ConversationStore, turnID: string, storage?: KeyValueStorage): Promise<Response> {
  const snapshot = await store.readTurnOutput(turnID)
  if (!snapshot) return missingTurnResponse(turnID, storage)
  const { cursor, output, reply = "" } = snapshot
  return Response.json({
    reply, ...output,
  }, { headers: { [WORK_REPLY_CURSOR_HEADER]: String(cursor), "cache-control": "no-store" } })
}

/** `POST /turns/:id/continue`, or undefined for any other request. */
function continuationTarget(request: Request, pathname: string): string | undefined {
  if (request.method !== "POST" || !pathname.startsWith("/turns/") || !pathname.endsWith("/continue")) {
    return undefined
  }
  return decodeURIComponent(pathname.slice("/turns/".length, -"/continue".length))
}

async function continuationRoute(request: Request, pathname: string, control: TurnControl): Promise<Response | undefined> {
  const turnID = continuationTarget(request, pathname)
  if (turnID === undefined) return undefined
  if (!turnID) return Response.json({ ok: false, error: "invalid turn id" }, { status: 400 })
  const body = await request.json().catch(() => undefined) as { idempotencyKey?: unknown } | undefined
  const key = body?.idempotencyKey
  if (typeof key !== "string" || !ANSWER_IDEMPOTENCY_KEY_PATTERN.test(key)) {
    return Response.json({ ok: false, error: "invalid idempotencyKey" }, { status: 400 })
  }
  if (!control.continue) return Response.json({ ok: false, error: "continuation unavailable" }, { status: 503 })
  return control.continue(turnID, key)
}

/** `POST /turns/:id/cancel`, or undefined for any other request. */
/**
 * Passive GETs served by the conversation itself. They answer from stored state
 * or the live runtime and must never start lifecycle recovery or jobs.
 */
export interface TurnControl {
  nativeUsage?: UsageReader
  /** Read-only preview for the dispatch captured in this receipt. */
  deadline?(state: ConversationState): Promise<TurnDeadlinePreview | undefined>
  /** Re-arm one exhausted retry at the caller's request; never creates a reservation. */
  continue?(turnID: string, key: string): Promise<Response>
  turnCheckObservation?(turnID: string): Promise<WorkspaceCheckObservation | undefined>
  storage?: KeyValueStorage
  recent?(): Promise<Response>
  questions(): Promise<Response>
  answer(requestID: string, body: unknown): Promise<Response>
  cancel(turnID: string, caller?: TrustedCaller): Promise<Response>
}

export async function passiveReadRoute(
  request: Request,
  store: ConversationStore,
  control: TurnControl,
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname
  if (pathname === "/recent-requests") return control.recent?.()
  const continuation = await continuationRoute(request, pathname, control)
  if (continuation) return continuation
  const route = backend.turnRoutePlan({
    method: request.method,
    pathname,
    transferPrefix: WORK_RUN_TRANSFER_SOURCE_PATH,
    slackEngagementPath: SLACK_ENGAGEMENT_PATH,
  })
  if (route.kind === "cancel") {
    const cancelID = decodeURIComponent(route.id)
    const decision = backend.turnIdPlan({ kind: "cancel", decoded: cancelID, decodeFailed: false })
    if (!decision.ok) return Response.json({ error: decision.error }, { status: decision.status })
    return control.cancel(decision.id, callerFromRequest(request))
  }
  if (route.kind === "question_answer") {
    const requestID = decodeURIComponent(route.id)
    const decision = backend.turnIdPlan({ kind: "question", decoded: requestID, decodeFailed: false })
    if (!decision.ok) return Response.json({ error: decision.error }, { status: decision.status })
    return control.answer(decision.id, await request.json().catch(() => undefined))
  }
  if (route.kind === "none") return undefined
  return passiveGetRoute(route, store, control)
}

export async function storedTurnDeadline(storage: ConversationTransactionStorage, state: ConversationState) {
  const now = Date.now()
  const context = await loadTurnDeadlineContext(storage, state, now)
  return previewTurnDeadline(state, now, context)
}

async function receiptDeadline(state: ConversationState, deadline: TurnControl["deadline"]) {
  try {
    return await deadline?.(state)
  } catch {
    return undefined
  }
}

export async function turnListReceipt(store: ConversationStore, nativeUsage?: UsageReader, deadline?: TurnControl["deadline"]) {
  const state = await store.get()
  const list = turnList(state, await receiptDeadline(state, deadline))
  const usage = await nativeUsage?.getMany(list.turns.map(turn => turn.id))
  for (const turn of list.turns) {
    turn.accounting.nativeExecution = usage?.get(turn.id) ?? turn.accounting.nativeExecution
  }
  if (list.lastProgress) list.lastProgress = withNativeUsage(list.lastProgress, usage?.get(list.lastProgress.turnID))
  return Response.json(list)
}

async function slackEngagementReceipt(store: ConversationStore): Promise<Response> {
  const state = await store.get()
  return respond(backend.turnReceiptPlan({ kind: "slack_engagement", turnID: null, engaged: state.slackEngaged ?? null }))
}

async function passiveGetRoute(
  route: { kind: string; id: string },
  store: ConversationStore,
  control: TurnControl,
): Promise<Response | undefined> {
  if (route.kind === "transfer_source") return transferSource(store, route.id)
  if (route.kind === "slack_engagement") return slackEngagementReceipt(store)
  if (route.kind === "questions") return control.questions()
  if (route.kind === "branch_receipt") return Response.json(branchReceipt(await store.get()))
  if (route.kind === "turns") return turnListReceipt(store, control.nativeUsage, control.deadline)
  if (route.kind === "turn_reply") return turnReplyReceipt(store, decodeURIComponent(route.id), control.storage)
  if (route.kind === "turn_status") return turnStatusReceipt(store, route.id, control)
  return undefined
}

async function transferSource(store: ConversationStore, turnID: string): Promise<Response> {
  const retained = await store.readTurnOutput(turnID)
  if (!retained) return Response.json({ error: "unknown_turn" }, { status: 404 })
  const { turn, state, reply } = retained
  if (turn.repositoryUsageUnknown) return Response.json({ error: "transfer_source_not_settled" }, { status: 409 })
  const replyFits = typeof reply === "string" && backend.turnTransferReplyFits(reply)
  const plan = backend.turnTransferSourcePlan({
    retained: true,
    state: { budgetReservation: state.budgetReservation },
    turn, reply: replyFits ? reply : null, replyFits,
  })
  if (!plan.ok || !plan.source || reply === undefined) return Response.json(plan.body, { status: plan.status })
  return Response.json({ source: { ...plan.source, replySHA256: await sha256Hex(reply) }, reply } satisfies WorkRunTransferSnapshot,
    { headers: { "cache-control": "no-store" } })
}

async function missingTurnResponse(id: string, storage?: KeyValueStorage): Promise<Response> {
  const delegation = await readDelegationRecord(storage, id).catch(() => undefined)
  return delegation
    ? Response.json({ ok: false, error: "handle_expired" }, { status: 410 })
    : Response.json({ error: "unknown_turn" }, { status: 404 })
}

async function delegationFields(
  id: string,
  turn: TurnRecord,
  state: ConversationState,
  storage?: KeyValueStorage,
): Promise<Record<string, unknown>> {
  const delegation = await readIssuedDelegation(storage, id).catch(() => undefined)
  return retainedDelegationFields(delegation, turn, state)
}

function decodedTurnID(rawID: string) {
  try { return decodeURIComponent(rawID) } catch { return undefined }
}

export async function turnStatusReceipt(store: ConversationStore, rawID: string,
  control: Pick<TurnControl, "nativeUsage" | "storage" | "turnCheckObservation" | "deadline"> = {}): Promise<Response> {
  const id = decodedTurnID(rawID)
  if (!id) return Response.json({ error: "invalid turn id" }, { status: 400 })
  const snapshot = await store.readTurnOutput(id, true)
  if (!snapshot) return missingTurnResponse(id, control.storage)
  return Response.json(await turnStatusBody(snapshot, control))
}

/** Attach the bounded preview without widening the receipt when no clock applies. */
function withDeadline<T extends object>(receipt: T, deadline?: TurnDeadlinePreview): T | (T & { deadline: TurnDeadlinePreview }) {
  return deadline ? { ...receipt, deadline } : receipt
}

type TurnSnapshot = NonNullable<Awaited<ReturnType<ConversationStore["readTurnOutput"]>>>

async function turnStatusBody(
  { state, turn: stored, output, workOrder }: TurnSnapshot,
  { nativeUsage, storage, turnCheckObservation, deadline }: Pick<TurnControl, "nativeUsage" | "storage" | "turnCheckObservation" | "deadline">,
) {
  const turn = reconcileLostQueueTurn(state, stored)
  // Keep the store's output classification: it distinguishes empty and expired replies.
  const plan = backend.turnStatusProjection({
    state: { turnCompletion: state.turnCompletion, turnRetry: state.turnRetry, budgetReservation: state.budgetReservation },
    turn, hasOutput: output.available,
  })
  const [nativeExecution, workspaceCheck, delegation, deadlinePreview] = await Promise.all([
    nativeUsage?.get(turn.id), turnCheckObservation?.(turn.id), delegationFields(turn.id, turn, state, storage),
    state.turnID === turn.id ? receiptDeadline(state, deadline) : undefined,
  ])
  return withDeadline({
    turn: {
      ...publicTurn(turn, {
        activeReservationID: state.budgetReservation?.reservationID,
        nativeExecution,
        completion: plan.completion ?? undefined,
      }),
      workOrder,
      progress: withNativeUsage(turnProgress(state, turn), nativeExecution),
      workspaceCheck,
      attention: turnAttention(state, turn),
      settlement: plan.ownsSettlement ? settlementStatus(state) : null,
      retry: plan.ownsRetry ? turnRetryStatus(state) : null,
      output,
    },
    ...delegation,
  }, deadlinePreview)
}
