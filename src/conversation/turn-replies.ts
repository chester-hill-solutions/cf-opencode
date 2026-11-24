import type { ConversationState, ConversationStore, QueuedMessage } from "../state"
import { publicTurn, reconcileLostQueueTurn, turnByID, type TurnRecord } from "../turns"
import { settlementStatus, turnAttention, turnProgress, turnRetryStatus } from "../work-progress"
import { WORK_REPLY_CURSOR_HEADER } from "../events"
import type { ConversationDeliveryControls } from "./delivery-controls"
import type { QueueAdmissionOutcome } from "./admissions"
import { turnList } from "./turn-list"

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
  return Response.json({ ok: false, error: "idempotency_conflict", turnID }, { status: 409 })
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

/** A repeated key answers with the turn it already started. */
export async function turnReplayReceipt(store: ConversationStore, turn: TurnRecord): Promise<Response> {
  const state = await store.get()
  const current = turnByID(state, turn.id)
  if (turn.state === "accepted" && (!current || current.state === "accepted")) {
    return Response.json({ ok: false, error: "admission_in_progress" }, { status: 409 })
  }
  const queue = state.queue ?? []
  const observed = reconcileLostQueueTurn(state, current ?? turn)
  const entry = queuedEntry(queue, (candidate) => candidate.id === observed.queueID)
  return Response.json({
    ok: true,
    replayed: true,
    duplicate: true,
    sessionID: observed.sessionID ?? state.sessionID,
    ...queuedEntryReceipt(entry),
    turn: publicTurn(observed, { activeReservationID: state.budgetReservation?.reservationID }),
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
): Promise<Response> {
  if (result.kind === "conflict") return turnConflictReceipt(result.turnID)
  if (result.kind === "expired") return turnExpiredReceipt()
  return turnReplayReceipt(store, result.turn)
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
): Response {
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
      ...publicTurn(result.turn ?? fallback),
      ...(result.duplicate ? {} : { queuePosition: result.position }),
    },
  }, { status: 202 })
}

/** Cancel exactly one waiting entry or request interruption of a running turn. */
export async function cancelTurn(
  delivery: ConversationDeliveryControls,
  turnID: string,
): Promise<Response> {
  const result = await delivery.cancel(turnID)
  if (!result.ok && result.status === 404) return Response.json({ error: result.error }, { status: 404 })
  if (!result.ok) return Response.json({ ok: false, error: result.error ?? "cannot_target" }, { status: result.status })
  const { queuedCleared } = result
  return Response.json({
    ok: true,
    cancellation: { requested: true, queuedCleared, observedStop: false, settled: queuedCleared },
  }, { status: 202 })
}

/** `GET /turns/:id/reply`: the assistant text this conversation still retains. */
export async function turnReplyReceipt(store: ConversationStore, turnID: string): Promise<Response> {
  const turn = await store.getTurn(turnID)
  if (!turn) return Response.json({ error: "unknown_turn" }, { status: 404 })
  const events = await store.eventsAfter(0)
  const cursor = events.at(-1)?.seq ?? 0
  const latest = events.reverse().find(({ event }) =>
    event.turnID === turnID && event.type === "assistant")?.event
  const reply = latest?.type === "assistant" ? latest.text : ""
  const available = reply.length > 0
  return Response.json({
    available,
    reply,
    replay: available ? "retained" : turn.startedAt ? "expired" : "none",
  }, { headers: { [WORK_REPLY_CURSOR_HEADER]: String(cursor), "cache-control": "no-store" } })
}

function replyTarget(pathname: string): string | undefined {
  if (!pathname.startsWith("/turns/") || !pathname.endsWith("/reply")) return undefined
  return decodeURIComponent(pathname.slice("/turns/".length, -"/reply".length))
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
  const cancelID = cancelTarget(request, pathname)
  if (cancelID !== undefined) {
    return cancelID ? control.cancel(cancelID) : Response.json({ error: "invalid turn id" }, { status: 400 })
  }
  if (request.method === "POST" && pathname.startsWith("/questions/")) {
    const requestID = decodeURIComponent(pathname.slice("/questions/".length))
    if (!requestID) return Response.json({ error: "invalid question id" }, { status: 400 })
    return control.answer(requestID, await request.json().catch(() => undefined))
  }
  if (request.method !== "GET") return undefined
  return passiveGetRoute(pathname, store, control)
}

async function passiveGetRoute(pathname: string, store: ConversationStore, control: TurnControl) {
  if (pathname === "/turns") return Response.json(turnList(await store.get()))
  const replyID = replyTarget(pathname)
  if (replyID !== undefined) return turnReplyReceipt(store, replyID)
  if (pathname.startsWith("/turns/")) return turnStatusReceipt(store, pathname.slice("/turns/".length))
  if (pathname === "/questions") return control.questions()
  return undefined
}

/** Whether this conversation still holds a replayable frame for the turn. */
async function turnOutput(store: ConversationStore, turn: TurnRecord) {
  const retained = (await store.eventsAfter(0)).some((entry) => entry.event.turnID === turn.id)
  if (retained) return { available: true, replay: "retained" as const }
  return { available: false, replay: turn.startedAt ? "expired" as const : "none" as const }
}

export async function turnStatusReceipt(store: ConversationStore, rawID: string): Promise<Response> {
  let id: string
  try {
    id = decodeURIComponent(rawID)
  } catch {
    return Response.json({ error: "invalid turn id" }, { status: 400 })
  }
  if (!id) return Response.json({ error: "invalid turn id" }, { status: 400 })
  const state = await store.get()
  const stored = turnByID(state, id)
  if (!stored) return Response.json({ error: "unknown_turn" }, { status: 404 })
  const turn = reconcileLostQueueTurn(state, stored)
  return Response.json({
    turn: {
      ...publicTurn(turn, {
        activeReservationID: state.budgetReservation?.reservationID,
        ...completionOption(state, turn),
      }),
      progress: turnProgress(state, turn),
      attention: turnAttention(state, turn),
      settlement: ownsSettlement(state, turn) ? settlementStatus(state) : null,
      retry: state.turnRetry?.turnID === turn.id ? turnRetryStatus(state) : null,
      output: await turnOutput(store, turn),
    },
  })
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
