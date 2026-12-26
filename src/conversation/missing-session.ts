import { backend } from "../blood/backend"
import type { ConversationEvent } from "../events"
import { logEvent } from "../log"
import type { ConversationState, ConversationStore } from "../state"
import { jobFailureReason } from "./scheduler"

/**
 * Bounded outcome of a turn whose session the runtime no longer has. The
 * provider may have billed the dispatch, so the spend is not measured here; an
 * operator retires a retained reservation explicitly.
 */
const MISSING_SESSION_MESSAGES = backend.recoveryMissingSessionConstants<{ failed: string; retained: string }>({})
export const MISSING_SESSION_FAILED = MISSING_SESSION_MESSAGES.failed as "the runtime no longer knows this session, so the turn cannot be observed"
export const MISSING_SESSION_RETAINED = MISSING_SESSION_MESSAGES.retained as "runtime no longer knows this session; reservation retained for operator reconciliation"

export interface MissingSessionPorts {
  conversationID: string
  store: ConversationStore
  /** Stop the container; false when the stop was not confirmed. */
  stopRuntime(): Promise<boolean>
  /** Release the lease after a confirmed stop. */
  releaseLease(): Promise<boolean>
  count(name: string): Promise<void>
  event(event: ConversationEvent): Promise<void>
}

type MissingSessionOp = { key: string; value: unknown; clear: boolean }
type MissingSessionPlan = {
  reservationRetained: boolean
  transition: { turnID: string; patch: { state: "failed"; finishedAt: number } } | null
  ops: MissingSessionOp[]
}
type MissingSessionReport = { counter: string; message: string }

function applyMissingSessionOps(ops: MissingSessionOp[]): Partial<ConversationState> {
  const patch: Record<string, unknown> = {}
  for (const op of ops) patch[op.key] = op.clear ? undefined : op.value
  return patch as Partial<ConversationState>
}

/** The runtime answered that the session this turn observes no longer exists. */
export function isSessionMissing(error: unknown): boolean {
  return jobFailureReason(error) === "session_missing"
}

/**
 * Settle a turn whose session the runtime no longer has.
 *
 * Returns false for any other error, so the caller keeps its own handling. The
 * turn is recorded as closed, which is what ends the loop: without it every
 * retry re-prepared a container, failed the same way and renewed the lease.
 */
export async function settleMissingSession(ports: MissingSessionPorts, error: unknown): Promise<boolean> {
  if (!isSessionMissing(error)) return false
  const state = await ports.store.get()
  const plan = backend.recoveryMissingSessionPlan<MissingSessionPlan>({ state, now: Date.now() })
  if (plan.transition) {
    await ports.store.transitionTurn(plan.transition.turnID, plan.transition.patch).catch(() => undefined)
  }
  await ports.store.patch(applyMissingSessionOps(plan.ops))
  const stopped = await ports.stopRuntime().catch(() => false)
  const released = stopped && await ports.releaseLease().catch(() => false)
  const report = backend.recoveryMissingSessionReport<MissingSessionReport>({ stopped, released })
  await ports.count(report.counter).catch(() => undefined)
  logEvent("session.missing", {
    conversationID: ports.conversationID,
    sessionID: state.sessionID,
    reservationRetained: plan.reservationRetained,
    stopped,
    released,
  })
  await ports.event({ type: "error", message: report.message }).catch(() => undefined)
  return true
}
