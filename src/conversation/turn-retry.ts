import type { makeClient } from "../opencode"
import type { ConversationEvent } from "../events"
import type { ConversationState } from "../state"
import type { MessageInfo, TurnFailure } from "../messages"
import { logEvent } from "../log"
import type { ConversationJobKind, ConversationJobPayload } from "./job-descriptors"
import {
  isRetryableTurnFailure,
  turnRetryDelay,
  turnRetryReason,
  TURN_RETRY_LIMIT,
} from "./failure-policy"

type OpenCodeClient = ReturnType<typeof makeClient>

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

/**
 * Same-turn resume for a retryable runtime or provider failure. The failed step
 * is fenced off so only the resumed step can settle the turn; the usage hold
 * stays with the turn throughout.
 */
export class ConversationTurnRetry {
  constructor(private readonly options: TurnRetryOptions) {}

  active(state: ConversationState): NonNullable<ConversationState["turnRetry"]> | undefined {
    const retry = state.turnRetry
    return retry && retry.turnID === state.turnID ? retry : undefined
  }

  /** Wait out a pending resume's backoff and deliver it when due. */
  async resume(state: ConversationState): Promise<{ baseline: string | undefined } | undefined> {
    const retry = this.active(state)
    if (retry && retry.promptedAt === undefined) {
      if (Date.now() < retry.nextAttemptAt) return undefined
      const delivery = await this.deliver(state, retry)
      if (delivery === "stopped") return { baseline: state.turnBaseline }
      if (!delivery) return undefined
    }
    // After a resume, the failed step belongs to the previous attempt. Only a
    // failure or completion after that fence settles this turn.
    return { baseline: retry?.afterMessageID ?? state.turnBaseline }
  }

  /**
   * Schedule a resume for a retryable failure, or return the failure to settle.
   */
  async retry(
    state: ConversationState,
    failure: TurnFailure,
    messages: MessageInfo[],
  ): Promise<TurnFailure | "scheduled"> {
    if (!isRetryableTurnFailure(failure)) return failure
    // A user-requested stop is an intentional outcome, whatever text the
    // runtime attached; resuming it would ignore the operator.
    if (!state.turnID) return failure
    const turn = await this.options.store.getTurn(state.turnID)
    if (turn?.cancellation?.requested) return failure
    return this.scheduleIfAllowed({
      turnID: state.turnID, state, failure, messages, attempts: this.active(state)?.attempts ?? 0,
    })
  }

  private async scheduleIfAllowed(input: {
    turnID: string
    state: ConversationState
    failure: TurnFailure
    messages: MessageInfo[]
    attempts: number
  }): Promise<TurnFailure | "scheduled"> {
    const { turnID, state, failure, messages, attempts } = input
    if (attempts >= TURN_RETRY_LIMIT) {
      return { ...failure, message: `${turnRetryReason(failure)} (automatic retries exhausted)` }
    }
    const after = failure.id ?? messages.at(-1)?.id
    if (!after) return failure
    await this.schedule({ turnID, state, failure, after, attempts })
    return "scheduled"
  }

  /** Resume the same turn after a retryable failure, once its backoff elapses. */
  private async deliver(
    state: ConversationState,
    retry: NonNullable<ConversationState["turnRetry"]>,
  ): Promise<boolean | "stopped"> {
    const sessionID = state.sessionID
    if (!sessionID) return true
    try {
      const stopped = await this.options.runtime.withClient(async client => {
        // A stop can arrive during backoff or runtime startup. Observe the
        // original failure for settlement without sending a new step.
        if ((await this.options.store.getTurn(retry.turnID))?.cancellation?.requested) return true
        await client.session.prompt({
          sessionID,
          metadata: this.options.runtime.startup?.(sessionID, state.budgetReservation?.reservationID ?? "", "retry"),
          text: `The previous step ended with a transient failure (${retry.reason}). Continue the original task from where it stopped. Do not repeat completed work.`,
          delivery: "queue",
        })
        return false
      })
      if (stopped) return "stopped"
      await this.options.store.patch({ turnRetry: { ...retry, promptedAt: Date.now() } })
      return true
    } catch (error) {
      const promptFailures = (retry.promptFailures ?? 0) + 1
      // Do not settle without a terminal usage context. Keep the turn held and
      // retry the resume slowly; the stall ceiling remains the outer bound.
      await this.options.store.patch({
        turnRetry: { ...retry, promptFailures, nextAttemptAt: Date.now() + 5 * 60_000 },
      })
      if (promptFailures === TURN_RETRY_LIMIT) {
        await this.options.delivery.event({
          type: "error",
          message: "The turn could not be resumed after a transient failure; its reservation is retained for an operator.",
        }).catch(() => {})
      }
      logEvent("turn.retry.delivery_failed", {
        conversationID: this.options.conversationID,
        sessionID,
        attempts: promptFailures,
        error: error instanceof Error ? error.message.slice(0, 200) : "unavailable",
      })
      return false
    }
  }

  private async schedule(input: {
    turnID: string
    state: ConversationState
    failure: TurnFailure
    after: string
    attempts: number
  }): Promise<void> {
    const { turnID, state, failure, after, attempts } = input
    const nextAttemptAt = Date.now() + turnRetryDelay(attempts + 1)
    await this.options.store.patch({
      turnRetry: {
        turnID,
        attempts: attempts + 1,
        afterMessageID: after,
        nextAttemptAt,
        reason: turnRetryReason(failure),
      },
    })
    await this.options.delivery.count("turn.retry").catch(() => {})
    await this.options.delivery.event({
      type: "error",
      message: `Transient failure; retrying automatically (${attempts + 1}/${TURN_RETRY_LIMIT}).`,
    }).catch(() => {})
    logEvent("turn.retry", {
      conversationID: this.options.conversationID,
      sessionID: state.sessionID,
      attempt: attempts + 1,
      nextAttemptAt,
    })
    await this.options.jobs.schedule("turn:observe", nextAttemptAt, {
      reservationID: state.budgetReservation?.reservationID,
      reservationDate: state.budgetReservation?.date,
      sessionID: state.sessionID,
      reason: "turn-retry",
    })
  }
}
