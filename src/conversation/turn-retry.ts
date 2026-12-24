import type { makeClient } from "../opencode"
import type { ConversationEvent } from "../events"
import type { ConversationState } from "../state"
import type { MessageInfo, TurnFailure } from "../messages"
import { logEvent } from "../log"
import type { ConversationJobKind, ConversationJobPayload } from "./jobs"
import { backend } from "../blood/backend"

type OpenCodeClient = ReturnType<typeof makeClient>
type TurnRetryRecord = NonNullable<ConversationState["turnRetry"]>

export interface TurnRetryOptions {
  conversationID: string
  store: {
    patch(patch: Partial<ConversationState>): Promise<unknown>
    getTurn(id: string): Promise<{ cancellation?: { requested?: boolean } } | undefined>
  }
  runtime: { startup?: import("./startup-context").StartupMetadata; withClient<T>(fn: (client: OpenCodeClient) => Promise<T>): Promise<T> }
  delivery: {
    count(name: string): Promise<void>
    event(event: ConversationEvent): Promise<void>
  }
  jobs: { schedule(kind: ConversationJobKind, at: number, payload?: ConversationJobPayload): Promise<void> }
}

function retryState(state: ConversationState) {
  const reservation = state.budgetReservation
  return {
    turnID: state.turnID ?? null,
    turnBaseline: state.turnBaseline ?? null,
    sessionID: state.sessionID ?? null,
    turnRetry: state.turnRetry ?? null,
    budgetReservation: reservation ? {
      reservationID: reservation.reservationID ?? null,
      date: reservation.date ?? null,
    } : null,
  }
}

function retryMessageWindow(messages: MessageInfo[]): { id: string | null }[] {
  const last = messages.at(-1)
  return last ? [{ id: last.id ?? null }] : []
}

function logFields(fields: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) result[key] = value ?? undefined
  return result
}

/**
 * Same-turn resume for a retryable runtime or provider failure. The failed step
 * is fenced off so only the resumed step can settle the turn; the usage hold
 * stays with the turn throughout.
 */
export class ConversationTurnRetry {
  constructor(private readonly options: TurnRetryOptions) {}

  active(state: ConversationState): NonNullable<ConversationState["turnRetry"]> | undefined {
    return backend.turnRetryActive({ state: retryState(state) }) ?? undefined
  }

  /** Wait out a pending resume's backoff and deliver it when due. */
  async resume(state: ConversationState): Promise<{ baseline: string | undefined } | undefined> {
    const plan = backend.turnRetryResumePlan({ state: retryState(state), now: Date.now() })
    if (plan.action === "wait") return undefined
    if (plan.action === "deliver") {
      if (!plan.retry || !await this.deliver(state, plan.retry)) return undefined
    }
    // After a resume, the failed step belongs to the previous attempt. Only a
    // failure or completion after that fence settles this turn.
    return { baseline: plan.baseline ?? undefined }
  }

  /**
   * Schedule a resume for a retryable failure, or return the failure to settle.
   */
  async retry(
    state: ConversationState,
    failure: TurnFailure,
    messages: MessageInfo[],
  ): Promise<TurnFailure | "scheduled"> {
    const gate = backend.turnRetryGate({ state: retryState(state), failure })
    if (!gate.proceed || !gate.turnID) return failure
    const turn = await this.options.store.getTurn(gate.turnID)
    // A user-requested stop is an intentional outcome, whatever text the
    // runtime attached; resuming it would ignore the operator.
    const plan = backend.turnRetrySchedulePlan({
      conversationID: this.options.conversationID,
      state: retryState(state),
      failure,
      messages: retryMessageWindow(messages),
      cancellationRequested: Boolean(turn?.cancellation?.requested),
      now: Date.now(),
    })
    if (plan.action === "fail") return plan.failure as TurnFailure
    await this.options.store.patch(plan.patch)
    await this.options.delivery.count(plan.counter).catch(() => {})
    await this.options.delivery.event(plan.event as ConversationEvent).catch(() => {})
    logEvent(plan.log.event, logFields(plan.log.fields))
    const payload = plan.job.payload
    await this.options.jobs.schedule(plan.job.kind, plan.job.at, {
      reservationID: payload.reservationID ?? undefined,
      reservationDate: payload.reservationDate ?? undefined,
      sessionID: payload.sessionID ?? undefined,
      reason: payload.reason,
    })
    return "scheduled"
  }

  /** Resume the same turn after a retryable failure, once its backoff elapses. */
  private async deliver(
    state: ConversationState,
    retry: TurnRetryRecord,
  ): Promise<boolean> {
    const plan = backend.turnRetryDeliveryPlan({ state: retryState(state), retry })
    if (plan.action === "skip") return true
    const sessionID = plan.sessionID
    try {
      await this.options.runtime.withClient((client) => client.session.prompt({
        sessionID,
        metadata: this.options.runtime.startup?.(sessionID, plan.reservationID, "retry"),
        text: plan.text,
        delivery: plan.delivery,
      }))
      const success = backend.turnRetryDeliverySuccessPlan({ retry, now: Date.now() })
      await this.options.store.patch(success.patch)
      return true
    } catch (error) {
      // Do not settle without a terminal usage context. Keep the turn held and
      // retry the resume slowly; the stall ceiling remains the outer bound.
      const failed = backend.turnRetryDeliveryFailurePlan({
        conversationID: this.options.conversationID,
        state: retryState(state),
        retry,
        now: Date.now(),
      })
      await this.options.store.patch(failed.patch)
      if (failed.event) {
        await this.options.delivery.event(failed.event as ConversationEvent).catch(() => {})
      }
      logEvent(failed.log.event, {
        ...logFields(failed.log.fields),
        error: error instanceof Error ? error.message.slice(0, 200) : "unavailable",
      })
      return false
    }
  }
}