import type { ConversationState, KeyValueStorage } from "../state"
import { keyFingerprint } from "../turn-receipts"
import { isTerminalTurn, turnByID } from "../turns"
import { interruptTarget, sameTurn, type ControlTarget } from "./control-receipts"

export const INTERRUPT_INTENT_KEY = "interruptIntent"

/** Workerd keeps timeout signals alive through eviction. Release the timer as
 * soon as the runtime call settles, including any remaining parallel read. */
export async function withQuestionDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException("Question deadline exceeded", "TimeoutError")), 10_000)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function stopped(storage: Pick<KeyValueStorage, "get">, state: ConversationState) {
  const turn = state.turnID && turnByID(state, state.turnID)
  if (turn && (turn.cancellation?.requested || isTerminalTurn(turn.state))) return true
  const intent = await storage.get<ControlTarget>(INTERRUPT_INTENT_KEY)
  if (!intent || intent.sessionID !== state.sessionID) return false
  if (intent.turnID) return !state.turnID || intent.turnID === state.turnID
  // A legacy intent has no turn ID. Match the same persisted run and
  // reservation as stop admission, not every later run in this session.
  return sameTurn(intent, interruptTarget({ ...state, sessionID: intent.sessionID }))
}

function approvalKey(sessionID: string, requestID: string) {
  return "permissionFence:" + keyFingerprint(JSON.stringify([sessionID, requestID]))
}

/** In the stop transaction. A runtime can list the same request on a later turn. */
export async function fencePendingApprovals(storage: Pick<KeyValueStorage, "get" | "put">, state: ConversationState) {
  await Promise.all(Object.entries(state.pending).map(async ([requestID, sessionID]) => {
    if (sessionID !== state.sessionID) return
    const key = approvalKey(sessionID, requestID)
    if (await storage.get(key) === undefined) await storage.put(key, "stopped")
  }))
}

/** Fence before publishing a snapshot, even if no answer arrives until
 * after pruning, eviction and reuse of the session by another turn. */
export async function observePermissions(
  storage: KeyValueStorage, state: ConversationState, sessionID: string, requestIDs: string[],
) {
  const pending = Object.fromEntries(requestIDs.map(id => [id, sessionID]))
  if (requestIDs.length && state.sessionID === sessionID && await stopped(storage, state)) {
    await fencePendingApprovals(storage, { ...state, pending })
  }
  return pending
}

type Target = { sessionID: string; requestID: string }

export async function approvalRefusal(
  storage: KeyValueStorage, state: ConversationState, { sessionID, requestID }: Target,
): Promise<"unknown" | "blocked" | undefined> {
  const key = approvalKey(sessionID, requestID)
  const prior = await storage.get(key)
  if (prior === "dispatching") return "unknown"
  if (prior !== undefined || state.sessionID !== sessionID || state.pending[requestID] !== sessionID) return "blocked"
  if (await stopped(storage, state)) {
    // Defensive backstop for pending state written by older controllers.
    await storage.put(key, "stopped")
    return "blocked"
  }
  return undefined
}

/** Rejections are non-effectful. A stop fence must not prevent clearing an
 * upstream pending request, but a lost acknowledgement still stays fenced. */
export async function rejectionRefusal(
  storage: KeyValueStorage, state: ConversationState, { sessionID, requestID }: Target,
): Promise<"unknown" | "blocked" | undefined> {
  const prior = await storage.get(approvalKey(sessionID, requestID))
  if (prior === "dispatching") return "unknown"
  if (prior !== undefined && prior !== "stopped") return "blocked"
  if (state.sessionID !== sessionID || state.pending[requestID] !== sessionID) return "blocked"
  return undefined
}

/** Caller holds the same admission lock as stop. A lost reply is not proof
 * of non-dispatch, even if the runtime still presents the permission. */
async function claimDispatch(
  storage: KeyValueStorage, target: Target,
  refusal: () => Promise<"unknown" | "blocked" | undefined>,
): Promise<{ key: string } | "blocked" | "unknown"> {
  const refused = await refusal()
  if (refused) return refused
  const key = approvalKey(target.sessionID, target.requestID)
  await storage.put(key, "dispatching")
  return { key }
}

export function claimApproval(storage: KeyValueStorage, state: ConversationState, target: Target) {
  return claimDispatch(storage, target, () => approvalRefusal(storage, state, target))
}

async function dispatchFenced(storage: KeyValueStorage, pending: ReturnType<typeof claimDispatch>,
  send: () => Promise<unknown>): Promise<"sent" | "blocked" | "unknown"> {
  const claim = await pending
  if (typeof claim === "string") return claim
  try {
    await send()
  } catch {
    return "unknown"
  }
  await storage.delete(claim.key)
  return "sent"
}

export function dispatchApproval(
  storage: KeyValueStorage, state: ConversationState, target: Target,
  send: () => Promise<unknown>,
): Promise<"sent" | "blocked" | "unknown"> {
  return dispatchFenced(storage, claimApproval(storage, state, target), send)
}

/** Durable reject dispatch that may clear a stopped (non-effectful) request.
 * Once/always approvals keep the stricter stopped refusal in dispatchApproval. */
export function dispatchRejection(
  storage: KeyValueStorage, state: ConversationState, target: Target,
  send: () => Promise<unknown>,
): Promise<"sent" | "blocked" | "unknown"> {
  return dispatchFenced(storage, claimDispatch(storage, target, () => rejectionRefusal(storage, state, target)), send)
}
