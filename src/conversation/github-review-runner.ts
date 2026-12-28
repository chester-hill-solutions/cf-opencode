import { recheckGitHubReviewSource, runGitHubReviewReport, type GitHubReviewReportOutcome, type GitHubReviewReportSource } from "../github-review-report"
import { GitHubReviewAccounting, gitHubReviewPricing, gitHubReviewUsageCost, type GitHubReviewProviderConfig, type GitHubReviewUsage } from "./github-review-accounting"
import { GitHubReviewJournal, type PendingReview, type ReviewReceipt, type ReviewScope } from "./github-review-journal"
import { reservationUSDForBound, type HoldPricing } from "../spend-catalog"
import { githubReviewRunnerBackend as backend } from "../blood/api-github-review-runner"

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
type ReviewReservation = NonNullable<PendingReview["reservation"]>
function reviewPricing(reservation: ReviewReservation | undefined, config: GitHubReviewProviderConfig) {
  return reservation?.pricing ?? gitHubReviewPricing(config)?.pricing
}

type ReservationPatch = { reservation: ReviewReservation }
type MarkReceipt = { reservation: { id: string; date?: string }; source: GitHubReviewReportSource }
type DispatchPatch = { phase: "dispatching"; reservation: ReviewReservation }
type SettlingPatch = { phase: "settling"; finish: NonNullable<PendingReview["finish"]> }
type QueuedPatch = { phase: "queued"; reservation: undefined }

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
    const plan = backend.githubReviewRunnerWakeAfter({ done, next: next ?? null })
    return plan.rescheduleAt === null ? undefined : { rescheduleAt: plan.rescheduleAt }
  }

  private async process(run: PendingReview): Promise<boolean> {
    const phase = backend.githubReviewRunnerProcessPhase({ run })
    if (phase.action === "settle") return this.settle(run)
    if (phase.action === "uncertain") return this.uncertain(run, phase.reason)
    const reserved = backend.githubReviewRunnerReservedConfig<GitHubReviewProviderConfig>({ run })
    const configuration = reserved.present ? null : this.options.configuration()
    const gate = backend.githubReviewRunnerConfigGate<GitHubReviewProviderConfig>({
      config: reserved.present ? reserved.config : configuration ?? null,
    })
    if (gate.action === "blocked") return this.finish(run, { kind: "blocked", reason: "admission_denied" }, "provider_not_configured")
    const config = gate.config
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
    if (!backend.githubReviewRunnerRuleCurrent({ rule: rule ?? null, run })) return false
    return backend.githubReviewRunnerScopeCurrent({ scope: (await this.options.scope()) ?? null, run })
  }

  private async admit(run: PendingReview, config: GitHubReviewProviderConfig, source: GitHubReviewReportSource, admission: Admission): Promise<boolean> {
    const pricing = reviewPricing(run.reservation, config)
    if (!pricing) {
      admission.reason = "price_unknown"
      return false
    }
    const active = await this.options.lock(async () => {
      if (!await this.isCurrent(run)) return undefined
      const plan = backend.githubReviewRunnerAdmitPlan<{ phase: "reserving"; reservation: ReviewReservation }>({ run, config })
      const reservation = { ...plan.patch.reservation, pricing }
      if (!run.reservation) reservation.costUSD = reservationUSDForBound(pricing.worstCaseUSD)
      return this.options.journal.update(run.runID, { ...plan.patch, reservation })
    })
    if (!active) {
      admission.reason = "rule_or_scope_changed"
      return false
    }
    const gate = backend.githubReviewRunnerAdmissionGate({ active })
    if (gate.action === "changed") {
      admission.reason = gate.reason
      return false
    }
    if (!active.reservation) return false
    const result = await this.reserveReview(gate.runID, active.reservation, pricing)
    const decision = backend.githubReviewRunnerReservePlan<QueuedPatch, ReviewReservation>({
      active: result.kind === "granted" ? { ...active, reservation: result.reservation } : active, result,
    })
    if (decision.action === "error") throw new Error(decision.error)
    if (decision.action === "denied") {
      admission.reason = decision.reason
      await this.options.journal.update(active.runID, decision.patch)
      return false
    }
    return this.markDispatch(active, decision.reservation, source, admission)
  }

  private async markDispatch(run: PendingReview, reservation: ReviewReservation, source: GitHubReviewReportSource, admission: Admission): Promise<boolean> {
    const mark = backend.githubReviewRunnerMarkReceiptPlan<ReservationPatch, MarkReceipt>({ run, reservation, source })
    await this.options.journal.update(run.runID, mark.patch, mark.receipt)
    admission.reason = await admission.recheck(source)
    if (admission.reason) return false
    return this.options.lock(async () => {
      if (!await this.isCurrent(run)) {
        admission.reason = "rule_or_scope_changed"
        return false
      }
      const today = new Date(this.options.now()).toISOString().slice(0, 10)
      const plan = backend.githubReviewRunnerDispatchUpdatePlan<DispatchPatch, Partial<ReviewReceipt>>({
        reservation, receipt: mark.receipt, today,
      })
      await this.options.journal.update(run.runID, plan.patch, plan.receipt)
      return true
    })
  }

  private async finish(run: PendingReview, outcome: GitHubReviewReportOutcome, reason?: string): Promise<boolean> {
    const current = await this.options.journal.head()
    const plan = backend.githubReviewRunnerFinishPlan<SettlingPatch, { status: "settling" }>({ current: current ?? null, run, outcome, reason })
    if (plan.action === "noop") return true
    if (plan.action === "uncertain") return this.uncertain(current ?? run, plan.reason)
    const staged = await this.options.journal.update(run.runID, plan.patch, plan.receipt)
    return this.settle(staged)
  }

  private async uncertain(run: PendingReview, reason: string): Promise<true> {
    await this.options.journal.finish(run.runID, "unconfirmed", reason)
    return true
  }

  private async settle(run: PendingReview): Promise<boolean> {
    const { journal } = this.options
    const plan = backend.githubReviewRunnerSettlePlan<GitHubReviewReportOutcome>({ finish: run.finish ?? null })
    if (plan.action === "error") throw new Error(plan.error)
    if (!await this.settleReservation(run, plan.outcome)) return false
    if (plan.status === "completed") {
      await journal.finish(run.runID, "completed", undefined, plan.report)
    } else {
      await journal.finish(run.runID, plan.status, plan.reason)
    }
    return true
  }

  // A pre-upgrade reservation may carry the old exact cost without pricing and
  // no Settings hold (crash before reserve). Try the original cost first so an
  // existing legacy hold is adopted; an invalid-pricing refusal normalizes to
  // the rounded catalog bound and persists it before retrying once.
  private async reserveReview(
    runID: string,
    reservation: ReviewReservation,
    pricing: HoldPricing,
  ): Promise<
    { kind: "granted"; date: string; reservation: ReviewReservation }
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
    reservation: ReviewReservation,
  ): { kind: "granted"; date: string; reservation: ReviewReservation }
    | { kind: "denied" } | { kind: "retry" } {
    if (result.kind === "granted") return { kind: "granted", date: result.date, reservation }
    if (result.kind === "denied") return { kind: "denied" }
    return { kind: "retry" }
  }

  private async recoverReservation(runID: string, reservation: ReviewReservation) {
    const pricing = reviewPricing(reservation, reservation.config)
    if (!pricing) return { action: "abort" as const }
    const result = await this.reserveReview(runID, reservation, pricing)
    return backend.githubReviewRunnerRecoveryPlan<ReservationPatch>({
      reservation: result.kind === "granted" ? result.reservation : reservation, result,
    })
  }

  private async settleReservation(run: PendingReview, outcome: GitHubReviewReportOutcome): Promise<boolean> {
    const { accounting, journal } = this.options
    const plan = backend.githubReviewRunnerSettlementPlan<ReviewReservation, GitHubReviewUsage>({
      reservation: run.reservation ?? null, outcome,
    })
    if (plan.action === "done") return true
    let date = plan.date
    if (plan.needsRecovery) {
      const decision = await this.recoverReservation(run.runID, plan.reservation)
      if (decision.action === "abort") return false
      if (decision.action === "done") return true
      date = decision.date
      await journal.update(run.runID, decision.patch)
    }
    if (plan.needsRecord) {
      const cost = gitHubReviewUsageCost(plan.reservation.config, plan.usage)
      if (!plan.recordReady || !await accounting.record(run.runID, plan.recordDate, cost)) return false
    }
    return accounting.release(run.runID, date)
  }
}
