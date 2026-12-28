import type { ConversationState, ConversationStore } from "../state"
import { conversationTurnObservationBackend as backend } from "../blood/api-conversation-turn-observation"
import { logEvent } from "../log"
import type { HarnessSettings } from "../settings"
import type { PersistedTurnTimeout } from "../turn-observation"
import type { ConversationJobPayload } from "./jobs"
import { MISSING_SESSION_UNVERIFIED } from "./missing-session"
import { claimRecheck, finishRecheck } from "./session-recheck"
import { hasTurnDeadlineClock } from "./turn-deadline-clock"

/** One poll of a dispatched turn; `rescheduleAt` means the turn still owes work. */
export type TurnObservationOutcome = { rescheduleAt: number } | undefined

const POLL_MS = 2_000

export interface TurnObservationOptions {
  conversationID: string
  storage: DurableObjectStorage
  store: ConversationStore
  scheduler: {
    isCurrent(payload: ConversationJobPayload): Promise<boolean>
    schedule(kind: "turn:observe", at: number, payload: ConversationJobPayload): Promise<void>
  }
  runtimeUpgrades: { hasPending(): Promise<boolean> }
  recoveryActive(): boolean
  admissions: {
    active: boolean
    resumeDispatched(scheduleRecovery?: boolean): Promise<void>
  }
  turnExecution: {
    isPumping: boolean
    isStreaming: boolean
    pumpOnce(): Promise<boolean>
    recheckContext(sessionID: string): Promise<unknown>
    pauseSettlement(message: string): Promise<void>
    finishTimedOutTurn(state: ConversationState, reply: string, failure: { message: string }): Promise<void>
  }
  resumeDeferredStop(): Promise<void>
  count(name: string): Promise<void>
  settings(): Promise<HarnessSettings | undefined>
  /** Settles a turn whose runtime lost its session; false when it is another error. */
  settleMissingSession(error: unknown, observed: ConversationState, epoch: number | undefined): Promise<boolean>
}

/**
 * Owns one `turn:observe` job: fence the payload, reconcile a stale turn, poll
 * the reply, and decide when to look again.
 *
 * It is separate from the Durable Object because a settled turn must end the
 * loop here: a failure with nothing left to observe never reschedules.
 */
export class ConversationTurnObservation {
  constructor(private readonly options: TurnObservationOptions) {}

  async run(payload: ConversationJobPayload): Promise<TurnObservationOutcome> {
    if (await this.shouldSkip(payload)) return undefined
    const busy = this.busyPlan()
    if (busy.busy) return { rescheduleAt: Date.now() + busy.delayMs }
    if (payload.reason !== "runtime-recheck-expiry") await this.resumeDispatchedPhase()
    const state = await this.options.store.recoveryState()
    if (this.skipState(payload, state)) return undefined
    if (payload.epoch === undefined) return undefined
    // Claim before handling a late timeout, which can itself schedule another observation.
    const check = await claimRecheck(this.options, state, payload.epoch, payload.reason)
    if (check === "skip") return undefined
    if (typeof check === "object") return this.recheck(state, payload.epoch, check.sessionID)
    if (await this.reconcileStale(state)) return undefined
    return this.pollCurrent(state, payload)
  }

  private busyPlan() {
    // Read host getters in the original short-circuit order; Blood applies the busy policy.
    const recoveryActive = this.options.recoveryActive()
    let admissionActive = false
    let isPumping = false
    if (!recoveryActive) {
      admissionActive = this.options.admissions.active
      if (!admissionActive) isPumping = this.options.turnExecution.isPumping
    }
    return backend.conversationTurnObservationBusyPlan({
      recoveryActive, admissionActive, isPumping,
    })
  }

  private async recheck(state: ConversationState, epoch: number, sessionID: string): Promise<TurnObservationOutcome> {
    try {
      await this.options.turnExecution.recheckContext(sessionID)
    } catch (error) {
      if (!await this.options.settleMissingSession(error, state, epoch)) {
        await finishRecheck(this.options, state, epoch, false)
      }
      return undefined
    }
    const current = await finishRecheck(this.options, state, epoch, true)
    return current ? { rescheduleAt: Date.now() + POLL_MS } : undefined
  }

  private async pollCurrent(state: ConversationState, payload: ConversationJobPayload): Promise<TurnObservationOutcome> {
    try {
      return await this.poll()
    } catch (error) {
      if (!await this.options.scheduler.isCurrent(payload)) return undefined
      const handled = await this.options.settleMissingSession(error, state, payload.epoch)
      if (backend.conversationTurnObservationRunError({ settledMissingSession: handled }).action === "throw") throw error
      return undefined
    }
  }

  /** A stale payload or a turn that expects no provider outcome owns no observation. */
  private async shouldSkip(payload: ConversationJobPayload): Promise<boolean> {
    if (await this.payloadIsStale(payload)) return true
    const state = await this.options.store.get()
    return this.skipState(payload, state)
  }

  private skipState(payload: ConversationJobPayload, state: ConversationState): boolean {
    if (payload.reason === "settlement-paused" && state.settlementProgress?.exhausted &&
      state.settlementError === MISSING_SESSION_UNVERIFIED) return true
    return backend.conversationTurnObservationShouldSkip({ payload, state })
  }

  private async payloadIsStale(payload: ConversationJobPayload): Promise<boolean> {
    const current = await this.options.scheduler.isCurrent(payload)
    const pending = current ? await this.options.runtimeUpgrades.hasPending() : false
    return backend.conversationTurnObservationPayloadStale({ current, upgradesPending: pending })
  }

  /** A dispatched turn whose phase drifted must go back to running before polling. */
  private async resumeDispatchedPhase(): Promise<void> {
    const state = await this.options.store.get()
    if (backend.conversationTurnObservationResumeDispatched({ state })) {
      await this.options.admissions.resumeDispatched(false)
    }
  }

  /** Returns true when a stale turn was closed and there is nothing left to poll. */
  private async reconcileStale(state: ConversationState): Promise<boolean> {
    const plan = backend.conversationTurnObservationStalePlan({ state, now: Date.now() })
    if (plan.action === "settlement") return this.closeStaleSettlement(state)
    if (plan.action === "timeout" && !await hasTurnDeadlineClock(this.options.storage, state)) {
      return this.closeStaleTimeout(state)
    }
    return false
  }

  private async closeStaleSettlement(state: ConversationState): Promise<boolean> {
    const plan = backend.conversationTurnObservationSettlementPlan({ state, now: Date.now() })
    logEvent(plan.log.event, plan.log.fields)
    if (plan.patch) {
      await this.options.store.patch(plan.patch)
      return plan.stop
    }
    if (plan.advance) await this.options.store.advance(plan.advance)
    return plan.stop
  }

  private async closeStaleTimeout(state: ConversationState): Promise<boolean> {
    const reported = await this.options.storage.get<PersistedTurnTimeout>("turnTimeout")
    const plan = backend.conversationTurnObservationTimeoutPlan({
      state,
      reported: reported ?? null,
      conversationID: this.options.conversationID,
      now: Date.now(),
    })
    if (plan.report) {
      await this.options.storage.put("turnTimeout", plan.timeout)
      await this.options.count(plan.counter)
      const log = backend.conversationTurnObservationTimeoutLog({
        state,
        conversationID: this.options.conversationID,
        now: Date.now(),
      })
      logEvent(log.event, log.fields)
    }
    if (plan.action === "pause") {
      await this.options.turnExecution.pauseSettlement(plan.pauseMessage)
      return false
    }
    await this.options.turnExecution.finishTimedOutTurn(state, plan.reply, plan.failure)
    return true
  }

  private async poll(): Promise<TurnObservationOutcome> {
    const settled = await this.options.turnExecution.pumpOnce()
    const branch = backend.conversationTurnObservationPumpBranch({ settled })
    if (branch.action === "settled") return this.settledOutcome()
    await this.options.resumeDeferredStop()
    return this.nextPoll()
  }

  /** A settled turn keeps observing only while it still holds a dispatch. */
  private async settledOutcome(): Promise<TurnObservationOutcome> {
    const after = await this.options.store.get()
    const outcome = backend.conversationTurnObservationSettledOutcome({ state: after })
    if (outcome.action === "poll") return this.nextPoll()
    return undefined
  }

  private async nextPoll(): Promise<TurnObservationOutcome> {
    // A pending resume has its own backoff; polling at the ordinary cadence
    // would only re-read the same failed step.
    const state = await this.options.store.get().catch(() => undefined)
    const pending = backend.conversationTurnObservationPendingRetryPlan({ state: state ?? null, now: Date.now() })
    const retry = state?.turnRetry
    if (pending.action === "retry" && retry?.delivery === undefined && retry?.supersededAt === undefined) {
      return { rescheduleAt: pending.rescheduleAt }
    }
    const settings = await this.options.settings().catch(() => undefined)
    const plan = backend.conversationTurnObservationPollPlan({
      settings: settings ? { pollSeconds: settings.pollSeconds } : null,
      streaming: this.options.turnExecution.isStreaming,
      now: Date.now(),
    })
    return { rescheduleAt: plan.rescheduleAt }
  }
}

type StopObservationIntent = {
  turnID?: string
  sessionID: string
  runStartedAt?: number
  reservationID?: string
  status: string
  requestedAt: number
}

type StopObservation = StopObservationIntent & {
  current: boolean
  requested: boolean
  observedStop: null
  settled: boolean | null
}

export async function readStopObservation(
  storage: DurableObjectStorage,
  store: ConversationStore,
): Promise<StopObservation | null> {
  const intent = await storage.get<StopObservationIntent>("interruptIntent")
  if (!intent) return null
  const state = await store.get()
  const observation = backend.conversationTurnObservationStop<StopObservation>({ intent, state })
  const cancellation = state.turns?.find(turn => turn.id === intent.turnID)?.cancellation
  return cancellation?.settled === false ? { ...observation, settled: null } : observation
}
