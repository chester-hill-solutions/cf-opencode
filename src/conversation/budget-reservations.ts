import { ConversationStore, type BudgetReservation, type ConversationState, type KeyValueStorage } from "../state"
import { mutateConversation, type ConversationTransactionStorage } from "./mutation"
import { errorMessage } from "./error-message"
import { WorkspaceRevisionBlocked } from "../workspace-revision"
import { recoveryOwner } from "../recovery"
import type { DispatchTurnOptions } from "../turns"
import { bindTurnDeadlineClock, dispatchClockLimits, type DispatchDeadlinePolicy } from "./turn-deadline-clock"
import { quotaRefusal, utcDayWindow, type QuotaRefusal } from "../tenancy-quota-contract"

const POLL_MS = 2000
const BUDGET_HOLD_USD = 0.1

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

function finiteBudgetValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function releaseQuotaHold(options: ConversationBudgetReservationsOptions, reservationID: string): Promise<void> {
  await options.quota?.release(reservationID).catch(() => undefined)
}

async function guardQuota(options: ConversationBudgetReservationsOptions, reservationID: string): Promise<BudgetReservationResult | undefined> {
  if (!options.quota) return undefined
  const quota = await options.quota.reserve(reservationID, BUDGET_HOLD_USD).catch(
    (error): QuotaBudgetReserveResult => ({ kind: "unavailable", message: errorMessage(error) }),
  )
  if (quota.kind === "allowed") return undefined
  await options.store.clearDeniedBudgetProposal(reservationID).catch(() => false)
  return quota.kind === "refused"
    ? { kind: "quota_refused", refusal: quota.refusal }
    : { kind: "quota_unavailable", message: quota.message }
}

function deniedResult(body: Record<string, unknown>): BudgetReservationResult {
  const spentUSD = finiteBudgetValue(body.spentUSD)
  const reservedUSD = finiteBudgetValue(body.reservedUSD)
  const budgetUSD = finiteBudgetValue(body.budgetUSD)
  const now = Date.now()
  return {
    kind: "denied",
    message: `daily budget reached ($${spentUSD.toFixed(2)} spent + $${reservedUSD.toFixed(2)} reserved of $${budgetUSD.toFixed(2)})`,
    spentUSD, reservedUSD, budgetUSD,
    refusal: quotaRefusal({
      limit: "usage_usd", scope: "agent", used: spentUSD + reservedUSD + BUDGET_HOLD_USD, max: budgetUSD,
      retryAt: new Date(utcDayWindow(now).endMs).toISOString(),
    }),
  }
}

async function reserveStatusFailure(
  options: ConversationBudgetReservationsOptions,
  proposedID: string,
  response: Response,
  body: Record<string, unknown>,
): Promise<BudgetReservationResult | undefined> {
  if (response.status === 429) {
    await options.store.clearDeniedBudgetProposal(proposedID).catch(() => false)
    await releaseQuotaHold(options, proposedID)
    return deniedResult(body)
  }
  if (response.status === 409) {
    const retired = body.code === "legacy_usage_requires_migration" || body.code === "reservation_retired"
    if (retired) await options.store.clearDeniedBudgetProposal(proposedID).catch(() => false)
    await releaseQuotaHold(options, proposedID)
    return {
      kind: "conflict",
      message: typeof body.error === "string" ? body.error : "budget reservation ownership conflict",
    }
  }
  if (response.ok) return undefined
  await releaseQuotaHold(options, proposedID)
  return {
    kind: "unavailable",
    message: typeof body.error === "string" ? body.error : `budget authority returned ${response.status}`,
  }
}

function validReservationReference(body: Record<string, unknown>, proposedID: string): string | undefined {
  if (body.ok !== true || body.reservationID !== proposedID) return undefined
  return typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : undefined
}

function validRetirement(retirement: unknown, reservation: BudgetReservation, conversationID: string): boolean {
  if (!isRecord(retirement)) return false
  if (retirement.conversationID !== conversationID || retirement.reservationID !== reservation.reservationID) return false
  if (retirement.reason !== "released") return false
  if (typeof retirement.retiredAt !== "number" || !Number.isFinite(retirement.retiredAt)) return false
  if (retirement.date === undefined) return true
  return typeof retirement.date === "string" && (reservation.date === undefined || retirement.date === reservation.date)
}

function acknowledgedRelease(result: unknown, reservation: BudgetReservation, conversationID: string, abandoning: boolean): boolean {
  if (!isRecord(result) || result.ok !== true || typeof result.released !== "boolean") return false
  if (abandoning && isRecord(result.retirement) && result.retirement.operatorReceiptID !== undefined) return false
  return validRetirement(result.retirement, reservation, conversationID)
}

function ownsReservation(state: ConversationState | undefined, reservation: BudgetReservation, owner?: string): boolean {
  if (!state) return false
  const current = state.budgetReservation
  return !!current && current.reservationID === reservation.reservationID && current.date === reservation.date &&
    (owner === undefined || recoveryOwner(state) === owner)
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
    if (proposed.dispatched) {
      return {
        kind: "already-dispatched",
        message: "this conversation already has a dispatched reservation",
        reservation: proposed,
      }
    }
    const quotaFailure = await guardQuota(this.options, proposed.reservationID)
    if (quotaFailure) return quotaFailure

    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/usage/reserve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationID: this.options.conversationID,
          reservationID: proposed.reservationID,
          costUSD: BUDGET_HOLD_USD,
        }),
      })
    } catch (error) {
      await releaseQuotaHold(this.options, proposed.reservationID)
      return { kind: "unavailable", message: errorMessage(error) }
    }
    let result: unknown
    try {
      result = await response.json()
    } catch {
      await releaseQuotaHold(this.options, proposed.reservationID)
      return { kind: "unavailable", message: "budget authority returned an unreadable response" }
    }
    const body = result && typeof result === "object" ? result as Record<string, unknown> : {}
    const failure = await reserveStatusFailure(this.options, proposed.reservationID, response, body)
    if (failure) return failure
    const date = validReservationReference(body, proposed.reservationID)
    if (!date) {
      await releaseQuotaHold(this.options, proposed.reservationID)
      return { kind: "unavailable", message: "budget authority returned an invalid reservation reference" }
    }
    const saved = await this.options.store.setBudgetReservationDate(proposed.reservationID, date, queueID).catch(() => false)
    if (!saved) {
      await releaseQuotaHold(this.options, proposed.reservationID)
      return { kind: "unavailable", message: "local reservation ownership changed" }
    }
    return { kind: "granted", reservation: { reservationID: proposed.reservationID, date, dispatched: false } }
  }

  /** Persist dispatch ambiguity and observation before any provider request. */
  async markDispatched(
    reservation: BudgetReservation,
    turnBaseline: string | undefined,
    options: DispatchTurnOptions & { verify?: () => Promise<void> } = {},
    deadlinePolicy?: DispatchDeadlinePolicy,
  ): Promise<boolean> {
    if (!reservation.date) return false
    try {
      // Resolve trusted settings separately from the options forwarded by existing callers.
      const { policy, maxActiveMs } = dispatchClockLimits(deadlinePolicy)
      await this.options.beforeDispatch()
      await options.verify?.()
      return await mutateConversation(this.options, async ({ storage, store, jobs }) => {
        const marked = await store.markBudgetReservationDispatched(
          reservation.reservationID,
          reservation.date!,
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
        await jobs.observe(Date.now() + POLL_MS, {
          reservationID: reservation.reservationID,
          reservationDate: reservation.date!,
          sessionID: state.sessionID,
          reason: options.queueID ? "queued-prompt-dispatched" : "prompt-dispatched",
        })
        return true
      })
    } catch (error) {
      if (error instanceof WorkspaceRevisionBlocked) throw error
      return false
    }
  }

  /** Release only a matching acknowledged owner; local ownership remains on ambiguity. */
  async release(reservation: BudgetReservation, abandonOwner?: string): Promise<boolean> {
    if (!reservation.date) return false
    const abandoning = abandonOwner !== undefined
    const current = await (abandoning ? this.options.store.recoveryState() : this.options.store.get()).catch(() => undefined)
    if (!ownsReservation(current, reservation, abandonOwner)) return false
    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/usage/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationID: this.options.conversationID,
          reservationID: reservation.reservationID,
          date: reservation.date,
        }),
      })
    } catch {
      return false
    }
    if (!response.ok) return false
    let result: unknown
    try {
      result = await response.json()
    } catch {
      return false
    }
    if (!acknowledgedRelease(result, reservation, this.options.conversationID, abandoning)) return false
    const cleared = await (abandoning
      ? this.options.store.commitAbandon(abandonOwner)
      : this.options.store.clearBudgetReservation(reservation.reservationID, reservation.date)).catch(() => false)
    if (cleared) await releaseQuotaHold(this.options, reservation.reservationID)
    return cleared
  }
}
