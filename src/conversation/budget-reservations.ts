import { ConversationStore, type BudgetReservation, type KeyValueStorage } from "../state"
import { errorMessage, mutateConversation, type ConversationTransactionStorage } from "./mutation"
import { WorkspaceRevisionBlocked } from "../workspace-revision"
import type { DispatchTurnOptions } from "../turns"
import { backend } from "../blood/backend"

export type BudgetReservationResult =
  | { kind: "granted"; reservation: BudgetReservation }
  | { kind: "denied"; message: string; spentUSD: number; reservedUSD: number; budgetUSD: number }
  | { kind: "conflict"; message: string }
  | { kind: "already-dispatched"; message: string; reservation: BudgetReservation }
  | { kind: "unavailable"; message: string }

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
}

/** Durable Settings reservation and pre-prompt dispatch fences for one conversation. */
export class ConversationBudgetReservations {
  constructor(private readonly options: ConversationBudgetReservationsOptions) {}

  /** Persist a proposed owner before contacting Settings, so ambiguous calls can be retried safely. */
  async acquire(): Promise<BudgetReservationResult> {
    let proposed: BudgetReservation
    try {
      proposed = await this.options.store.ensureBudgetReservation(crypto.randomUUID())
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

    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/usage/reserve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(plan.request),
      })
    } catch (error) {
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
    if (decision.action === "denied") {
      await this.options.store.clearDeniedBudgetProposal(proposed.reservationID).catch(() => false)
      return decision.result
    }
    if (decision.action === "conflict") {
      if (decision.clearDenied) {
        await this.options.store.clearDeniedBudgetProposal(proposed.reservationID).catch(() => false)
      }
      return decision.result
    }
    if (decision.action === "unavailable") return decision.result
    const saved = await this.options.store.setBudgetReservationDate(decision.reservationID, decision.date).catch(() => false)
    return backend.budgetReservationAcquireSaved<BudgetReservationResult>({
      reservationID: decision.reservationID,
      date: decision.date,
      saved,
    })
  }

  /** Persist dispatch ambiguity and observation before any provider request. */
  async markDispatched(
    reservation: BudgetReservation,
    turnBaseline: string | undefined,
    options: DispatchTurnOptions & { verify?: () => Promise<void> } = {},
  ): Promise<boolean> {
    const plan = backend.budgetReservationMarkDispatchedPlan({ reservation })
    if (!plan.proceed) return false
    try {
      await this.options.beforeDispatch()
      await options.verify?.()
      return await mutateConversation(this.options, async ({ store, jobs }) => {
        const marked = await store.markBudgetReservationDispatched(
          reservation.reservationID,
          plan.date,
          turnBaseline,
          options,
        )
        if (!marked) return false
        const state = await store.get()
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
  async release(reservation: BudgetReservation): Promise<boolean> {
    const datePlan = backend.budgetReservationReleasePlan({
      conversationID: this.options.conversationID,
      reservation,
    })
    if (datePlan.action === "skip") return false
    const current = await this.options.store.get().then((state) => state.budgetReservation).catch(() => undefined)
    const plan = backend.budgetReservationReleasePlan({
      conversationID: this.options.conversationID,
      reservation,
      current: current ?? null,
    })
    if (plan.action !== "release") return false
    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/usage/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(plan.request),
      })
    } catch {
      return false
    }

    let body: unknown = null
    let unreadable = false
    if (response.ok) {
      try {
        body = await response.json()
      } catch {
        unreadable = true
      }
    }
    const decision = backend.budgetReservationReleaseResponse({
      conversationID: this.options.conversationID,
      reservation,
      ok: response.ok,
      unreadable,
      body: unreadable ? null : body,
    })
    if (decision.action !== "clear") return false
    return this.options.store.clearBudgetReservation(plan.request.reservationID, plan.request.date).catch(() => false)
  }
}