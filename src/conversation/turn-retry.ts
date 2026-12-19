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
import {
  beginTurnRetryDelivery,
  completeTurnRetryDelivery,
  markTurnRetryDeliveryUnknown,
  recordTurnRetryPromptFailure,
  type RetryStateStorage,
} from "./turn-retry-state"

type OpenCodeClient = ReturnType<typeof makeClient>

function hasPendingDelivery(retry: ConversationState["turnRetry"]): boolean {
  return retry?.delivery?.state === "dispatching" || retry?.delivery?.state === "unknown"
}

export interface TurnRetryOptions {
  conversationID: string
  store: RetryStateStorage & {
    patch(patch: Partial<ConversationState>): Promise<unknown>
    getTurn(id: string): Promise<{ cancellation?: { requested?: boolean } } | undefined>
  }
  /** Serialize claim + prompt + record with stop, steer and successor controls. */
  withLock<T>(task: () => Promise<T>): Promise<T>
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
    if (!retry) return { baseline: state.turnBaseline }
    // Steering already resumed or is delivering the turn; never send a second
    // automatic continuation, and keep the failed step behind the baseline.
    if (retry.supersededAt !== undefined) return { baseline: retry.afterMessageID }
    if (retry.promptedAt === undefined) {
      if (retry.delivery) {
        if (retry.delivery.state === "dispatching") {
          await this.markUnknown({ token: retry.delivery.token, retry, sessionID: state.sessionID, stage: "recovered" })
        }
        return { baseline: retry.afterMessageID }
      }
      if (Date.now() < retry.nextAttemptAt) return undefined
      const delivery = await this.deliver(state, retry)
      if (delivery === "stopped") return { baseline: state.turnBaseline }
      if (delivery === "skipped") return undefined
      if (!delivery) return undefined
    }
    // After a resume, the failed step belongs to the previous attempt. Only a
    // failure or completion after that fence settles this turn.
    return { baseline: retry.afterMessageID }
  }

  /**
   * Schedule a resume for a retryable failure, or return the failure to settle.
   */
  async retry(
    state: ConversationState,
    failure: TurnFailure,
    messages: MessageInfo[],
  ): Promise<TurnFailure | "scheduled"> {
    if (!state.turnID || !isRetryableTurnFailure(failure)) return failure
    const active = this.active(state)
    // A user stop is intentional, and an ambiguous resume must not be retried
    // automatically as if it were a fresh failure.
    if (hasPendingDelivery(active) || (await this.options.store.getTurn(state.turnID))?.cancellation?.requested) {
      return failure
    }
    return this.scheduleIfAllowed({
      turnID: state.turnID, state, failure, messages, attempts: active?.attempts ?? 0,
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
  ): Promise<"prompted" | "unknown" | "stopped" | "superseded" | "skipped" | false> {
    const sessionID = state.sessionID
    if (!sessionID) return "skipped"
    try {
      // A stop during backoff avoids preparing a runtime at all.
      if ((await this.options.store.getTurn(retry.turnID))?.cancellation?.requested) return "stopped"
      // Prepare the runtime outside the control lock so a stop can still win
      // during startup without inverting the admission/runtime lock order.
      await this.options.runtime.withClient(async () => undefined)
    } catch (error) {
      return this.recordPromptFailure(retry, sessionID, error)
    }
    const token = crypto.randomUUID()
    let claimed = false
    try {
      return await this.options.withLock(async () => {
        const claim = await beginTurnRetryDelivery(this.options.store, {
          turnID: retry.turnID, sessionID, attempts: retry.attempts,
          afterMessageID: retry.afterMessageID, token, at: Date.now(),
        })
        if (!claim.ok) return claim.reason === "changed" ? "skipped" : claim.reason
        claimed = true
        try {
          // The warm runtime use happens under the same lock as stop/steer, so
          // ownership/cancellation cannot change between the claim and prompt.
          await this.options.runtime.withClient(async client => {
            await client.session.prompt({
              sessionID,
              metadata: this.options.runtime.startup?.(sessionID, state.budgetReservation?.reservationID ?? "", "retry"),
              text: `The previous step ended with a transient failure (${retry.reason}). Continue the original task from where it stopped. Do not repeat completed work.`,
              delivery: "queue",
            })
          })
        } catch (error) {
          await this.markUnknown({ token, retry, sessionID, stage: "send_failed", error })
          return "unknown"
        }
        try {
          if (!await completeTurnRetryDelivery(this.options.store, token, Date.now())) {
            logEvent("turn.retry.delivery_unrecorded", {
              conversationID: this.options.conversationID,
              sessionID,
              attempts: retry.attempts,
            })
          }
          return "prompted"
        } catch (error) {
          // The prompt may already be running. Keep the durable dispatching
          // fence/typed unknown state instead of scheduling a duplicate.
          await this.markUnknown({ token, retry, sessionID, stage: "record_failed", error })
          return "unknown"
        }
      })
    } catch (error) {
      if (claimed) {
        await this.markUnknown({ token, retry, sessionID, stage: "ambiguous", error })
        return "unknown"
      }
      return this.recordPromptFailure(retry, sessionID, error)
    }
  }
  /** Persist an ambiguous continuation outcome and report it once, never resending. */
  private async markUnknown(input: {
    token: string
    retry: NonNullable<ConversationState["turnRetry"]>
    sessionID: string | undefined
    stage: "send_failed" | "record_failed" | "recovered" | "ambiguous"
    error?: unknown
  }): Promise<void> {
    const { token, retry, sessionID, stage, error } = input
    let transitioned = false
    try {
      transitioned = await markTurnRetryDeliveryUnknown(this.options.store, token, Date.now()).catch(() => false)
    } catch {
      transitioned = false
    }
    logEvent("turn.retry.delivery_unknown", {
      conversationID: this.options.conversationID,
      sessionID,
      attempts: retry.attempts,
      stage,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message.slice(0, 200) : "unavailable" }),
    })
    if (transitioned) {
      await this.options.delivery.event({
        type: "error",
        message: "The turn continuation outcome is unknown after a transient failure; its reservation is retained for an operator.",
      }).catch(() => {})
    }
  }

  /** Runtime preparation failed before any prompt was claimed; retry slowly. */
  private async recordPromptFailure(
    retry: NonNullable<ConversationState["turnRetry"]>,
    sessionID: string,
    error: unknown,
  ): Promise<false> {
    const promptFailures = await recordTurnRetryPromptFailure(this.options.store, {
      turnID: retry.turnID,
      attempts: retry.attempts,
      afterMessageID: retry.afterMessageID,
      nextAttemptAt: Date.now() + 5 * 60_000,
    }).catch(() => undefined)
    if (promptFailures === undefined) return false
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
