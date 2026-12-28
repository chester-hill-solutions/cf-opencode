import { wasm } from "./runtime.js"
import { callDecodedJson, encodeBloodUndefined } from "./stored-json.js"

export interface GitHubReviewRunnerConstantsJson {
  retryMs: number
  skipReasons: string[]
}

export interface GitHubReviewRunnerWakeAfterJson {
  rescheduleAt: number | null
}

export type GitHubReviewRunnerProcessPhaseJson =
  | { action: "settle" }
  | { action: "uncertain"; reason: string }
  | { action: "continue" }

export type GitHubReviewRunnerReservedConfigJson<TConfig = unknown> =
  | { present: false; config: null }
  | { present: true; config: TConfig }

export type GitHubReviewRunnerConfigGateJson<TConfig = unknown> =
  | { action: "blocked" }
  | { action: "configured"; config: TConfig }

export interface GitHubReviewRunnerAdmitPlanJson<TPatch = unknown> {
  patch: TPatch
}

export type GitHubReviewRunnerAdmissionGateJson =
  | { action: "changed"; reason: "rule_or_scope_changed" }
  | { action: "reserve"; runID: string; costUSD: number }

export type GitHubReviewRunnerReservePlanJson<TPatch = unknown, TReservation = unknown> =
  | { action: "error"; error: string }
  | { action: "denied"; reason: "budget_denied"; patch: TPatch }
  | { action: "granted"; reservation: TReservation }

export interface GitHubReviewRunnerMarkReceiptPlanJson<TPatch = unknown, TReceipt = unknown> {
  patch: TPatch
  receipt: TReceipt
}

export interface GitHubReviewRunnerDispatchUpdatePlanJson<TPatch = unknown, TReceipt = unknown> {
  patch: TPatch
  receipt: TReceipt
}

export type GitHubReviewRunnerFinishPlanJson<TPatch = unknown, TReceipt = unknown> =
  | { action: "noop" }
  | { action: "uncertain"; reason: string }
  | { action: "settling"; patch: TPatch; receipt: TReceipt }

export type GitHubReviewRunnerSettlePlanJson<TOutcome = unknown> =
  | { action: "error"; error: string }
  | {
    action: "settle"
    outcome: TOutcome
    status: "completed" | "skipped" | "blocked"
    reason?: string
    report?: string
  }

export type GitHubReviewRunnerSettlementPlanJson<TReservation = unknown, TUsage = unknown> =
  | { action: "done" }
  | {
    action: "continue"
    needsRecovery: boolean
    needsRecord: boolean
    recordReady: boolean
    date: string
    recordDate: string
    reservation: TReservation
    usage: TUsage
  }

export type GitHubReviewRunnerRecoveryPlanJson<TPatch = unknown> =
  | { action: "abort" }
  | { action: "done" }
  | { action: "continue"; date: string; patch: TPatch }

export const githubReviewRunnerBackend = {
  githubReviewRunnerConstants(): GitHubReviewRunnerConstantsJson {
    return callDecodedJson<GitHubReviewRunnerConstantsJson>({}, (p, l, o, ol) =>
      wasm.github_review_runner_constants(p, l, o, ol))
  },
  githubReviewRunnerWakeAfter(input: { done: boolean; next: number | null }): GitHubReviewRunnerWakeAfterJson {
    return callDecodedJson<GitHubReviewRunnerWakeAfterJson>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_wake_after(p, l, o, ol))
  },
  githubReviewRunnerProcessPhase(input: { run: unknown }): GitHubReviewRunnerProcessPhaseJson {
    return callDecodedJson<GitHubReviewRunnerProcessPhaseJson>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_process_phase(p, l, o, ol))
  },
  githubReviewRunnerReservedConfig<TConfig = unknown>(input: { run: unknown }): GitHubReviewRunnerReservedConfigJson<TConfig> {
    return callDecodedJson<GitHubReviewRunnerReservedConfigJson<TConfig>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_reserved_config(p, l, o, ol))
  },
  githubReviewRunnerConfigGate<TConfig = unknown>(input: { config: unknown }): GitHubReviewRunnerConfigGateJson<TConfig> {
    return callDecodedJson<GitHubReviewRunnerConfigGateJson<TConfig>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_config_gate(p, l, o, ol))
  },
  githubReviewRunnerRuleCurrent(input: { rule: unknown; run: unknown }): boolean {
    return callDecodedJson<boolean>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_rule_current(p, l, o, ol))
  },
  githubReviewRunnerScopeCurrent(input: { scope: unknown; run: unknown }): boolean {
    return callDecodedJson<boolean>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_scope_current(p, l, o, ol))
  },
  githubReviewRunnerAdmitPlan<TPatch = unknown>(input: { run: unknown; config: unknown }): GitHubReviewRunnerAdmitPlanJson<TPatch> {
    return callDecodedJson<GitHubReviewRunnerAdmitPlanJson<TPatch>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_admit_plan(p, l, o, ol))
  },
  githubReviewRunnerAdmissionGate(input: { active: unknown }): GitHubReviewRunnerAdmissionGateJson {
    return callDecodedJson<GitHubReviewRunnerAdmissionGateJson>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_admission_gate(p, l, o, ol))
  },
  githubReviewRunnerReservePlan<TPatch = unknown, TReservation = unknown>(
    input: { active: unknown; result: unknown },
  ): GitHubReviewRunnerReservePlanJson<TPatch, TReservation> {
    return callDecodedJson<GitHubReviewRunnerReservePlanJson<TPatch, TReservation>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_reserve_plan(p, l, o, ol))
  },
  githubReviewRunnerMarkReceiptPlan<TPatch = unknown, TReceipt = unknown>(
    input: { run: unknown; reservation: unknown; source: unknown },
  ): GitHubReviewRunnerMarkReceiptPlanJson<TPatch, TReceipt> {
    return callDecodedJson<GitHubReviewRunnerMarkReceiptPlanJson<TPatch, TReceipt>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_mark_receipt_plan(p, l, o, ol))
  },
  githubReviewRunnerDispatchUpdatePlan<TPatch = unknown, TReceipt = unknown>(
    input: { reservation: unknown; receipt: unknown; today: unknown },
  ): GitHubReviewRunnerDispatchUpdatePlanJson<TPatch, TReceipt> {
    return callDecodedJson<GitHubReviewRunnerDispatchUpdatePlanJson<TPatch, TReceipt>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_dispatch_update_plan(p, l, o, ol))
  },
  githubReviewRunnerFinishPlan<TPatch = unknown, TReceipt = unknown>(
    input: { current: unknown; run: unknown; outcome: unknown; reason: unknown },
  ): GitHubReviewRunnerFinishPlanJson<TPatch, TReceipt> {
    return callDecodedJson<GitHubReviewRunnerFinishPlanJson<TPatch, TReceipt>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_finish_plan(p, l, o, ol))
  },
  githubReviewRunnerSettlePlan<TOutcome = unknown>(input: { finish: unknown }): GitHubReviewRunnerSettlePlanJson<TOutcome> {
    return callDecodedJson<GitHubReviewRunnerSettlePlanJson<TOutcome>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_settle_plan(p, l, o, ol))
  },
  githubReviewRunnerSettlementPlan<TReservation = unknown, TUsage = unknown>(
    input: { reservation: unknown; outcome: unknown },
  ): GitHubReviewRunnerSettlementPlanJson<TReservation, TUsage> {
    return callDecodedJson<GitHubReviewRunnerSettlementPlanJson<TReservation, TUsage>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_settlement_plan(p, l, o, ol))
  },
  githubReviewRunnerRecoveryPlan<TPatch = unknown>(
    input: { reservation: unknown; result: unknown },
  ): GitHubReviewRunnerRecoveryPlanJson<TPatch> {
    return callDecodedJson<GitHubReviewRunnerRecoveryPlanJson<TPatch>>(encodeBloodUndefined(input), (p, l, o, ol) =>
      wasm.github_review_runner_recovery_plan(p, l, o, ol))
  },
}
