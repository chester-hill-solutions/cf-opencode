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

// Snapshot once so getters and toJSON run in wire order. Scheduling checks
// read rule identity and enabled state; delivery gates only need statuses
// and the truthiness of the destination.
function scheduleFacts(input: { rule: unknown; expected?: unknown; plan?: unknown; at?: number | null }) {
  const snapshot = credentialSnapshot(input)
  delete fields(snapshot.rule).task
  return snapshot
}

function deliveryFacts(stored: unknown) {
  const snapshot = fields(credentialSnapshot({ stored }).stored)
  const runs = Array.isArray(snapshot.runs) ? snapshot.runs.map(run => ({ slackDelivery: fields(run).slackDelivery })) : []
  return { stored: { runs, slackDestination: Boolean(snapshot.slackDestination) } }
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
    return callJson({ op: "config" }, wasm.automation_index)
  },
  automationSource(key: string, agent?: { tenantID: string; agentID: string }): boolean {
    return typeof key === "string" && callJson<boolean>({ op: "source", key, agent }, wasm.automation_index)
  },
  automationIndexRoute(method: string, prefix: string | null): "delete" | "pin" | "read" | "invalid" {
    return callJson({ op: "route", method, prefix }, wasm.automation_index)
  },
  automationIndexScan(started: boolean): { namespace: string; archive: boolean } {
    return callJson({ op: "scan", started }, wasm.automation_index)
  },
  automationIndexPage(current: string[], candidates: string[], started: boolean) {
    return callJson<{ sources: string[]; provisional: string[]; nextCursor: string | null }>(
      { op: "page", current, candidates, started }, wasm.automation_index)
  },
  automationIndexPreserve(current: string[]): string[] {
    return callJson({ op: "preserve", current }, wasm.automation_index)
  },
  automationIndexExpired(seen: number, cutoff: number): boolean {
    return wasm.automation_index_expired(seen, cutoff) !== 0
  },
  automationsConstants(): AutomationsConstants {
    return callJson({}, wasm.automations_constants)
  },
  automationsIsControl(method: string, path: string): boolean {
    return callJson({ method, path }, wasm.automations_is_control)
  },
  automationsRoute(method: string, path: string): AutomationsRoute {
    return callJson({ method, path }, wasm.automations_route)
  },
  automationsSameScope(left: unknown, right: unknown): boolean {
    return callJson({ left: left ?? null, right: right ?? null }, wasm.automations_same_scope)
  },
  automationsWorkScope<T>(profile: unknown, state: unknown, onboarding: boolean): T | null {
    return callJson({ profile, state, onboarding }, wasm.automations_work_scope)
  },
  automationsVerifyScopeGate(currentScope: unknown, ownerScope: unknown): "scope_changed" | "done" | "check_binding" {
    return callJson({ currentScope: currentScope ?? null, ownerScope },
      wasm.automations_verify_scope_gate)
  },
  automationsVerifyBinding(binding: unknown, expectedBindingID: unknown): boolean {
    return callJson({ binding: binding ?? null, expectedBindingID }, wasm.automations_verify_binding)
  },
  automationsVerifyHead(head: string | null, failed: boolean): string | null {
    return callJson({ head, failed }, wasm.automations_verify_head)
  },
  automationsReviewScopeReady(scope: unknown): boolean {
    return callJson({ scope: scope ?? null }, wasm.automations_review_scope_ready)
  },
  automationsReviewBindingMatches(scope: unknown, binding: unknown): boolean {
    return callJson({ scope: scope ?? null, binding: binding ?? null },
      wasm.automations_review_binding_matches)
  },
  automationsParseRuleFence(value: unknown): AutomationsRuleFence {
    return callJson(value, wasm.automations_parse_rule_fence)
  },
  automationsParseRun(value: unknown): AutomationsRunRequest {
    return callJson(value, wasm.automations_parse_run)
  },
  automationsMatchesRule(rule: unknown, expected: unknown): boolean {
    return callJson(scheduleFacts({ rule, expected }), wasm.automations_matches_rule)
  },
  automationsRuleEnabled(rule: unknown): boolean {
    return callJson(scheduleFacts({ rule }), wasm.automations_rule_enabled)
  },
  automationsStaleSchedule(rule: unknown, input: unknown): boolean {
    return isolatedJson({ rule: rule ?? null, input }, local => local.automations_stale_schedule)
  },
  automationsSaveRemovedGate(removed: unknown): boolean {
    return callJson({ removed: removed ?? null }, wasm.automations_save_removed_gate)
  },
  automationsSlackOptIn(input: unknown): boolean {
    return isolatedJson({ input }, local => local.automations_slack_opt_in)
  },
  automationsSavedDestination(input: unknown, configuredPresent: boolean, configuredURL: string): AutomationsSavedDestination {
    return isolatedJson({ input, configuredPresent, configuredURL }, local => local.automations_saved_destination)
  },
  automationsPrepareStored<T>(currentScope: unknown, prior: unknown, rule: unknown, slackDestination: unknown): T {
    return isolatedJson({ currentScope, prior: prior ?? null, rule, slackDestination: slackDestination ?? null }, local => local.automations_prepare_stored)
  },
  automationsSaveFence(input: unknown, currentScope: unknown, prior: unknown): AutomationsReplyPlan | null {
    return isolatedJson({ input, currentScope, prior: prior ?? null }, local => local.automations_save_fence)
  },
  automationsSaveEffects(rule: unknown): AutomationsSaveEffects {
    return callJson(scheduleFacts({ rule }), wasm.automations_save_effects)
  },
  automationsPriorRuns<T>(previous: unknown, stored: unknown): T[] {
    return isolatedJson({ previous, stored }, local => local.automations_prior_runs)
  },
  automationsPublicRun<T>(run: unknown): T {
    return isolatedJson({ run }, local => local.automations_public_run)
  },
  automationsManualReplay<T>(stored: unknown, requestID: string): T | null {
    return isolatedJson({ stored, requestID }, local => local.automations_manual_replay)
  },
  automationsLiveReceipts<T>(runs: unknown[], activeRunIDs: readonly string[], states: ReadonlyArray<readonly [string, unknown]>): T[] {
    return isolatedJson({ runs, activeRunIDs, states }, local => local.automations_live_receipts)
  },
  automationsBoundedNeedsLive(runs: unknown[]): boolean {
    return isolatedJson({ runs }, local => local.automations_bounded_needs_live)
  },
  automationsBoundedRuns<T>(runs: unknown[], live: unknown[]): T[] {
    return isolatedJson({ runs, live }, local => local.automations_bounded_runs)
  },
  automationsDeliveryFull(stored: unknown): boolean {
    return callJson(deliveryFacts(stored), wasm.automations_delivery_full)
  },
  automationsPendingReceipts<T>(stored: unknown): T[] {
    return isolatedJson({ stored: stored ?? null }, local => local.automations_pending_receipts)
  },
  automationsDeliveryEnabled(stored: unknown): boolean {
    return callJson(deliveryFacts(stored), wasm.automations_delivery_enabled)
  },
  automationsDeliveryStatePlan<T>(stored: unknown): AutomationsDeliveryStatePlan<T> {
    return isolatedJson({ stored: stored ?? null }, local => local.automations_delivery_state_plan)
  },
  automationsReplyPlan(kind: string): AutomationsReplyPlan {
    return callJson({ kind }, wasm.automations_reply_plan)
  },
  automationsNextOccurrence<T>(rule: unknown, plan: unknown): T | null {
    return callJson(scheduleFacts({ rule, plan }), wasm.automations_next_occurrence)
  },
  automationsNextWakeProject(rule: unknown, plan: unknown): AutomationsNextWake | null {
    return callJson(scheduleFacts({ rule, plan }), wasm.automations_next_wake_project)
  },
  automationsWakeGate(stored: unknown, wake: unknown): "none" | "arm" | "cancel" | "plan" {
    return isolatedJson({ stored: stored ?? null, wake }, local => local.automations_wake_gate)
  },
  automationsArmPlan(rule: unknown, at: number | undefined, plan: unknown): AutomationsArmPlan {
    return callJson(scheduleFacts({ rule, at: at ?? null, plan }), wasm.automations_arm_plan)
  },
  automationsReceiptPending(receipt: unknown): boolean {
    return isolatedJson({ receipt }, local => local.automations_receipt_pending)
  },
  automationsHasPendingDelivery(stored: unknown): boolean {
    return callJson(deliveryFacts(stored), wasm.automations_has_pending_delivery)
  },
  automationsOccurrenceDecision(stored: unknown, scope: unknown, occurrence: unknown): "blocked_scope" | "skipped_missed" | "enqueue" {
    return isolatedJson({ stored, scope: scope ?? null, occurrence }, local => local.automations_occurrence_decision)
  },
  automationsExplicitGate(stored: unknown): "blocked_full" | "check_scope" {
    return callJson(deliveryFacts(stored), wasm.automations_explicit_gate)
  },
  automationsExplicitScopeGate(stored: unknown, scope: unknown): "blocked_scope" | "enqueue" {
    return isolatedJson({ stored, scope: scope ?? null }, local => local.automations_explicit_scope_gate)
  },
  automationsQueueOwner<T>(stored: unknown, trigger: string, runID: string): T {
    return isolatedJson({ stored, trigger, runID }, local => local.automations_queue_owner)
  },
  automationsExplicitBlockedReceipt<T>(stored: unknown, input: {
    runID: string; requestID: string; at: number; trigger: string
  } & ({ decision: "blocked_full" | "blocked_scope" } | { reason: string; applyPending: boolean })): T {
    return isolatedJson({ stored, ...input }, local => local.automations_explicit_blocked_receipt)
  },
  automationsScheduledReceipt<T>(stored: unknown, input: {
    runID: string; localDate: string | null; dueAt: number | null; at: number
  } & ({ decision: "blocked_scope" | "skipped_missed" } | { status: string; reason: string })): T {
    return isolatedJson({ stored, ...input }, local => local.automations_scheduled_receipt)
  },
  automationsOccurrenceBlockedFull<T>(stored: unknown, runID: string, occurrence: unknown, at: number): T {
    return isolatedJson({ stored, runID, occurrence, at }, local => local.automations_occurrence_blocked_full)
  },
  automationsAdmissionReceipt<T>(input: unknown): T {
    return isolatedJson(input, local => local.automations_admission_receipt)
  },
  automationsDestinationFence(input: unknown, scope: unknown, stored: unknown, url: string): boolean {
    return isolatedJson({ input, scope: scope ?? null, stored: stored ?? null, url }, local => local.automations_destination_fence)
  },
  automationsDestinationCurrent(current: unknown, destination: unknown): boolean {
    return isolatedJson({ current: current ?? null, destination }, local => local.automations_destination_current)
  },
  automationsDestinationConfigured(configuredURL: string, destination: unknown, scope: unknown, storedScope: unknown): boolean {
    return isolatedJson({ configuredURL, destination, scope: scope ?? null, storedScope: storedScope ?? null }, local => local.automations_destination_configured)
  },
  automationsDestinationResult(verified: boolean): "ok" | "slack_unverified" {
    return callJson({ verified }, wasm.automations_destination_result)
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
    return callJson(pair, wasm.automations_destination_same)
  },
  automationsReadyGate(run: unknown): AutomationsReadyGate {
    return isolatedJson({ run }, local => local.automations_ready_gate)
  },
  automationsOutcomeGate(hasOutcome: boolean, outcome: unknown, hasTurnID: boolean): AutomationsOutcomeGate {
    return callJson({ hasOutcome, outcome: outcome ?? null, hasTurnID },
      wasm.automations_outcome_gate)
  },
  automationsRunPending(stored: unknown, runID: string): boolean {
    return isolatedJson({ stored: stored ?? null, runID }, local => local.automations_run_pending)
  },
  automationsNoteSettledGate(turnID: string | undefined, text: string): boolean {
    return isolatedJson({ turnID: turnID ?? null, text }, local => local.automations_note_settled_gate)
  },
  automationsMarkBlockedPlan<T>(stored: unknown, runID: string, reason: string): AutomationsRunPlan<T> {
    return isolatedJson({ stored: stored ?? null, runID, reason }, local => local.automations_mark_blocked_plan)
  },
  automationsNoteSettledPlan<T>(stored: unknown, turnID: string | undefined, text: string): AutomationsRunPlan<T> {
    return isolatedJson({ stored: stored ?? null, turnID: turnID ?? null, text }, local => local.automations_note_settled_plan)
  },
  automationsMarkDeliveryPlan<T>(stored: unknown, runID: string, slackDelivery: string, reason: string | undefined): AutomationsRunPlan<T> {
    return isolatedJson({ stored: stored ?? null, runID, slackDelivery, reason: reason ?? null }, local => local.automations_mark_delivery_plan)
  },
  automationsDeliveryFailurePlan<T>(stored: unknown, runID: string): AutomationsRunPlan<T> {
    return isolatedJson({ stored: stored ?? null, runID }, local => local.automations_delivery_failure_plan)
  },
  automationsEmptyView<T>(scope: unknown, destination: unknown): T {
    return isolatedJson({ scope: scope ?? null, destination: destination ?? null }, local => local.automations_empty_view)
  },
  automationsViewStatus<T>(input: {
    stored: unknown; destination: unknown; index: boolean; nextRun: unknown
    turnStates: ReadonlyArray<readonly [string, unknown]>; conversationKey: string | null
  }): T {
    return isolatedJson(input, local => local.automations_view_status)
  },
}
