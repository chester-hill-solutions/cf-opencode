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
import { WORK_RUN_TRANSFER_SOURCE_PATH, workRunTransferReplyFits, type WorkRunTransferSnapshot } from "../work-run-transfer"
import { appendDelegationEvent, readIssuedDelegation, readDelegationRecord, type DelegationRecord } from "../delegation-ledger"
import { projectDelegationHandle, publicDelegationSummary } from "../delegation-handle"
import { callerFromRequest, UNKNOWN_CALLER, type TrustedCaller } from "../caller-context"
import type { WorkspaceCheckObservation } from "../workspace-check"
import { previewTurnDeadline, type TurnDeadlinePreview } from "../turn-deadline"
import { loadTurnDeadlineContext } from "./turn-deadline-clock"
import type { ConversationTransactionStorage } from "./mutation"
import { ANSWER_IDEMPOTENCY_KEY_PATTERN } from "../questions"

type UsageReader = Pick<NativeExecutionUsage, "get" | "getMany">

/**
 * HTTP answers for turn identity (R1-4a). Every receipt is built here so the
 * message pipeline only decides which answer applies, and status never projects
 * more than the stored turn holds.
 */

/** A key whose turn was pruned: never a 500, never a resurrected turn. */
export function turnExpiredReceipt(): Response {
  return Response.json({ ok: false, error: "turn_expired" }, { status: 410 })
}

/** The same key with different content is a conflict, not a replay. */
export function turnConflictReceipt(turnID: string): Response {
  return Response.json({ ok: false, error: "idempotency_conflict", turnID: turnID || undefined }, { status: 409 })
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
  const position = queue.findIndex(matches)
  const entry = position < 0 ? undefined : queue[position]
  return entry ? { id: entry.id, position: position + 1, depth: queue.length } : undefined
}

/** The queue receipt fields every replay answer shares. */
export function queuedEntryReceipt(entry: QueuedEntry | undefined): Record<string, unknown> {
  return entry ? { queued: true, delivery: "queue", queue: entry } : {}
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
  if (turn.state === "accepted" && (!current || current.state === "accepted")) {
    return Response.json({ ok: false, error: "admission_in_progress" }, { status: 409 })
  }
  const queue = state.queue ?? []
  const observed = reconcileLostQueueTurn(state, current ?? turn)
  const entry = queuedEntry(queue, (candidate) => candidate.id === observed.queueID)
  const [nativeExecution, workOrder, delegation] = await Promise.all([
    usage?.get(observed.id), store.turnWorkOrder(observed), readIssuedDelegation(storage, observed.id),
  ])
  return Response.json({
    ok: true,
    replayed: true,
    duplicate: true,
    sessionID: observed.sessionID ?? replaySessionFallback(state, current),
    ...queuedEntryReceipt(entry),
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
  const status = result.kind === "queue_full" ? 429 : result.kind === "admission_in_progress" ? 409 : 503
  return Response.json({ ok: false, error: result.kind, ...result }, { status })
}

/** Accepted and waiting: the turn exists now, but its work has not started. */
export function queueAcceptedReceipt(
  result: Extract<QueueAdmissionOutcome, { kind: "enqueued" }>,
  fallback: TurnRecord,
  workOrder?: WorkOrder,
  delegation?: { record: DelegationRecord; state?: ConversationState },
): Response {
  const turn = result.turn ?? fallback
  const retained = delegation ? retainedDelegationFields(delegation.record, turn, delegation.state) : {}
  return Response.json({
    ok: true,
    replayed: false,
    queued: true,
    delivery: "queue",
    queue: {
      id: result.id,
      position: result.position,
      depth: result.depth,
      limit: result.limit,
      ...(result.duplicate ? { duplicate: true } : {}),
    },
    turn: {
      ...publicTurn(turn),
      workOrder,
      ...(result.duplicate ? {} : { queuePosition: result.position }),
    },
    ...retained,
  }, { status: 202 })
}

/** Cancel exactly one waiting entry or request interruption of a running turn. */
export async function cancelTurn(
  delivery: Pick<ConversationDeliveryControls, "cancel">,
  turnID: string,
  options: { storage?: KeyValueStorage; caller?: TrustedCaller } = {},
): Promise<Response> {
  const result = await delivery.cancel(turnID)
  if (!result.ok && result.status === 404) return Response.json({ error: result.error }, { status: 404 })
  if (!result.ok) return Response.json({ ok: false, error: result.error ?? "cannot_target" }, { status: result.status })
  const { queuedCleared } = result
  if (options.storage) {
    await appendDelegationEvent(options.storage, turnID, {
      type: "cancel_requested",
      actor: options.caller ?? UNKNOWN_CALLER,
      decision: { kind: "cancel", outcome: "requested" },
    }).catch(() => undefined)
  }
  return Response.json({
    ok: true,
    cancellation: { requested: true, queuedCleared, observedStop: false, settled: queuedCleared },
  }, { status: 202 })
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

function replyTarget(pathname: string): string | undefined {
  if (!pathname.startsWith("/turns/") || !pathname.endsWith("/reply")) return undefined
  return decodeURIComponent(pathname.slice("/turns/".length, -"/reply".length))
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
function cancelTarget(request: Request, pathname: string): string | undefined {
  if (request.method !== "POST" || !pathname.startsWith("/turns/") || !pathname.endsWith("/cancel")) {
    return undefined
  }
  return decodeURIComponent(pathname.slice("/turns/".length, -"/cancel".length))
}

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
  const cancelID = cancelTarget(request, pathname)
  if (cancelID !== undefined) {
    return cancelID ? control.cancel(cancelID, callerFromRequest(request)) : Response.json({ error: "invalid turn id" }, { status: 400 })
  }
  if (request.method === "POST" && pathname.startsWith("/questions/")) {
    const requestID = decodeURIComponent(pathname.slice("/questions/".length))
    if (!requestID) return Response.json({ error: "invalid question id" }, { status: 400 })
    return control.answer(requestID, await request.json().catch(() => undefined))
  }
  if (request.method !== "GET") return undefined
  return passiveGetRoute(pathname, store, control)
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

async function passiveGetRoute(pathname: string, store: ConversationStore, control: TurnControl) {
  if (pathname.startsWith(WORK_RUN_TRANSFER_SOURCE_PATH)) return transferSource(store, pathname.slice(WORK_RUN_TRANSFER_SOURCE_PATH.length))
  const directRoutes: Record<string, () => Promise<Response>> = {
    [SLACK_ENGAGEMENT_PATH]: async () => new Response(null, { status: (await store.get()).slackEngaged ? 204 : 404 }),
    "/questions": () => control.questions(),
    "/branch-receipt": async () => Response.json(branchReceipt(await store.get())),
  }
  const directRoute = directRoutes[pathname]
  if (directRoute) return directRoute()
  if (pathname === "/turns") return turnListReceipt(store, control.nativeUsage, control.deadline)
  const replyID = replyTarget(pathname)
  if (replyID !== undefined) return turnReplyReceipt(store, replyID, control.storage)
  if (pathname.startsWith("/turns/")) return turnStatusReceipt(store, pathname.slice("/turns/".length), control)
  return undefined
}

async function transferSource(store: ConversationStore, turnID: string): Promise<Response> {
  const retained = await store.readTurnOutput(turnID)
  if (!retained) return Response.json({ error: "unknown_turn" }, { status: 404 })
  const { turn, state, reply } = retained
  if (turn.state !== "completed" || turn.finishedAt === undefined || ownsSettlement(state, turn) || turn.githubReview?.held || turn.repositoryUsageUnknown) {
    return Response.json({ error: "transfer_source_not_settled" }, { status: 409 })
  }
  if (typeof reply !== "string" || !workRunTransferReplyFits(reply)) return Response.json({ error: "transfer_reply_unavailable" }, { status: 409 })
  return Response.json({ source: { turnID: turn.id, finishedAt: turn.finishedAt, replySHA256: await sha256Hex(reply) }, reply } satisfies WorkRunTransferSnapshot,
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
  const [nativeExecution, workspaceCheck, delegation, deadlinePreview] = await Promise.all([
    nativeUsage?.get(turn.id), turnCheckObservation?.(turn.id), delegationFields(turn.id, turn, state, storage),
    state.turnID === turn.id ? receiptDeadline(state, deadline) : undefined,
  ])
  return withDeadline({
    turn: {
      ...publicTurn(turn, {
        activeReservationID: state.budgetReservation?.reservationID,
        nativeExecution,
        ...completionOption(state, turn),
      }),
      workOrder,
      progress: withNativeUsage(turnProgress(state, turn), nativeExecution),
      workspaceCheck,
      attention: turnAttention(state, turn),
      settlement: ownsSettlement(state, turn) ? settlementStatus(state) : null,
      retry: state.turnRetry?.turnID === turn.id ? turnRetryStatus(state) : null,
      output,
    },
    ...delegation,
  }, deadlinePreview)
}

/** Completion evidence belongs only to the turn it names. */
function completionOption(
  state: ConversationState,
  turn: TurnRecord,
): { completion?: { at: number; outcome: "completed" | "failed" } } {
  const completion = state.turnCompletion
  if (!completion || completion.turnID !== turn.id) return {}
  return { completion: { at: completion.at, outcome: completion.outcome } }
}

/** Settlement belongs to the reservation owner, not to every retained turn. */
function ownsSettlement(state: ConversationState, turn: TurnRecord): boolean {
  return Boolean(turn.reservationID && turn.reservationID === state.budgetReservation?.reservationID)
}
