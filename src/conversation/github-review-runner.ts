import { recheckGitHubReviewSource, runGitHubReviewReport, type GitHubReviewReportOutcome, type GitHubReviewReportSource } from "../github-review-report"
import { GitHubReviewAccounting, gitHubReviewPricing, gitHubReviewReserveCost, gitHubReviewUsageCost, type GitHubReviewProviderConfig } from "./github-review-accounting"
import { GitHubReviewJournal, sameReviewScope, type PendingReview, type ReviewScope } from "./github-review-journal"
import { reservationUSDForBound, type HoldPricing } from "../spend-catalog"

const RETRY_MS = 30_000
const SKIP_REASONS = new Set(["superseded", "base_changed", "draft", "closed", "missing-labels", "rule_or_scope_changed"])

export interface GitHubReviewRunnerOptions {
  conversationID: string
  journal: GitHubReviewJournal
  accounting: GitHubReviewAccounting
  lock<T>(task: () => Promise<T>): Promise<T>
  scope(): Promise<ReviewScope | undefined>
  token(repository: string): Promise<string | undefined>
  configuration(): GitHubReviewProviderConfig | undefined
  providerCredential(): Promise<string | undefined>
  fetchProvider(request: Request): Promise<Response>
  now(): number
}

type Admission = { reason?: string; recheck(source: GitHubReviewReportSource): Promise<string | undefined> }

/** A remote call can only follow a durable dispatch marker. A recovered marker cannot send again. */
export class GitHubReviewRunner {
  constructor(private readonly options: GitHubReviewRunnerOptions) {}

  async wake(): Promise<{ rescheduleAt: number } | undefined> {
    const run = await this.options.journal.head()
    if (!run) return undefined
    return this.wakeAfter(await this.process(run))
  }

  private async wakeAfter(done: boolean): Promise<{ rescheduleAt: number } | undefined> {
    const next = await this.options.journal.nextWake()
    return next === undefined ? undefined : { rescheduleAt: done ? next : next + RETRY_MS }
  }

  private async process(run: PendingReview): Promise<boolean> {
    if (run.phase === "settling") return this.settle(run)
    if (run.phase === "dispatching") return this.uncertain(run, "dispatch_recovered")
    const config = run.reservation?.config ?? this.options.configuration()
    if (!config) return this.finish(run, { kind: "blocked", reason: "admission_denied" }, "provider_not_configured")
    if (!await this.isCurrent(run)) return this.finish(run, { kind: "blocked", reason: "admission_denied" }, "rule_or_scope_changed")

    const intent = { conversationID: this.options.conversationID, task: run.rule.task, rule: run.rule, event: run.event }
    const github = { token: await this.options.token(run.rule.scope.repository) }
    const admission: Admission = { recheck: (source) => recheckGitHubReviewSource(intent, source, github) }
    const outcome = await runGitHubReviewReport(intent, {
      github,
      provider: { model: config.model, credential: () => this.options.providerCredential(), fetch: (request) => this.options.fetchProvider(request) },
      beforeInference: (source) => this.admit(run, config, source, admission),
    })
    if (outcome.kind === "blocked" && outcome.reason === "admission_unconfirmed") return false
    return this.finish(run, outcome, admission.reason)
  }

  private async isCurrent(run: PendingReview): Promise<boolean> {
    const rule = (await this.options.journal.get()).rule
    return Boolean(rule?.enabled && rule.ruleID === run.rule.ruleID && rule.revision === run.rule.revision &&
      sameReviewScope(await this.options.scope(), run.rule.scope))
  }

  private async admit(run: PendingReview, config: GitHubReviewProviderConfig, source: GitHubReviewReportSource, admission: Admission): Promise<boolean> {
    const pricing = run.reservation?.pricing ?? gitHubReviewPricing(config)?.pricing
    if (!pricing) {
      admission.reason = "price_unknown"
      return false
    }
    const active = await this.options.lock(async () => {
      if (!await this.isCurrent(run)) return undefined
      const reservation = run.reservation
        ? { ...run.reservation, pricing: run.reservation.pricing ?? pricing }
        : { config, costUSD: gitHubReviewReserveCost(config), pricing }
      return this.options.journal.update(run.runID, { phase: "reserving", reservation })
    })
    if (!active?.reservation) {
      admission.reason = "rule_or_scope_changed"
      return false
    }
    const reserved = await this.reserveReview(active.runID, active.reservation, active.reservation.pricing ?? pricing)
    if (reserved.kind === "retry") throw new Error("GitHub review reservation acknowledgement unavailable")
    if (reserved.kind === "denied") {
      admission.reason = "budget_denied"
      await this.options.journal.update(active.runID, { phase: "queued", reservation: undefined })
      return false
    }
    return this.markDispatch(active, { ...reserved.reservation, date: reserved.date }, source, admission)
  }

  private async markDispatch(run: PendingReview, reservation: NonNullable<PendingReview["reservation"]>, source: GitHubReviewReportSource, admission: Admission): Promise<boolean> {
    const receipt = { reservation: { id: run.runID, date: reservation.date }, source }
    await this.options.journal.update(run.runID, { reservation }, receipt)
    admission.reason = await admission.recheck(source)
    if (admission.reason) return false
    return this.options.lock(async () => {
      if (!await this.isCurrent(run)) {
        admission.reason = "rule_or_scope_changed"
        return false
      }
      await this.options.journal.update(run.runID, {
        phase: "dispatching", reservation: { ...reservation, dispatchedDate: new Date(this.options.now()).toISOString().slice(0, 10) },
      }, { ...receipt, status: "running" })
      return true
    })
  }

  private async finish(run: PendingReview, outcome: GitHubReviewReportOutcome, reason?: string): Promise<boolean> {
    const current = await this.options.journal.head()
    if (current?.runID !== run.runID) return true
    if (outcome.kind === "unreported" && !outcome.usage && outcome.reason !== "provider_not_contacted") {
      return this.uncertain(current, outcome.reason)
    }
    const staged = await this.options.journal.update(run.runID, { phase: "settling", finish: { outcome, reason } }, { status: "settling" })
    return this.settle(staged)
  }

  private async uncertain(run: PendingReview, reason: string): Promise<true> {
    await this.options.journal.finish(run.runID, "unconfirmed", reason)
    return true
  }

  private async settle(run: PendingReview): Promise<boolean> {
    const { journal } = this.options
    const finish = run.finish
    if (!finish) throw new Error("GitHub review settlement has no stored result")
    if (!await this.settleReservation(run, finish.outcome)) return false
    const { outcome } = finish
    if (outcome.kind === "reported") {
      await journal.finish(run.runID, "completed", undefined, outcome.report)
    } else {
      const reason = finish.reason ?? outcome.reason
      const skipped = SKIP_REASONS.has(reason) || reason.startsWith("wrong-")
      await journal.finish(run.runID, skipped ? "skipped" : "blocked", reason)
    }
    return true
  }

  // A pre-upgrade reservation may carry the old exact cost without pricing and
  // no Settings hold (crash before reserve). Try the original cost first so an
  // existing legacy hold is adopted; an invalid-pricing refusal normalizes to
  // the rounded catalog bound and persists it before retrying once.
  private async reserveReview(
    runID: string,
    reservation: NonNullable<PendingReview["reservation"]>,
    pricing: HoldPricing,
  ): Promise<
    { kind: "granted"; date: string; reservation: NonNullable<PendingReview["reservation"]> }
    | { kind: "denied" } | { kind: "retry" }
  > {
    const prepared = { ...reservation, pricing }
    const first = await this.options.accounting.reserve(runID, prepared.costUSD, pricing)
    if (first.kind !== "invalid_pricing") {
      return this.reserveOutcome(first, prepared)
    }
    const required = Math.max(prepared.costUSD, reservationUSDForBound(pricing.worstCaseUSD))
    if (!Number.isFinite(required) || required === prepared.costUSD) return { kind: "retry" }
    const normalized = { ...prepared, costUSD: required }
    await this.options.journal.update(runID, { reservation: normalized })
    return this.reserveOutcome(await this.options.accounting.reserve(runID, normalized.costUSD, pricing), normalized)
  }

  private reserveOutcome(
    result: { kind: "granted"; date: string } | { kind: "denied" } | { kind: "invalid_pricing" } | { kind: "retry" },
    reservation: NonNullable<PendingReview["reservation"]>,
  ): { kind: "granted"; date: string; reservation: NonNullable<PendingReview["reservation"]> }
    | { kind: "denied" } | { kind: "retry" } {
    if (result.kind === "granted") return { kind: "granted", date: result.date, reservation }
    if (result.kind === "denied") return { kind: "denied" }
    return { kind: "retry" }
  }

  private async reservationDate(run: PendingReview, reservation: NonNullable<PendingReview["reservation"]>): Promise<
    { kind: "ready"; date: string } | { kind: "retry" } | { kind: "denied" }
  > {
    if (reservation.date) return { kind: "ready", date: reservation.date }
    const pricing = reservation.pricing ?? gitHubReviewPricing(reservation.config)?.pricing
    if (!pricing) return { kind: "retry" }
    const recovered = await this.reserveReview(run.runID, reservation, pricing)
    if (recovered.kind === "retry") return { kind: "retry" }
    if (recovered.kind === "denied") return { kind: "denied" }
    await this.options.journal.update(run.runID, { reservation: { ...recovered.reservation, date: recovered.date } })
    return { kind: "ready", date: recovered.date }
  }

  private async settledDate(run: PendingReview, outcome: GitHubReviewReportOutcome, reservation: NonNullable<PendingReview["reservation"]>): Promise<boolean> {
    if (outcome.kind === "blocked" || !outcome.usage) return true
    const cost = gitHubReviewUsageCost(reservation.config, outcome.usage)
    if (!reservation.dispatchedDate) return false
    return this.options.accounting.record(run.runID, reservation.dispatchedDate, cost)
  }

  private async settleReservation(run: PendingReview, outcome: GitHubReviewReportOutcome): Promise<boolean> {
    const reservation = run.reservation
    if (!reservation) return true
    const state = await this.reservationDate(run, reservation)
    if (state.kind === "retry") return false
    if (state.kind === "denied") return true
    if (!await this.settledDate(run, outcome, reservation)) return false
    return this.options.accounting.release(run.runID, state.date)
  }
}
