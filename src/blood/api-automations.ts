import { credentialSnapshot, fields } from "./device-credentials.js"
import { callJson, isolatedJson, wasm } from "./runtime.js"

export interface AutomationsConstants {
  storageKey: string
  removedRule: string
  receiptLimit: number
  deliveryAttempts: number
  deliveryRetryMs: number
  deliveryWaitMs: number
  deliveryTextLimit: number
}

export interface AutomationsRoute {
  kind: string
  status: number
  message: string
  allow: string
}

export interface AutomationsReplyPlan {
  status: number
  cacheControl: string
  body: string
}

export interface AutomationsRuleFence {
  ok: boolean
  expectedRuleID: string
  expectedRevision: number
}

export interface AutomationsRunRequest {
  ok: boolean
  requestID: string
  hasExpectedRule: boolean
  expectedRuleID: string
  expectedRevision: number
}

export interface AutomationsFence {
  automationRuleID: string
  automationRevision: number
}

export interface AutomationsNextWake extends AutomationsFence {
  at: number
}

export interface AutomationsArmPlan {
  action: "cancel" | "schedule"
  at: number
  fence: AutomationsFence | null
}

export interface AutomationsRunPlan<T> {
  changed: boolean
  index: number
  run: T | null
  exhausted: boolean
  scheduleDelivery: boolean
  delayMs: number
}

export interface AutomationsSavedDestination {
  action: "none" | "ok" | "error"
  reply: AutomationsReplyPlan | null
}

export interface AutomationsReadyGate {
  action: "ready" | "check_outcome"
  hasText: boolean
  text: string
  turnID: string
}

export interface AutomationsOutcomeGate {
  ready: boolean
  delayMs: number
}

export interface AutomationsSaveEffects {
  arm: boolean
  cancel: boolean
}

export interface AutomationsDeliveryStatePlan<T> {
  changed: boolean
  runs: T[]
}

function invoke<T>(input: unknown, fn: (p: number, l: number, o: number, ol: number) => number): T {
  return callJson<T>(input, fn)
}

interface AutomationIndexConfig {
  page: 12
  batch: number
  pinned: string
  legacy: string
  recent: string
  started: string
  path: string
  error: string
  invalid: number
  saved: number
}

export const automationsBackend = {
  automationIndexConfig(): AutomationIndexConfig {
    return invoke({ op: "config" }, wasm.automation_index)
  },
  automationSource(key: string, agent?: { tenantID: string; agentID: string }): boolean {
    return typeof key === "string" && invoke<boolean>({ op: "source", key, agent }, wasm.automation_index)
  },
  automationIndexRoute(method: string, prefix: string | null): "delete" | "pin" | "read" | "invalid" {
    return invoke({ op: "route", method, prefix }, wasm.automation_index)
  },
  automationIndexScan(started: boolean): { namespace: string; archive: boolean } {
    return invoke({ op: "scan", started }, wasm.automation_index)
  },
  automationIndexPage(current: string[], candidates: string[], started: boolean) {
    return invoke<{ sources: string[]; provisional: string[]; nextCursor: string | null }>(
      { op: "page", current, candidates, started }, wasm.automation_index)
  },
  automationIndexPreserve(current: string[]): string[] {
    return invoke({ op: "preserve", current }, wasm.automation_index)
  },
  automationIndexExpired(seen: number, cutoff: number): boolean {
    return wasm.automation_index_expired(seen, cutoff) !== 0
  },
  automationsConstants(): AutomationsConstants {
    return invoke({}, (p, l, o, ol) => wasm.automations_constants(p, l, o, ol))
  },
  automationsIsControl(method: string, path: string): boolean {
    return invoke({ method, path }, (p, l, o, ol) => wasm.automations_is_control(p, l, o, ol))
  },
  automationsRoute(method: string, path: string): AutomationsRoute {
    return invoke({ method, path }, (p, l, o, ol) => wasm.automations_route(p, l, o, ol))
  },
  automationsSameScope(left: unknown, right: unknown): boolean {
    return invoke({ left: left ?? null, right: right ?? null }, (p, l, o, ol) => wasm.automations_same_scope(p, l, o, ol))
  },
  automationsWorkScope<T>(profile: unknown, state: unknown, onboarding: boolean): T | null {
    return invoke({ profile, state, onboarding }, (p, l, o, ol) => wasm.automations_work_scope(p, l, o, ol))
  },
  automationsVerifyScopeGate(currentScope: unknown, ownerScope: unknown): "scope_changed" | "done" | "check_binding" {
    return invoke({ currentScope: currentScope ?? null, ownerScope },
      (p, l, o, ol) => wasm.automations_verify_scope_gate(p, l, o, ol))
  },
  automationsVerifyBinding(binding: unknown, expectedBindingID: unknown): boolean {
    return invoke({ binding: binding ?? null, expectedBindingID }, (p, l, o, ol) => wasm.automations_verify_binding(p, l, o, ol))
  },
  automationsVerifyHead(head: string | null, failed: boolean): string | null {
    return invoke({ head, failed }, (p, l, o, ol) => wasm.automations_verify_head(p, l, o, ol))
  },
  automationsReviewScopeReady(scope: unknown): boolean {
    return invoke({ scope: scope ?? null }, (p, l, o, ol) => wasm.automations_review_scope_ready(p, l, o, ol))
  },
  automationsReviewBindingMatches(scope: unknown, binding: unknown): boolean {
    return invoke({ scope: scope ?? null, binding: binding ?? null },
      (p, l, o, ol) => wasm.automations_review_binding_matches(p, l, o, ol))
  },
  automationsParseRuleFence(value: unknown): AutomationsRuleFence {
    return invoke(value, (p, l, o, ol) => wasm.automations_parse_rule_fence(p, l, o, ol))
  },
  automationsParseRun(value: unknown): AutomationsRunRequest {
    return invoke(value, (p, l, o, ol) => wasm.automations_parse_run(p, l, o, ol))
  },
  automationsMatchesRule(rule: unknown, expected: unknown): boolean {
    return invoke({ rule, expected }, (p, l, o, ol) => wasm.automations_matches_rule(p, l, o, ol))
  },
  automationsRuleEnabled(rule: unknown): boolean {
    return invoke({ rule }, (p, l, o, ol) => wasm.automations_rule_enabled(p, l, o, ol))
  },
  automationsStaleSchedule(rule: unknown, input: unknown): boolean {
    return invoke({ rule: rule ?? null, input }, (p, l, o, ol) => wasm.automations_stale_schedule(p, l, o, ol))
  },
  automationsSaveRemovedGate(removed: unknown): boolean {
    return invoke({ removed: removed ?? null }, (p, l, o, ol) => wasm.automations_save_removed_gate(p, l, o, ol))
  },
  automationsSlackOptIn(input: unknown): boolean {
    return invoke({ input }, (p, l, o, ol) => wasm.automations_slack_opt_in(p, l, o, ol))
  },
  automationsSavedDestination(input: unknown, configuredPresent: boolean, configuredURL: string): AutomationsSavedDestination {
    return invoke({ input, configuredPresent, configuredURL },
      (p, l, o, ol) => wasm.automations_saved_destination(p, l, o, ol))
  },
  automationsPrepareStored<T>(currentScope: unknown, prior: unknown, rule: unknown, slackDestination: unknown): T {
    return invoke({ currentScope, prior: prior ?? null, rule, slackDestination: slackDestination ?? null },
      (p, l, o, ol) => wasm.automations_prepare_stored(p, l, o, ol))
  },
  automationsSaveFence(input: unknown, currentScope: unknown, prior: unknown): AutomationsReplyPlan | null {
    return invoke({ input, currentScope, prior: prior ?? null }, (p, l, o, ol) => wasm.automations_save_fence(p, l, o, ol))
  },
  automationsSaveEffects(rule: unknown): AutomationsSaveEffects {
    return invoke({ rule }, (p, l, o, ol) => wasm.automations_save_effects(p, l, o, ol))
  },
  automationsPriorRuns<T>(previous: unknown, stored: unknown): T[] {
    return invoke({ previous, stored }, (p, l, o, ol) => wasm.automations_prior_runs(p, l, o, ol))
  },
  automationsPublicRun<T>(run: unknown): T {
    return invoke({ run }, (p, l, o, ol) => wasm.automations_public_run(p, l, o, ol))
  },
  automationsManualReplay<T>(stored: unknown, requestID: string): T | null {
    return invoke({ stored, requestID }, (p, l, o, ol) => wasm.automations_manual_replay(p, l, o, ol))
  },
  automationsLiveReceipts<T>(runs: unknown[], activeRunIDs: readonly string[], states: ReadonlyArray<readonly [string, unknown]>): T[] {
    return invoke({ runs, activeRunIDs, states }, (p, l, o, ol) => wasm.automations_live_receipts(p, l, o, ol))
  },
  automationsBoundedNeedsLive(runs: unknown[]): boolean {
    return invoke({ runs }, (p, l, o, ol) => wasm.automations_bounded_needs_live(p, l, o, ol))
  },
  automationsBoundedRuns<T>(runs: unknown[], live: unknown[]): T[] {
    return invoke({ runs, live }, (p, l, o, ol) => wasm.automations_bounded_runs(p, l, o, ol))
  },
  automationsDeliveryFull(stored: unknown): boolean {
    return invoke({ stored: stored ?? null }, (p, l, o, ol) => wasm.automations_delivery_full(p, l, o, ol))
  },
  automationsPendingReceipts<T>(stored: unknown): T[] {
    return invoke({ stored: stored ?? null }, (p, l, o, ol) => wasm.automations_pending_receipts(p, l, o, ol))
  },
  automationsDeliveryEnabled(stored: unknown): boolean {
    return invoke({ stored: stored ?? null }, (p, l, o, ol) => wasm.automations_delivery_enabled(p, l, o, ol))
  },
  automationsDeliveryStatePlan<T>(stored: unknown): AutomationsDeliveryStatePlan<T> {
    return invoke({ stored: stored ?? null }, (p, l, o, ol) => wasm.automations_delivery_state_plan(p, l, o, ol))
  },
  automationsReplyPlan(kind: string): AutomationsReplyPlan {
    return invoke({ kind }, (p, l, o, ol) => wasm.automations_reply_plan(p, l, o, ol))
  },
  automationsNextOccurrence<T>(rule: unknown, plan: unknown): T | null {
    return invoke({ rule, plan }, (p, l, o, ol) => wasm.automations_next_occurrence(p, l, o, ol))
  },
  automationsNextWakeProject(rule: unknown, plan: unknown): AutomationsNextWake | null {
    return invoke({ rule, plan }, (p, l, o, ol) => wasm.automations_next_wake_project(p, l, o, ol))
  },
  automationsWakeGate(stored: unknown, wake: unknown): "none" | "arm" | "cancel" | "plan" {
    return invoke({ stored: stored ?? null, wake }, (p, l, o, ol) => wasm.automations_wake_gate(p, l, o, ol))
  },
  automationsArmPlan(rule: unknown, at: number | undefined, plan: unknown): AutomationsArmPlan {
    return invoke({ rule, at: at ?? null, plan }, (p, l, o, ol) => wasm.automations_arm_plan(p, l, o, ol))
  },
  automationsReceiptPending(receipt: unknown): boolean {
    return invoke({ receipt }, (p, l, o, ol) => wasm.automations_receipt_pending(p, l, o, ol))
  },
  automationsHasPendingDelivery(stored: unknown): boolean {
    return invoke({ stored: stored ?? null }, (p, l, o, ol) => wasm.automations_has_pending_delivery(p, l, o, ol))
  },
  automationsOccurrenceDecision(stored: unknown, scope: unknown, occurrence: unknown): "blocked_scope" | "skipped_missed" | "enqueue" {
    return invoke({ stored, scope: scope ?? null, occurrence },
      (p, l, o, ol) => wasm.automations_occurrence_decision(p, l, o, ol))
  },
  automationsExplicitGate(stored: unknown): "blocked_full" | "check_scope" {
    return invoke({ stored }, (p, l, o, ol) => wasm.automations_explicit_gate(p, l, o, ol))
  },
  automationsExplicitScopeGate(stored: unknown, scope: unknown): "blocked_scope" | "enqueue" {
    return invoke({ stored, scope: scope ?? null }, (p, l, o, ol) => wasm.automations_explicit_scope_gate(p, l, o, ol))
  },
  automationsQueueOwner<T>(stored: unknown, trigger: string, runID: string): T {
    return invoke({ stored, trigger, runID }, (p, l, o, ol) => wasm.automations_queue_owner(p, l, o, ol))
  },
  automationsExplicitBlockedReceipt<T>(stored: unknown, input: {
    runID: string; requestID: string; at: number; trigger: string
  } & ({ decision: "blocked_full" | "blocked_scope" } | { reason: string; applyPending: boolean })): T {
    return invoke({ stored, ...input }, (p, l, o, ol) => wasm.automations_explicit_blocked_receipt(p, l, o, ol))
  },
  automationsScheduledReceipt<T>(stored: unknown, input: {
    runID: string; localDate: string | null; dueAt: number | null; at: number
  } & ({ decision: "blocked_scope" | "skipped_missed" } | { status: string; reason: string })): T {
    return invoke({ stored, ...input }, (p, l, o, ol) => wasm.automations_scheduled_receipt(p, l, o, ol))
  },
  automationsOccurrenceBlockedFull<T>(stored: unknown, runID: string, occurrence: unknown, at: number): T {
    return invoke({ stored, runID, occurrence, at }, (p, l, o, ol) => wasm.automations_occurrence_blocked_full(p, l, o, ol))
  },
  automationsAdmissionReceipt<T>(input: unknown): T {
    return invoke(input, (p, l, o, ol) => wasm.automations_admission_receipt(p, l, o, ol))
  },
  automationsDestinationFence(input: unknown, scope: unknown, stored: unknown, url: string): boolean {
    return invoke({ input, scope: scope ?? null, stored: stored ?? null, url },
      (p, l, o, ol) => wasm.automations_destination_fence(p, l, o, ol))
  },
  automationsDestinationCurrent(current: unknown, destination: unknown): boolean {
    return invoke({ current: current ?? null, destination }, (p, l, o, ol) => wasm.automations_destination_current(p, l, o, ol))
  },
  automationsDestinationConfigured(configuredURL: string, destination: unknown, scope: unknown, storedScope: unknown): boolean {
    return invoke({ configuredURL, destination, scope: scope ?? null, storedScope: storedScope ?? null },
      (p, l, o, ol) => wasm.automations_destination_configured(p, l, o, ol))
  },
  automationsDestinationResult(verified: boolean): "ok" | "slack_unverified" {
    return invoke({ verified }, (p, l, o, ol) => wasm.automations_destination_result(p, l, o, ol))
  },
  automationsDestinationSame(before: unknown, after: unknown): boolean {
    const pair = credentialSnapshot({ before, after })
    const left = fields(pair.before)
    const right = fields(pair.after)
    if (typeof left.token !== "string" || typeof right.token !== "string") {
      return isolatedJson(pair, local => local.automations_destination_same)
    }
    // Only equality matters to this fence. Replace both credentials in the
    // detached snapshot, leaving the caller's records untouched.
    right.token = left.token === right.token ? "a" : "b"
    left.token = "a"
    return invoke(pair, wasm.automations_destination_same)
  },
  automationsReadyGate(run: unknown): AutomationsReadyGate {
    return invoke({ run }, (p, l, o, ol) => wasm.automations_ready_gate(p, l, o, ol))
  },
  automationsOutcomeGate(hasOutcome: boolean, outcome: unknown, hasTurnID: boolean): AutomationsOutcomeGate {
    return invoke({ hasOutcome, outcome: outcome ?? null, hasTurnID },
      (p, l, o, ol) => wasm.automations_outcome_gate(p, l, o, ol))
  },
  automationsRunPending(stored: unknown, runID: string): boolean {
    return invoke({ stored: stored ?? null, runID }, (p, l, o, ol) => wasm.automations_run_pending(p, l, o, ol))
  },
  automationsNoteSettledGate(turnID: string | undefined, text: string): boolean {
    return invoke({ turnID: turnID ?? null, text }, (p, l, o, ol) => wasm.automations_note_settled_gate(p, l, o, ol))
  },
  automationsMarkBlockedPlan<T>(stored: unknown, runID: string, reason: string): AutomationsRunPlan<T> {
    return invoke({ stored: stored ?? null, runID, reason }, (p, l, o, ol) => wasm.automations_mark_blocked_plan(p, l, o, ol))
  },
  automationsNoteSettledPlan<T>(stored: unknown, turnID: string | undefined, text: string): AutomationsRunPlan<T> {
    return invoke({ stored: stored ?? null, turnID: turnID ?? null, text },
      (p, l, o, ol) => wasm.automations_note_settled_plan(p, l, o, ol))
  },
  automationsMarkDeliveryPlan<T>(stored: unknown, runID: string, slackDelivery: string, reason: string | undefined): AutomationsRunPlan<T> {
    return invoke({ stored: stored ?? null, runID, slackDelivery, reason: reason ?? null },
      (p, l, o, ol) => wasm.automations_mark_delivery_plan(p, l, o, ol))
  },
  automationsDeliveryFailurePlan<T>(stored: unknown, runID: string): AutomationsRunPlan<T> {
    return invoke({ stored: stored ?? null, runID }, (p, l, o, ol) => wasm.automations_delivery_failure_plan(p, l, o, ol))
  },
  automationsEmptyView<T>(scope: unknown, destination: unknown): T {
    return invoke({ scope: scope ?? null, destination: destination ?? null },
      (p, l, o, ol) => wasm.automations_empty_view(p, l, o, ol))
  },
  automationsViewStatus<T>(input: {
    stored: unknown; destination: unknown; index: boolean; nextRun: unknown
    turnStates: ReadonlyArray<readonly [string, unknown]>; conversationKey: string | null
  }): T {
    return invoke(input, (p, l, o, ol) => wasm.automations_view_status(p, l, o, ol))
  },
}
