import { backend } from "../blood/backend"
import { errorMessage } from "./mutation"
import { ConversationStore, type BudgetReservation, type ConversationState } from "../state"
import type { ConversationUsage } from "./usage"
import { classifyRecovery, recoveryQueueSummary, recoverySnapshotID, type RecoveryAuthority, type RecoverySchedulerEvidence } from "../recovery"
import { traceId } from "../telemetry"
import { emitConversationTelemetry } from "./telemetry"

type UnknownRecord = Record<string, unknown>

export interface RecoverySettingsPort {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface RecoveryJobsPort {
  epoch(): Promise<number>
  evidence(): Promise<RecoverySchedulerEvidence>
  resumeSealedIdle(evidence: RecoverySchedulerEvidence, state: ConversationState): Promise<void>
  scheduleRecovery(at: number, payload: {
    reservationID: string
    reservationDate?: string
    sessionID?: string
    reason: string
  }, allowSealed: boolean): Promise<void>
}

export interface RecoveryActionsOptions {
  storage: DurableObjectStorage
  store: ConversationStore
  usage: ConversationUsage
  settings: RecoverySettingsPort
  conversationID: string
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  live(): { admitting: boolean; pumping: boolean; activeJobs: number }
  /** Destroy the container and release its lease; used only by force_stop. */
  forceStop(): Promise<{ stopped: boolean; released: boolean }>
  /** Retire a reservation without measured usage; used only by abandon. */
  abandonReservation(reservation: BudgetReservation): Promise<boolean>
  jobs: RecoveryJobsPort
}

export class RecoveryActionBusyError extends Error {
  constructor() {
    super("conversation has a live local operation")
    this.name = "RecoveryActionBusyError"
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

type RecoveryReply = NonNullable<ReturnType<typeof backend.recoveryActionGate>>

function reply(plan: RecoveryReply, recovery?: UnknownRecord): Response {
  return Response.json(recovery ? { ...plan.body, recovery } : plan.body, { status: plan.status })
}

function actionEvidence(status: UnknownRecord, expectedSnapshotID: string, action: string) {
  const snapshot = status.snapshotID === expectedSnapshotID
  const allowed = snapshot && Array.isArray(status.actions) && Boolean(status.actions.includes(action))
  return { snapshot, allowed }
}

function failure(error: unknown): Response {
  const plan = backend.recoveryActionGate({ stage: "failure" })
  return Response.json({ error: errorMessage(error), ...plan.body }, { status: plan.status })
}

function cancelled(cleared: boolean, retirement: () => unknown): Response {
  const refusal = backend.recoveryActionGate({ stage: "clear", fact: Boolean(cleared) })
  return refusal ? reply(refusal) : Response.json({ ok: true, cancelled: true, retirement: retirement() })
}

function sameReservation(candidate: BudgetReservation | undefined, captured: BudgetReservation): boolean {
  return !!candidate?.dispatched && candidate.reservationID === captured.reservationID && candidate.date === captured.date
}

function retryFence(
  refreshed: UnknownRecord,
  state: ConversationState,
  current: ConversationState,
  expected: { reservation: BudgetReservation; snapshotID: string },
) {
  const reservation = state.budgetReservation
  const evidence = actionEvidence(refreshed, expected.snapshotID, "retry")
  const owner = evidence.allowed && state.sessionID === current.sessionID && sameReservation(reservation, expected.reservation)
  return backend.recoveryActionFence({ stage: "retry", ...evidence, owner })
}

function settingsRejection(response: Response, result: unknown): Response {
  const body = isRecord(result) ? result : { error: `Settings cancellation rejected: ${response.status}` }
  return Response.json(body, { status: response.status })
}

function required<T>(value: T | undefined, refusal: RecoveryReply | null) {
  if (refusal) return { ok: false as const, response: reply(refusal) }
  if (!value) throw new Error("Recovery gate accepted missing evidence")
  return { ok: true as const, value }
}

function retirementFacts(read: () => UnknownRecord, captured: BudgetReservation) {
  return {
    reservation: () => read().reservationID === captured.reservationID,
    cancelReason: () => read().reason,
    releaseReason: () => read().reason,
  }
}

// Read through result on every probe, including the successful response body.
// The first shape check must not cache or eagerly enumerate the receipt.
function receiptGate(result: unknown, conversationID: () => string, captured: BudgetReservation) {
  const record = result as UnknownRecord
  const read = () => record.retirement as UnknownRecord
  const valid = backend.recoveryRetirement({
    receipt: true,
    facts: {
      record: () => isRecord(result),
      ok: () => record.ok === true,
      releasedFlag: () => typeof record.released === "boolean",
      retirementRecord: () => isRecord(record.retirement),
      conversation: () => read().conversationID === conversationID(),
      ...retirementFacts(read, captured),
      numericTime: () => typeof read().retiredAt === "number",
      finiteTime: () => Number.isFinite(read().retiredAt),
      hasDate: () => read().date !== undefined,
      stringDate: () => typeof read().date === "string",
      day: () => `${read().date}`,
      capturedDate: () => captured.date !== undefined,
      comparable: () => typeof read().date === "string",
      sameDate: () => read().date === captured.date,
    },
  })
  return backend.recoveryActionGate({ stage: "receipt", fact: valid })
}

function recordedRetirement(authority: UnknownRecord, conversationID: () => string, captured: BudgetReservation) {
  const retirement = isRecord(authority.retirement) ? authority.retirement : undefined
  const recorded = backend.recoveryRetirement({
    receipt: false,
    facts: {
      conversation: () => retirement?.conversationID === conversationID(),
      ...retirementFacts(() => retirement as UnknownRecord, captured),
    },
  })
  return { recorded, retirement }
}

function cancellationEvidence(current: ConversationState, refreshed: UnknownRecord) {
  const proposal = current.budgetReservation
  const captured = required(proposal, backend.recoveryActionGate({
    stage: "proposal", fact: Boolean(proposal && proposal.dispatched === false),
  }))
  if (!captured.ok) return captured
  const authority = isRecord(refreshed.authority) ? refreshed.authority : undefined
  const checked = required(authority, backend.recoveryActionGate({
    stage: "authority",
    digest: authority && typeof authority.snapshotID === "string" ? `${authority.snapshotID}` : "",
  }))
  if (!checked.ok) return checked
  return { ok: true as const, captured: captured.value, authority: checked.value }
}

/** Drop the pending prompts and delivery records a dead turn can never consume. */
export function orphanFreeState(state: ConversationState): Pick<ConversationState, "pending" | "permissionNotifications"> {
  return backend.recoveryOrphanFreeState<Pick<ConversationState, "pending" | "permissionNotifications">>({
    state: {
      sessionID: state.sessionID,
      pending: state.pending,
      permissionNotifications: state.permissionNotifications,
    },
  })
}

/** Recovery status and operator actions for one conversation. */
export class ConversationRecoveryActions {
  private recoveryAction = false

  constructor(private readonly options: RecoveryActionsOptions) {}

  get active(): boolean {
    return this.recoveryAction
  }

  async status(): Promise<UnknownRecord> {
    const state = await this.options.store.get()
    const localReservation = isRecord(state.budgetReservation) &&
      typeof state.budgetReservation.reservationID === "string"
      ? state.budgetReservation.reservationID
      : undefined
    let ledger: Awaited<ReturnType<ConversationUsage["ledger"]>> | undefined
    let authority: RecoveryAuthority | undefined
    let authorityError: string | undefined
    try {
      ledger = await this.options.usage.ledger(localReservation)
      authority = {
        conversationID: ledger.conversationID,
        snapshotID: ledger.snapshotID,
        holds: ledger.holds,
        legacyRows: ledger.legacyRows,
        blockers: ledger.blockers,
        ...(ledger.retirement ? { retirement: ledger.retirement } : {}),
      }
    } catch (error) {
      authorityError = errorMessage(error)
    }
    const currentLive = this.options.live()
    const live = { admitting: currentLive.admitting, pumping: currentLive.pumping }
    const evidence = await this.options.jobs.evidence()
    const scheduler = evidence.sealed && state.budgetReservation === undefined ? evidence : undefined
    const classification = classifyRecovery({
      conversationID: this.options.conversationID, state, authority, live, ...(scheduler ? { scheduler } : {}),
    })
    const snapshotID = await recoverySnapshotID({
      conversationID: this.options.conversationID, state, authority, live, ...(scheduler ? { scheduler } : {}),
    })
    return {
      conversationID: this.options.conversationID,
      snapshotID,
      kind: classification.kind,
      ...(scheduler ? { scheduler } : {}),
      blockers: classification.blockers,
      actions: classification.actions,
      local: {
        sessionID: state.sessionID ?? null,
        phase: state.phase ?? "idle",
        reservation: state.budgetReservation ?? null,
        queue: recoveryQueueSummary(state),
        usageCursor: state.usageCursor ?? null,
        usageTerminal: state.usageTerminal ?? null,
        usageExecution: state.usageExecution ?? null,
        cachedEvidence: "last_observed_not_fresh_provider_proof",
        usageError: state.usageError ?? null,
        settlementError: state.settlementError ?? null,
        lastTurnError: state.lastTurnError ?? null,
        operatorReconciliation: state.operatorReconciliation ?? null,
        historicalUsageUnreconciled: state.operatorReconciliation?.kind === "acknowledged_unknown",
      },
      live,
      authority: ledger ? {
        conversationID: ledger.conversationID,
        snapshotID: ledger.snapshotID,
        holds: ledger.holds,
        legacyRows: ledger.legacyRows,
        blockers: ledger.blockers,
        retirement: ledger.retirement ?? null,
      } : null,
      ...(authorityError ? { authorityError } : {}),
    }
  }

  async inspect(): Promise<Response> {
    try {
      return Response.json(await this.status())
    } catch (error) {
      return failure(error)
    }
  }

  async act(action: "retry" | "cancel_before_dispatch" | "force_stop" | "abandon", expectedSnapshotID: string): Promise<Response> {
    const startedAt = Date.now()
    this.emitActionTelemetry("recovery.started", action, "started")
    try {
      const response = await this.options.withAdmissionLock(() => {
        if (action === "force_stop") return this.forceStopOwned(expectedSnapshotID)
        if (action === "abandon") return this.abandonOwned(expectedSnapshotID)
        return this.actOwned(action, expectedSnapshotID)
      })
      const durationMs = Date.now() - startedAt
      const telemetry = backend.recoveryResponseTelemetry(response)
      if (telemetry.event === "recovery.blocked") this.emitActionTelemetry("recovery.blocked", action, telemetry.result, durationMs)
      else if (telemetry.event === "recovery.scheduled") this.emitActionTelemetry("recovery.scheduled", action, telemetry.result, durationMs)
      else this.emitActionTelemetry("recovery.settled", action, telemetry.result, durationMs)
      return response
    } catch (error) {
      this.emitActionTelemetry("recovery.settled", action, "failed", Date.now() - startedAt)
      throw error
    }
  }

  /** Stop a wedged runtime and release its lease; accounting is left untouched. */
  private async forceStopOwned(expectedSnapshotID: string, action: "force_stop" | "abandon" = "force_stop"): Promise<Response> {
    const live = this.options.live()
    const busy = backend.recoveryActionGate({ stage: "busy", fact: Boolean(live.pumping || this.recoveryAction) })
    if (busy) return reply(busy)
    const status = await this.status()
    const refusal = backend.recoveryActionFence({ stage: "force", ...actionEvidence(status, expectedSnapshotID, action) })
    if (refusal) return reply(refusal, status)
    this.recoveryAction = true
    try {
      const stopped = await this.options.forceStop()
      return reply(backend.recoveryActionGate({ stage: "stop", fact: Boolean(stopped.stopped && stopped.released) }))
    } finally {
      this.recoveryAction = false
    }
  }

  /**
   * Give up on a wedged turn: stop the runtime and release the lease (the same
   * path as force_stop), retire the reservation, then return to idle so an
   * operator can discard the session or continue.
   */
  private async abandonOwned(expectedSnapshotID: string): Promise<Response> {
    const stopped = await this.forceStopOwned(expectedSnapshotID, "abandon")
    if (!backend.recoveryStopSucceeded(stopped.status)) return stopped
    const current = await this.options.store.get()
    if (current.budgetReservation) {
      const released = await this.options.abandonReservation(current.budgetReservation)
      const refusal = backend.recoveryActionGate({ stage: "release", fact: Boolean(released) })
      if (refusal) return reply(refusal)
    }
    if (current.turnID) {
      await this.options.store.transitionTurn(current.turnID, {
        state: "failed",
        finishedAt: Date.now(),
        cancellation: { requested: true, observedStop: true, settled: true },
      }).catch(() => undefined)
    }
    await this.options.store.patch({
      phase: "idle",
      runStartedAt: undefined,
      settlementError: undefined,
      closedTurn: undefined,
      turnRetry: undefined,
      turnID: undefined,
      ...orphanFreeState(current),
    })
    return reply(backend.recoveryActionGate({ stage: "abandoned" }))
  }

  private emitActionTelemetry(
    event: "recovery.started" | "recovery.scheduled" | "recovery.settled" | "recovery.blocked",
    action: "retry" | "cancel_before_dispatch" | "force_stop" | "abandon",
    result: "started" | "scheduled" | "succeeded" | "failed" | "blocked",
    durationMs?: number,
  ): void {
    emitConversationTelemetry({
      event,
      conversationID: this.options.conversationID,
      result,
      reasonCode: action,
      ...(durationMs === undefined ? {} : { durationMs }),
    }, undefined, traceId)
  }

  private actOwned(action: "retry" | "cancel_before_dispatch", expectedSnapshotID: string): Promise<Response> {
    const perform = async (): Promise<Response> => {
      const live = this.options.live()
      const busy = backend.recoveryActionGate({
        stage: "busy", fact: Boolean(live.admitting || live.pumping || this.recoveryAction || live.activeJobs > 0),
      })
      if (busy) return reply(busy)
      const status = await this.status()
      const entry = backend.recoveryActionFence({ stage: "entry", ...actionEvidence(status, expectedSnapshotID, action) })
      if (entry) return reply(entry, status)
      const current = await this.options.store.get()
      if (action === "retry" && status.kind === "sealed_idle") return this.resumeSealed(current, expectedSnapshotID)
      const local = current.budgetReservation
      const reservation = required(local, backend.recoveryActionGate({ stage: "reservation", fact: Boolean(local) }))
      if (!reservation.ok) return reservation.response
      if (action === "retry") return this.retryOwned(current, reservation.value, expectedSnapshotID)
      return this.cancelOwned(current, expectedSnapshotID)
    }
    return action === "cancel_before_dispatch" ? this.options.usage.serialize(perform) : perform()
  }

  private resumeSealed(current: ConversationState, expectedSnapshotID: string): Promise<Response> {
    return this.options.usage.serialize(async () => {
      try {
        this.recoveryAction = true
        const refreshed = await this.status()
        const snapshot = refreshed.snapshotID === expectedSnapshotID
        const refusal = backend.recoveryActionFence({ stage: "sealed", snapshot, allowed: snapshot && refreshed.kind === "sealed_idle" })
        if (refusal) return reply(refusal, refreshed)
        const evidence = refreshed.scheduler as RecoverySchedulerEvidence
        await this.options.jobs.resumeSealedIdle(evidence, current)
        return reply(backend.recoveryActionGate({ stage: "scheduled" }))
      } catch {
        return reply(backend.recoveryActionGate({ stage: "sealed_failure" }))
      } finally {
        this.recoveryAction = false
      }
    })
  }

  private async retryOwned(current: ConversationState, reservation: BudgetReservation, expectedSnapshotID: string): Promise<Response> {
    const dispatch = backend.recoveryActionGate({ stage: "dispatch", fact: reservation.dispatched === true })
    if (dispatch) return reply(dispatch)
    try {
      this.recoveryAction = true
      const refreshed = await this.status()
      // Re-read ownership only after the refreshed status has been observed.
      const retry = retryFence(refreshed, await this.options.store.get(), current, { reservation, snapshotID: expectedSnapshotID })
      if (retry) return reply(retry, refreshed)
      const epoch = await this.options.jobs.epoch()
      await this.options.storage.transaction(async (txn) => {
        const epochError = backend.recoveryTransactionRefusal("epoch", await txn.get<number>("conversationJobEpoch") === epoch)
        if (epochError) throw new Error(epochError)
        const liveState = await txn.get<ConversationState>("state")
        const liveReservation = liveState?.budgetReservation
        const ownerError = backend.recoveryTransactionRefusal("owner",
          sameReservation(liveReservation, reservation) && liveState?.sessionID === current.sessionID)
        if (ownerError) throw new Error(ownerError)
        await this.reopenClosedTurn(txn, liveState)
        await this.options.jobs.scheduleRecovery(Date.now(), {
          reservationID: reservation.reservationID,
          reservationDate: reservation.date,
          sessionID: current.sessionID,
          reason: "operator-recovery-retry",
        }, true)
      })
      return reply(backend.recoveryActionGate({ stage: "scheduled" }))
    } catch (error) {
      return failure(error)
    } finally {
      this.recoveryAction = false
    }
  }

  private async cancelOwned(current: ConversationState, expectedSnapshotID: string): Promise<Response> {
    const occupied = backend.recoveryActionGate({
      stage: "busy", fact: Boolean(this.options.live().admitting || this.options.live().pumping || this.recoveryAction),
    })
    if (occupied) return reply(occupied)
    this.recoveryAction = true
    try {
      const refreshed = await this.status()
      const cancel = backend.recoveryActionFence({ stage: "cancel", ...actionEvidence(refreshed, expectedSnapshotID, "cancel_before_dispatch") })
      if (cancel) return reply(cancel, refreshed)
      const checked = cancellationEvidence(current, refreshed)
      if (!checked.ok) return checked.response
      const { captured, authority } = checked
      const { recorded, retirement } = recordedRetirement(authority, () => this.options.conversationID, captured)
      if (recorded) {
        const cleared = await this.options.store.clearUndispatchedBudgetProposal(captured)
        return cancelled(cleared, () => retirement)
      }
      const response = await this.options.settings.fetch("https://settings/usage/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationID: this.options.conversationID,
          reservationID: captured.reservationID,
          expectedSnapshotID: authority.snapshotID,
        }),
      })
      const result: unknown = await response.json().catch(() => undefined)
      if (!response.ok) return settingsRejection(response, result)
      const receipt = receiptGate(result, () => this.options.conversationID, captured)
      if (receipt) return reply(receipt)
      const cleared = await this.options.store.clearUndispatchedBudgetProposal(captured)
      return cancelled(cleared, () => (result as UnknownRecord).retirement)
    } catch (error) {
      return failure(error)
    } finally {
      this.recoveryAction = false
    }
  }

  /** Lift the seals an operator retry must lift before it re-observes the turn. */
  private async reopenClosedTurn(txn: DurableObjectTransaction, state: ConversationState | undefined): Promise<void> {
    await txn.delete("lifecycleJobsSealed")
    if (!state) return
    if (!state.lifecycleJobsSealed && !state.closedTurn) return
    await txn.put("state", { ...state, lifecycleJobsSealed: false, closedTurn: undefined, settlementProgress: undefined })
  }

  async runAction<T>(operation: () => Promise<T>): Promise<T> {
    if (this.recoveryAction) throw new RecoveryActionBusyError()
    this.recoveryAction = true
    try {
      return await operation()
    } finally {
      this.recoveryAction = false
    }
  }
}
