import type { BudgetReservationReleaseRequestJson } from "../blood/api-budget-reservations"
import { budgetReservationsBackend as backend } from "../blood/api-budget-reservations"
import { ConversationStore, type BudgetReservation, type KeyValueStorage } from "../state"
import { mutateConversation, type ConversationTransactionStorage } from "./mutation"
import { errorMessage } from "./error-message"
import { WorkspaceRevisionBlocked } from "../workspace-revision"
import { recoveryOwner } from "../recovery"
import type { DispatchTurnOptions } from "../turns"
import { bindTurnDeadlineClock, dispatchClockLimits, type DispatchDeadlinePolicy } from "./turn-deadline-clock"
import { quotaRefusal, utcDayWindow, type QuotaRefusal } from "../tenancy-quota-contract"

export type BudgetReservationResult =
  | { kind: "granted"; reservation: BudgetReservation }
  | { kind: "denied"; message: string; spentUSD: number; reservedUSD: number; budgetUSD: number; refusal: QuotaRefusal }
  | { kind: "quota_refused"; refusal: QuotaRefusal }
  | { kind: "quota_unavailable"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "already-dispatched"; message: string; reservation: BudgetReservation }
  | { kind: "unavailable"; message: string }

export type QuotaBudgetReserveResult =
  | { kind: "allowed" }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unavailable"; message: string }

export interface BudgetQuotaPort {
  reserve(reservationID: string, amountUSD: number): Promise<QuotaBudgetReserveResult>
  release(reservationID: string): Promise<void>
}

export function slackBudgetAcquireResult(
  result: BudgetReservationResult,
): Exclude<BudgetReservationResult, { kind: "quota_refused" | "quota_unavailable" }> {
  if (result.kind === "quota_refused") {
    return { kind: "denied", message: result.refusal.error, spentUSD: 0, reservedUSD: 0, budgetUSD: 0, refusal: result.refusal }
  }
  if (result.kind === "quota_unavailable") return { kind: "unavailable", message: result.message }
  return result
}

export interface BudgetSettingsPort {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface BudgetReservationJobsPort {
  cancelQueuedAdmission(): Promise<void>
  observe(at: number, payload: {
    reservationID: string
    reservationDate: string
    sessionID?: string
    reason: string
  }): Promise<void>
}

export interface ConversationBudgetReservationsOptions {
  conversationID: string
  storage: ConversationTransactionStorage
  store: ConversationStore
  settings(): BudgetSettingsPort
  jobs(storage: KeyValueStorage): BudgetReservationJobsPort
  beforeDispatch(): Promise<void>
  quota?: BudgetQuotaPort
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function releaseQuotaHold(options: ConversationBudgetReservationsOptions, reservationID: string): Promise<void> {
  await options.quota?.release(reservationID).catch(() => undefined)
}

async function guardQuota(options: ConversationBudgetReservationsOptions, reservationID: string, amountUSD: number): Promise<BudgetReservationResult | undefined> {
  if (!options.quota) return undefined
  const quota = await options.quota.reserve(reservationID, amountUSD).catch(
    (error): QuotaBudgetReserveResult => ({ kind: "unavailable", message: errorMessage(error) }),
  )
  if (quota.kind === "allowed") return undefined
  await options.store.clearDeniedBudgetProposal(reservationID).catch(() => false)
  return quota.kind === "refused"
    ? { kind: "quota_refused", refusal: quota.refusal }
    : { kind: "quota_unavailable", message: quota.message }
}

/** Durable Settings reservation and pre-prompt dispatch fences for one conversation. */
export class ConversationBudgetReservations {
  constructor(private readonly options: ConversationBudgetReservationsOptions) {}

  private async proposal(queueID?: string): Promise<BudgetReservation> {
    const store = this.options.store
    const hold = await store.ensureBudgetReservation(crypto.randomUUID(), queueID)
    if (!hold.cancelled) return hold
    if (hold.dispatched || !await this.release(hold)) throw new Error("cancelled reservation release pending")
    const next = await store.ensureBudgetReservation(crypto.randomUUID(), queueID)
    if (next.cancelled) throw new Error("reservation ownership changed")
    return next
  }

  /** Persist a proposed owner before contacting Settings, so ambiguous calls can be retried safely. */
  async acquire(queueID?: string): Promise<BudgetReservationResult> {
    let proposed: BudgetReservation
    try {
      proposed = await this.proposal(queueID)
    } catch (error) {
      return { kind: "unavailable", message: errorMessage(error) }
    }
    const plan = backend.budgetReservationAcquirePlan({
      conversationID: this.options.conversationID,
      proposed,
    })
    if (plan.action === "already-dispatched") {
      return { kind: "already-dispatched", message: plan.message, reservation: plan.reservation }
    }

    const quotaFailure = await guardQuota(this.options, proposed.reservationID, plan.request.costUSD)
    if (quotaFailure) return quotaFailure
    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/usage/reserve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(plan.request),
      })
    } catch (error) {
      await releaseQuotaHold(this.options, proposed.reservationID)
      return { kind: "unavailable", message: errorMessage(error) }
    }

    let body: unknown = null
    let unreadable = false
    try {
      body = await response.json()
    } catch {
      unreadable = true
    }
    const decision = backend.budgetReservationAcquireResponse({
      proposed,
      status: response.status,
      ok: response.ok,
      unreadable,
      body,
    })
    if (decision.action !== "save") {
      return this.reserveFailure(decision, proposed.reservationID, plan.request.costUSD)
    }
    const saved = await this.options.store.setBudgetReservationDate(decision.reservationID, decision.date, queueID).catch(() => false)
    if (!saved) await releaseQuotaHold(this.options, proposed.reservationID)
    return backend.budgetReservationAcquireSaved<BudgetReservationResult>({
      reservationID: decision.reservationID,
      date: decision.date,
      saved,
    })
  }

  private async reserveFailure(
    decision: Exclude<ReturnType<typeof backend.budgetReservationAcquireResponse>, { action: "save" }>,
    reservationID: string,
    amountUSD: number,
  ): Promise<BudgetReservationResult> {
    if ("clearDenied" in decision && decision.clearDenied) {
      await this.options.store.clearDeniedBudgetProposal(reservationID).catch(() => false)
    }
    await releaseQuotaHold(this.options, reservationID)
    if (decision.action !== "denied") return decision.result
    const { spentUSD, reservedUSD, budgetUSD } = decision.result
    return {
      ...decision.result,
      refusal: quotaRefusal({
        limit: "usage_usd", scope: "agent", used: spentUSD + reservedUSD + amountUSD, max: budgetUSD,
        retryAt: new Date(utcDayWindow(Date.now()).endMs).toISOString(),
      }),
    }
  }

  /** Persist dispatch ambiguity and observation before any provider request. */
  async markDispatched(
    reservation: BudgetReservation,
    turnBaseline: string | undefined,
    options: DispatchTurnOptions & { verify?: () => Promise<void> } = {},
    deadlinePolicy?: DispatchDeadlinePolicy,
  ): Promise<boolean> {
    const plan = backend.budgetReservationMarkDispatchedPlan({ reservation })
    if (!plan.proceed) return false
    try {
      const { policy, maxActiveMs } = dispatchClockLimits(deadlinePolicy)
      await this.options.beforeDispatch()
      await options.verify?.()
      return await mutateConversation(this.options, async ({ storage, store, jobs }) => {
        const marked = await store.markBudgetReservationDispatched(
          reservation.reservationID,
          plan.date,
          turnBaseline,
          options,
        )
        if (!marked) return false
        const state = await store.get()
        await bindTurnDeadlineClock(storage, state, policy, maxActiveMs)
        // The port omits the wake token: this caller cancels the queued admission
        // inside the same serialized state+wake transaction that just marked the
        // matching hold dispatched, so no other writer can replace that wake.
        await jobs.cancelQueuedAdmission()
        const observed = backend.budgetReservationMarkDispatchedObserve({
          reservation,
          queueID: options.queueID,
          sessionID: state.sessionID,
          now: Date.now(),
        })
        const payload: {
          reservationID: string
          reservationDate: string
          sessionID?: string
          reason: string
        } = {
          reservationID: observed.payload.reservationID,
          reservationDate: observed.payload.reservationDate,
          sessionID: observed.hasSessionID && observed.payload.sessionID !== null ? observed.payload.sessionID : undefined,
          reason: observed.payload.reason,
        }
        await jobs.observe(observed.at, payload)
        return true
      })
    } catch (error) {
      if (error instanceof WorkspaceRevisionBlocked) throw error
      return false
    }
  }

  /** Release only a matching acknowledged owner; local ownership remains on ambiguity. */
  async release(reservation: BudgetReservation, abandonOwner?: string): Promise<boolean> {
    const datePlan = backend.budgetReservationReleasePlan({
      conversationID: this.options.conversationID,
      reservation,
    })
    if (datePlan.action === "skip") return false
    const abandoning = abandonOwner !== undefined
    const current = await this.releaseOwner(abandonOwner)
    if (!current) return false
    const plan = backend.budgetReservationReleasePlan({
      conversationID: this.options.conversationID,
      reservation,
      current,
    })
    if (plan.action !== "release") return false
    if (!await this.confirmRelease(plan.request, reservation, abandoning)) return false
    const cleared = await (abandoning
      ? this.options.store.commitAbandon(abandonOwner)
      : this.options.store.clearBudgetReservation(plan.request.reservationID, plan.request.date)).catch(() => false)
    if (cleared) await releaseQuotaHold(this.options, reservation.reservationID)
    return cleared
  }

  private async releaseOwner(owner?: string) {
    const state = await (owner !== undefined ? this.options.store.recoveryState() : this.options.store.get()).catch(() => undefined)
    if (!state || (owner !== undefined && recoveryOwner(state) !== owner)) return undefined
    return state.budgetReservation
  }

  private async confirmRelease(request: BudgetReservationReleaseRequestJson, reservation: BudgetReservation, abandoning: boolean) {
    try {
      const response = await this.options.settings().fetch("https://settings/usage/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      })
      if (!response.ok) return false
      const body: unknown = await response.json()
      if (abandoning && isRecord(body) && isRecord(body.retirement) && body.retirement.operatorReceiptID !== undefined) return false
      const decision = backend.budgetReservationReleaseResponse({
        conversationID: this.options.conversationID, reservation, ok: response.ok, unreadable: false, body,
      })
      return decision.action === "clear"
    } catch {
      return false
    }
  }
}
