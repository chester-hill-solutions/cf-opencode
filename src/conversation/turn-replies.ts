import { branchReceipt } from "./branch-receipt"
import { backend } from "../blood/backend"
import type { ConversationStore, QueuedMessage } from "../state"
import { SLACK_ENGAGEMENT_PATH } from "../adapters/slack"
import { publicTurn, reconcileLostQueueTurn, turnByID, type TurnRecord } from "../turns"
import { settlementStatus, turnAttention, turnProgress, turnRetryStatus } from "../work-progress"
import { WORK_REPLY_CURSOR_HEADER } from "../events"
import type { ConversationDeliveryControls } from "./delivery-controls"
import type { QueueAdmissionOutcome } from "./admissions"
import { turnList } from "./turn-list"
import type { NativeExecutionUsage } from "./native-execution-usage"
import type { WorkOrder } from "../work-order"
import { sha256Hex } from "../control-auth"
import { WORK_RUN_TRANSFER_SOURCE_PATH, type WorkRunTransferSnapshot } from "../work-run-transfer"

type UsageReader = Pick<NativeExecutionUsage, "get" | "getMany">

function respond(plan: { status: number; json: boolean; body: unknown }): Response {
  return plan.json ? Response.json(plan.body, { status: plan.status }) : new Response(null, { status: plan.status })
}

/**
 * HTTP answers for turn identity (R1-4a). Every receipt is built here so the
 * message pipeline only decides which answer applies, and status never projects
 * more than the stored turn holds. Decision plans live in
 * blood/backend/turn_replies.blood.
 */

/** A key whose turn was pruned: never a 500, never a resurrected turn. */
export function turnExpiredReceipt(): Response {
  return respond(backend.turnReceiptPlan({ kind: "expired", turnID: null, engaged: null }))
}

/** The same key with different content is a conflict, not a replay. */
export function turnConflictReceipt(turnID: string): Response {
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

/** A repeated key answers with the turn it already started. */
export async function turnReplayReceipt(store: ConversationStore, turn: TurnRecord, usage?: UsageReader): Promise<Response> {
  const state = await store.get()
  const current = turnByID(state, turn.id)
  const observed = reconcileLostQueueTurn(state, current ?? turn)
  const plan = backend.turnReplayPlan({
    state,
    turn,
    current: current ?? null,
    observed,
  })
  if (plan.kind === "in_progress") return Response.json(plan.body, { status: plan.status })
  const [nativeExecution, workOrder] = await Promise.all([usage?.get(observed.id), store.turnWorkOrder(observed)])
  return Response.json({
    ...plan.body,
    turn: { ...publicTurn(observed, { activeReservationID: state.budgetReservation?.reservationID, nativeExecution }), workOrder },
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
): Promise<Response> {
  const plan = backend.turnRefusedPlan({
    kind: result.kind,
    turnID: result.kind === "conflict" ? result.turnID : null,
  })
  if (plan.action === "replay" && result.kind === "replayed") return turnReplayReceipt(store, result.turn, usage)
  return respond(plan)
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
): Response {
  const projected = publicTurn(result.turn ?? fallback)
  return respond(backend.turnQueueAccepted({
    result,
    publicTurn: projected,
    workOrderPresent: workOrder !== undefined,
    workOrder: workOrder ?? null,
  }))
}

/** Cancel exactly one waiting entry or request interruption of a running turn. */
export async function cancelTurn(
  delivery: ConversationDeliveryControls,
  turnID: string,
): Promise<Response> {
  const result = await delivery.cancel(turnID)
  return respond(backend.turnCancelPlan(result))
}

/** `GET /turns/:id/reply`: the assistant text this conversation still retains. */
export async function turnReplyReceipt(store: ConversationStore, turnID: string): Promise<Response> {
  const snapshot = await store.readTurnOutput(turnID)
  const found = Boolean(snapshot)
  const reply = snapshot ? (snapshot.reply === undefined ? "" : snapshot.reply) : ""
  const plan = backend.turnReplyPlan({
    found,
    turn: snapshot?.turn ?? null,
    replyLength: reply.length,
  })
  if (!snapshot || !plan.found) return Response.json(plan.body, { status: plan.status })
  const { cursor } = snapshot
  return Response.json({
    reply, ...plan.output,
  }, { headers: { [WORK_REPLY_CURSOR_HEADER]: String(cursor), "cache-control": "no-store" } })
}

/**
 * Passive GETs served by the conversation itself. They answer from stored state
 * or the live runtime and must never start lifecycle recovery or jobs.
 */
export interface TurnControl {
  nativeUsage?: UsageReader
  questions(): Promise<Response>
  answer(requestID: string, body: unknown): Promise<Response>
  cancel(turnID: string): Promise<Response>
}

export async function passiveReadRoute(
  request: Request,
  store: ConversationStore,
  control: TurnControl,
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname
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
    return control.cancel(decision.id)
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

async function passiveGetRoute(
  route: { kind: string; id: string },
  store: ConversationStore,
  control: TurnControl,
): Promise<Response | undefined> {
  if (route.kind === "transfer_source") return transferSource(store, route.id)
  if (route.kind === "slack_engagement") return slackEngagementReceipt(store)
  if (route.kind === "questions") return control.questions()
  if (route.kind === "branch_receipt") return Response.json(branchReceipt(await store.get()))
  if (route.kind === "turns") return turnListReceipt(store, control)
  if (route.kind === "turn_reply") return turnReplyReceipt(store, decodeURIComponent(route.id))
  if (route.kind === "turn_status") return turnStatusReceipt(store, route.id, control.nativeUsage)
  return undefined
}

async function slackEngagementReceipt(store: ConversationStore): Promise<Response> {
  const state = await store.get()
  return respond(backend.turnReceiptPlan({ kind: "slack_engagement", turnID: null, engaged: state.slackEngaged ?? null }))
}

async function turnListReceipt(store: ConversationStore, control: TurnControl): Promise<Response> {
  const list = turnList(await store.get())
  const usage = await control.nativeUsage?.getMany(list.turns.map(turn => turn.id))
  for (const turn of list.turns) {
    turn.accounting.nativeExecution = usage?.get(turn.id) ?? turn.accounting.nativeExecution
  }
  return Response.json(list)
}

type RetainedOutput = NonNullable<Awaited<ReturnType<ConversationStore["readTurnOutput"]>>>

function retainedReplyValue(retained: RetainedOutput | undefined): unknown {
  return retained && retained.reply !== undefined ? retained.reply : null
}

async function transferSource(store: ConversationStore, turnID: string): Promise<Response> {
  const retained = await store.readTurnOutput(turnID)
  const replyValue = retainedReplyValue(retained)
  const plan = backend.turnTransferSourcePlan({
    retained: Boolean(retained),
    state: retained ? retained.state : null,
    turn: retained ? retained.turn : null,
    reply: replyValue,
    replyFits: backend.turnTransferReplyFits(replyValue),
  })
  if (!plan.ok || plan.source === null) return Response.json(plan.body, { status: plan.status })
  const replyText = typeof replyValue === "string" ? replyValue : ""
  return Response.json({ source: { ...plan.source, replySHA256: await sha256Hex(replyText) }, reply: replyText } satisfies WorkRunTransferSnapshot,
    { headers: { "cache-control": "no-store" } })
}

export async function turnStatusReceipt(store: ConversationStore, rawID: string, usage?: UsageReader): Promise<Response> {
  let decoded = ""
  let decodeFailed = false
  try {
    decoded = decodeURIComponent(rawID)
  } catch {
    decodeFailed = true
  }
  const decision = backend.turnIdPlan({ kind: "status", decoded, decodeFailed })
  if (!decision.ok) return Response.json({ error: decision.error }, { status: decision.status })
  const snapshot = await store.readTurnOutput(decision.id, true)
  if (!snapshot) return respond(backend.turnReceiptPlan({ kind: "unknown", turnID: null, engaged: null }))
  const { state, turn: stored, hasOutput, workOrder } = snapshot
  const turn = reconcileLostQueueTurn(state, stored)
  const plan = backend.turnStatusProjection({ state, turn, hasOutput })
  const completionOption = plan.completion === null ? {} : { completion: plan.completion }
  return Response.json({
    turn: {
      ...publicTurn(turn, {
        activeReservationID: state.budgetReservation?.reservationID,
        nativeExecution: await usage?.get(turn.id),
        ...completionOption,
      }),
      workOrder,
      progress: turnProgress(state, turn),
      attention: turnAttention(state, turn),
      settlement: plan.ownsSettlement ? settlementStatus(state) : null,
      retry: plan.ownsRetry ? turnRetryStatus(state) : null,
      output: plan.output,
    },
  })
}
