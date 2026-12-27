import { feedbackReport } from "./api-harness-feedback-intake.js"
import type {
  WorkspaceCheckCollectorClaimRequest,
  WorkspaceCheckCollectorClaim,
  WorkspaceCheckCollectorCompletion,
  WorkspaceCheckExecution,
} from "../workspace-check-dispatch.js"
import { jobDescriptors } from "./api-job-descriptors.js"
import { checkerBackend } from "./api-snapshot-graph.js"
import { transactionalEmail } from "./api-auth-email.js"
import type {
  AllowedFromJson,
  CheckedTextJson,
  CompareRetainedJson,
  ComparisonProfileJson,
  DecisionResultJson,
  ImageModelCheckJson,
  MemoryActionJson,
  MemoryCheckOutJson,
  MemoryUsageOutJson,
  MemoryVerdictJson,
  PatchParseJson,
  PatchRevisionJson,
  ReviewChangesResultJson,
  ScopeUserJson,
  ThreadRequestJson,
  WorkspaceControlEventParseJson,
  WorkspaceDiscardAliasParseJson,
  WorkspaceDiscardParseJson,
  WorkspaceProfileParseJson,
  WorkspaceCheckResultJson,
  ValueEnvelopeJson,
  WorkspaceRevisionResultJson,
} from "./types.js"
import {
  BloodRefusalError,
  bool,
  callJson,
  callOut,
  callText,
  encodeText,
  isolatedJson,
  jsonForBlood,
  wasm,
  writeBytes,
  writeBytesPair,
  writePair,
  writeText,
  writeTriple,
} from "./runtime.js"

export const workBackend = {
  feedbackReport,
  ...checkerBackend,
  workspacePatchMaxBytes(): number {
    return wasm.workspace_patch_max_bytes()
  },
  workspacePatchHeaderMaxBytes(): number {
    return wasm.workspace_patch_header_max_bytes()
  },
  parseWorkspacePatchRevision(base: unknown, commit: unknown, tree: unknown): PatchRevisionJson | undefined {
    try {
      return callJson([base, commit, tree], wasm.parse_workspace_patch_revision)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  workspacePatchFilename(commit: string): string {
    return callText((pointer, length, out, outLength) =>
      wasm.workspace_patch_filename(pointer, length, out, outLength), commit)
  },
  workspacePatchHeader(
    repository: string,
    revision: { base: string; commit: string; tree: string },
    diffBytes: number | undefined,
  ): string {
    const input = jsonForBlood({
      repository,
      base: revision.base,
      commit: revision.commit,
      tree: revision.tree,
      diffBytes,
    })
    return callText((pointer, length, out, outLength) =>
      wasm.workspace_patch_header(pointer, length, out, outLength), input)
  },
  parseWorkspacePatch(bytes: Uint8Array, expectedRepository: string | undefined): PatchParseJson {
    const pair = writeBytesPair(bytes, encodeText(expectedRepository ?? ""))
    const raw = callOut((out, outLength) => wasm.parse_workspace_patch(
      pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength,
      expectedRepository === undefined ? 0 : 1, out, outLength))
    return JSON.parse(raw) as PatchParseJson
  },
  allowedFrom(): AllowedFromJson {
    const raw = callOut((out, outLength) => wasm.allowed_from(out, outLength))
    return JSON.parse(raw) as AllowedFromJson
  },
  canTransition(from: string, to: string): boolean {
    const pair = writePair(from, to)
    return bool(wasm.can_transition(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  isConversationLeaseRecord(value: unknown): boolean {
    const input = writeText(jsonForBlood(value))
    return bool(wasm.is_conversation_lease_record(input.pointer, input.length))
  },
  isFreshLegacyAlarmMigration(value: unknown): boolean {
    const input = writeText(jsonForBlood(value))
    return bool(wasm.is_fresh_legacy_alarm_migration(input.pointer, input.length))
  },
  isContainerIdleRecord(value: unknown): boolean {
    const input = writeText(jsonForBlood(value))
    return bool(wasm.is_container_idle_record(input.pointer, input.length))
  },
  isEmbeddedMarker(value: unknown): boolean {
    const input = writeText(jsonForBlood(value))
    return bool(wasm.is_embedded_marker(input.pointer, input.length))
  },
  isEmbeddedSessionOwnerMetadata(key: string, value: unknown): boolean {
    const pair = writePair(key, jsonForBlood(value))
    return bool(wasm.is_embedded_session_owner_metadata(
      pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  parseWorkspaceProfile(value: unknown): WorkspaceProfileParseJson {
    return callJson(value, wasm.parse_workspace_profile)
  },
  parseWorkspaceDiscardRecord(value: unknown): WorkspaceDiscardParseJson {
    return callJson(value, wasm.parse_workspace_discard_record)
  },
  parseWorkspaceDiscardAlias(value: unknown): WorkspaceDiscardAliasParseJson {
    return callJson(value, wasm.parse_workspace_discard_alias)
  },
  parseWorkspaceControlEvent(value: unknown): WorkspaceControlEventParseJson {
    return callJson(value, wasm.parse_workspace_control_event)
  },
  workspaceControlEventKey(eventID: string): string | undefined {
    try {
      return callText((pointer, length, out, outLength) =>
        wasm.workspace_control_event_key(pointer, length, out, outLength), eventID)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  isWorkspaceLifecycleMetadata(key: string, value: unknown): boolean {
    const pair = writePair(key, jsonForBlood(value))
    return bool(wasm.is_workspace_lifecycle_metadata(
      pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  mrkdwnEscape(text: string): string {
    return callText((p, l, o, ol) => wasm.mrkdwn_escape(p, l, o, ol), text)
  },
  chunkText(text: string, limit: number): string[] {
    const input = writeText(text)
    const raw = callOut((out, outLength) =>
      wasm.chunk_text(input.pointer, input.length, limit, out, outLength))
    return JSON.parse(raw) as string[]
  },
  formatSlackContext(input: unknown): string {
    return callText((p, l, o, ol) => wasm.format_slack_context(p, l, o, ol), jsonForBlood(input))
  },
  parseInteractionBody(body: string): string | undefined {
    try {
      return callText((p, l, o, ol) => wasm.parse_interaction_body(p, l, o, ol), body)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  ...transactionalEmail,
  parseSystemOne(body: unknown): DecisionResultJson {
    return callJson(body, wasm.parse_system_one)
  },
  memoryVerdict(result: unknown): MemoryVerdictJson {
    return callJson(result, wasm.memory_verdict)
  },
  hasMemoryMarker(text: string): boolean {
    const input = writeText(text)
    return bool(wasm.has_memory_marker(input.pointer, input.length))
  },
  decisionTrim(text: string): string {
    return callText((p, l, o, ol) => wasm.decision_trim(p, l, o, ol), text)
  },
  sniffImageMime(bytes: Uint8Array): number {
    const input = writeBytes(bytes)
    return wasm.sniff_image_mime(input.pointer, input.length)
  },
  checkSlackImageModel(selected: unknown, models: unknown): ImageModelCheckJson {
    return callJson({ selected: selected === undefined ? null : selected, models: models === undefined ? null : models }, wasm.check_slack_image_model)
  },
  formatSlackImageModelSuggestions(models: unknown): string {
    return callText((p, l, o, ol) => wasm.format_slack_image_model_suggestions(p, l, o, ol), jsonForBlood(models))
  },
  ...jobDescriptors,
  clientKey(direct: string, real: string, forwarded: string): string {
    const triple = writeTriple(direct, real, forwarded)
    return callOut((out, outLength) => wasm.rate_limit_client_key(
      triple.firstPointer, triple.firstLength,
      triple.secondPointer, triple.secondLength,
      triple.thirdPointer, triple.thirdLength,
      out, outLength))
  },
  parseThreadRequest(input: unknown): ThreadRequestJson {
    return callJson(input, wasm.parse_thread_request)
  },
  validThreadRow(row: unknown, channel: string, threadTs: string): boolean {
    const input = writeText(jsonForBlood({ row, channel, threadTs }))
    return bool(wasm.valid_thread_row(input.pointer, input.length))
  },
  opencodeIssuerPolicy() {
    return JSON.parse(callOut(wasm.opencode_issuer_policy)) as {
      cap: number; minMs: number; maxMs: number; ok: number; reject: [number, number]
      rejected: { ok: false; status: 400; code: "OPENCODE_KEY_REJECTED"; error: string }
      unavailable: { ok: false; status: 503; code: "OPENCODE_KEY_UNAVAILABLE"; error: string }
    }
  },
  validOpencodeCatalogue(value: unknown): boolean {
    return isolatedJson(value, local => local.opencode_catalogue_result)
  },
  comparisonProfile(execution: unknown): ComparisonProfileJson {
    return callJson(execution, wasm.comparison_profile)
  },
  compareRetainedChecks(rows: unknown, baseCommit: string, head: unknown): CompareRetainedJson {
    return callJson({ rows, baseCommit, head }, wasm.compare_retained_checks)
  },
  memoryTeamChars(): number {
    return wasm.memory_team_chars()
  },
  memoryUserChars(): number {
    return wasm.memory_user_chars()
  },
  memoryEntryChars(): number {
    return wasm.memory_entry_chars()
  },
  memoryEntryLimit(): number {
    return wasm.memory_entry_limit()
  },
  validUserId(user: string): boolean {
    const input = writeText(user)
    return bool(wasm.memory_valid_user(input.pointer, input.length))
  },
  memoryCheckedText(text: string): CheckedTextJson {
    const raw = callText((p, l, o, ol) => wasm.memory_checked_text(p, l, o, ol), text)
    return JSON.parse(raw) as CheckedTextJson
  },
  memoryScopeUser(scope: string, user: string | undefined): ScopeUserJson {
    return callJson({ scope, user: user === undefined ? null : user }, wasm.memory_scope_user)
  },
  memoryUsage(input: unknown): MemoryUsageOutJson {
    return callJson(input, wasm.memory_usage)
  },
  memoryRender(input: unknown): string {
    return callText((p, l, o, ol) => wasm.memory_render(p, l, o, ol), jsonForBlood(input))
  },
  memoryAddCheck(input: unknown): MemoryCheckOutJson {
    return callJson(input, wasm.memory_add_check)
  },
  memoryParseAction(body: unknown): MemoryActionJson {
    return callJson(body, wasm.memory_parse_action)
  },
  parseWorkspaceRevision(value: unknown): WorkspaceRevisionResultJson {
    return callJson(value, wasm.parse_workspace_revision)
  },
  parseWorkspaceReviewChanges(value: unknown, expected: unknown): ReviewChangesResultJson {
    return callJson({ value, expected }, wasm.parse_workspace_review_changes)
  },
  isHiddenPathCharacter(character: string): boolean {
    const input = writeText(character)
    return bool(wasm.is_hidden_path_character(input.pointer, input.length))
  },
  workspaceGitHubCIRunURL(repository: string, runID: number, attempt: number): string {
    const input = writeText(repository)
    return callOut((out, outLength) =>
      wasm.workspace_github_ci_run_url(input.pointer, input.length, runID, attempt, out, outLength))
  },
  parseWorkspaceCheckCollectorClaimRequest<T = WorkspaceCheckCollectorClaimRequest>(value: unknown): WorkspaceCheckResultJson<T> {
    return callJson(value, wasm.parse_workspace_check_collector_claim_request)
  },
  parseWorkspaceCheckCollectorClaim<T = WorkspaceCheckCollectorClaim>(value: unknown): WorkspaceCheckResultJson<T> {
    return callJson(value, wasm.parse_workspace_check_collector_claim)
  },
  parseWorkspaceCheckCollectorCompletion<T = WorkspaceCheckCollectorCompletion>(value: unknown): WorkspaceCheckResultJson<T> {
    return callJson(value, wasm.parse_workspace_check_collector_completion)
  },
  parseWorkspaceCheckExecution<T = WorkspaceCheckExecution>(value: unknown): WorkspaceCheckResultJson<T> {
    return callJson(value, wasm.parse_workspace_check_execution)
  },
  workspaceProjectSetupInventory<T>(packages: unknown): ValueEnvelopeJson<T> {
    return callJson(packages, wasm.workspace_project_setup_inventory)
  },
  sameProjectSetupInventory(left: unknown, right: unknown): boolean {
    const encoded = writeText(jsonForBlood({ left: left ?? null, right }))
    return bool(wasm.same_project_setup_inventory(encoded.pointer, encoded.length))
  },
  parseWorkspaceProjectSetupApproval<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_project_setup_approval)
  },
  workspaceProjectSetupApprovalSha256Input(value: unknown): ValueEnvelopeJson<string> {
    return callJson(value, wasm.workspace_project_setup_approval_sha256_input)
  },
  workspaceProjectSetupArgv<T>(approvalSHA256: unknown): ValueEnvelopeJson<T> {
    return callJson(approvalSHA256, wasm.workspace_project_setup_argv)
  },
  isWorkspaceProjectSetupArgv(argv: unknown): boolean {
    const encoded = writeText(jsonForBlood(argv))
    return wasm.is_workspace_project_setup_argv(encoded.pointer, encoded.length) === 1
  },
  parseWorkspaceProjectSetupWorkReceipt<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_project_setup_work_receipt)
  },
  parseWorkspaceProjectSetupReport<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_project_setup_report)
  },
  workspaceProjectSetupReportSha256Input(value: unknown): ValueEnvelopeJson<string> {
    return callJson(value, wasm.workspace_project_setup_report_sha256_input)
  },
  workspaceProjectSetupReview<T>(input: unknown): ValueEnvelopeJson<T> {
    return callJson(input, wasm.workspace_project_setup_review)
  },
  workspaceOfflineSetupEvidence<T>(input: unknown): ValueEnvelopeJson<T> {
    return callJson(input, wasm.workspace_offline_setup_evidence)
  },
  parseWorkspaceOfflineSetupReport<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_offline_setup_report)
  },
  workspaceOfflineSetupReportSha256Input(value: unknown): ValueEnvelopeJson<string> {
    return callJson(value, wasm.workspace_offline_setup_report_sha256_input)
  },
  parseWorkspaceOfflineSetupReportAck<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_offline_setup_report_ack)
  },
  parseWorkspaceOfflineSetupRecord<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_offline_setup_record)
  },
  workspaceOfflineSetupReview<T>(input: unknown): ValueEnvelopeJson<T> {
    return callJson(input, wasm.workspace_offline_setup_review)
  },
  parseGitHubReviewProviderConfig<T>(raw: unknown): T | null {
    return callJson(raw, wasm.parse_github_review_provider_config)
  },
  githubReviewReserveCost(config: unknown): number {
    return callJson(config, wasm.github_review_reserve_cost)
  },
  githubReviewUsageCost<T>(config: unknown, usage: unknown): ValueEnvelopeJson<T> {
    return callJson({ config, usage }, wasm.github_review_usage_cost)
  },
  githubReviewValidDate(date: unknown): boolean {
    return callJson(date, wasm.github_review_valid_date)
  },
  githubReviewValidUsageAmounts(amounts: unknown): boolean {
    return callJson(amounts, wasm.github_review_valid_usage_amounts)
  },
  githubReviewUsageAcknowledged(input: unknown): boolean {
    return callJson(input, wasm.github_review_usage_acknowledged)
  },
  githubReviewReleaseAcknowledged(input: unknown): boolean {
    return callJson(input, wasm.github_review_release_acknowledged)
  },
  githubReviewReserveResponse<T>(input: unknown): T {
    return callJson(input, wasm.github_review_reserve_response)
  },
  settingsReservationRetirementKey(input: unknown): string {
    return callJson(input, wasm.settings_reservation_retirement_key)
  },
  settingsLegacyUsageOwner(key: unknown): string | null {
    return callJson(key, wasm.settings_legacy_usage_owner)
  },
  settingsIsStoredUsageDate(value: unknown): boolean {
    return callJson(value, wasm.settings_is_stored_usage_date)
  },
  settingsPositiveUsageAmount(value: unknown): number {
    return callJson(value, wasm.settings_positive_usage_amount)
  },
  settingsUsageHasPositiveAmounts(value: unknown): boolean {
    return callJson(value, wasm.settings_usage_has_positive_amounts)
  },
  settingsParseReserveInput<T>(value: unknown): T | null {
    return callJson(value, wasm.settings_parse_reserve_input)
  },
  settingsParseReleaseInput<T>(value: unknown): T | null {
    return callJson(value, wasm.settings_parse_release_input)
  },
  settingsReservePrior<T>(input: unknown): T {
    return callJson(input, wasm.settings_reserve_prior)
  },
  settingsReserveRows<T>(input: unknown): T {
    return callJson(input, wasm.settings_reserve_rows)
  },
  settingsReserveFinal<T>(input: unknown): T {
    return callJson(input, wasm.settings_reserve_final)
  },
  settingsReleaseDecision<T>(input: unknown): T {
    return callJson(input, wasm.settings_release_decision)
  },
  providerResponseMessages<T>(input: unknown, instructions: string | null | undefined): T[] {
    return isolatedJson({ input, instructions: instructions ?? null }, local => local.provider_response_messages)
  },
  providerCompleteHistory(messages: unknown): boolean {
    return isolatedJson(messages, local => local.provider_complete_history)
  },
  providerAgentPrompt(messages: unknown): string | null {
    return isolatedJson(messages, local => local.provider_agent_prompt)
  },
  objectivePayloadFits(length: number): boolean {
    return bool(wasm.objective_payload_fits(length))
  },
  objectiveDeliveryBound(checks: [boolean, boolean, boolean, boolean],
    delivered: number, expires: number, now: number): boolean {
    const [task, turn, expected, recomputed] = checks
    return bool(wasm.objective_delivery_bound(Number(task), Number(turn), Number(expected), Number(recomputed),
      delivered, expires, now))
  },
  objectiveMailboxInbox(stored: string, scope: string, ids: string[], deliveryID: string):
    { kind: "ok"; index: number } | { kind: "invalid_record" } | { kind: "scope_mismatch" } {
    return callJson({ stored, scope, ids, deliveryID }, (p, l, o, ol) => wasm.objective_mailbox_inbox(p, l, o, ol))
  },
  validObjectiveTimeline(entry: unknown): boolean {
    return isolatedJson(entry, local => local.valid_objective_timeline)
  },
  objectiveMessageDigest(scope: unknown, input: unknown): string {
    return isolatedJson({ scope, input }, local => local.objective_message_digest_json)
  },
  objectiveAuthorityReason<T>(frozen: unknown): T | null {
    return callJson(frozen, wasm.objective_authority_reason)
  },
  objectiveBudgetReason<T>(frozen: unknown): T | null {
    return callJson(frozen, wasm.objective_budget_reason)
  },
  objectiveDecision<T>(input: unknown): T {
    return callJson(input, wasm.objective_decision)
  },
  exceedsObjectiveBudget(admitted: number, limit: number): boolean {
    return bool(wasm.exceeds_objective_budget(admitted, limit))
  },
  agentNameAcceptsRaw(hasControl: boolean): boolean {
    return bool(wasm.agent_name_accepts_raw(Number(hasControl)))
  },
  agentName(nfc: string, hasContent: boolean, maxLength: number): string | undefined {
    return callText((p, l, o, ol) =>
      wasm.agent_name(p, l, Number(hasContent), maxLength, o, ol), nfc) || undefined
  },
  agentNameQuotaView<T>(stored: unknown): T {
    return callJson(stored, wasm.agent_name_quota_view)
  },
  agentNameQuotaMutate<T>(input: unknown): T {
    return callJson(input, wasm.agent_name_quota_mutate)
  },
  jobFailureReason(message: string): string {
    return callText((p, l, o, ol) =>
      wasm.job_failure_reason(p, l, o, ol), jsonForBlood(message))
  },
  schedulerObservationRetry(input: unknown): boolean {
    return callJson(input, wasm.scheduler_observation_retry)
  },
  schedulerOwnedWork<T>(state: unknown): T {
    return callJson(state, wasm.scheduler_owned_work)
  },
  schedulerNeedsObservation(state: unknown): boolean {
    return callJson(state, wasm.scheduler_needs_observation)
  },
  schedulerObservationHasWork(state: unknown): boolean {
    return callJson(state, wasm.scheduler_observation_has_work)
  },
  settingsUsageValidDate(value: unknown, today: string, cutoff: string): boolean {
    return callJson({ value, today, cutoff }, wasm.settings_usage_valid_date)
  },
  settingsUsageHighWater<T>(current: unknown, next: unknown): T {
    return callJson({ current: current ?? null, next }, wasm.settings_usage_high_water)
  },
  settingsUsageReceiptKey(conversationID: string): string {
    return callText((p, l, o, ol) =>
      wasm.settings_usage_receipt_key(p, l, o, ol), jsonForBlood(conversationID))
  },
  settingsUsageActualKey<T>(key: string): T | null {
    return callJson(key, wasm.settings_usage_actual_key)
  },
  settingsUsageKeys<T>(input: unknown): T {
    return callJson(input, wasm.settings_usage_keys)
  },
  settingsUsageReceiptOutcome<T>(input: unknown, receipt: unknown): T | null {
    return callJson({ input, receipt: receipt ?? null }, wasm.settings_usage_receipt_outcome)
  },
  settingsUsageCoverageConflict<T>(input: unknown): T | null {
    return callJson(input, wasm.settings_usage_coverage_conflict)
  },
  settingsUsageUpdateConflict<T>(input: unknown): T | null {
    return callJson(input, wasm.settings_usage_update_conflict)
  },
  settingsUsageAfterCoverage<T>(totals: unknown, coverage: unknown): T {
    return callJson({ totals, coverage: coverage ?? null }, wasm.settings_usage_after_coverage)
  },
  settingsUsageAggregate<T>(current: unknown, next: unknown, previous: unknown): T {
    return callJson({ current: current ?? null, next, previous: previous ?? null }, wasm.settings_usage_aggregate)
  },
  settingsUsageValidTotals(value: unknown): boolean {
    return callJson(value, wasm.settings_usage_valid_totals)
  },
  settingsUsagePositiveAmounts(value: unknown): boolean {
    return callJson(value ?? null, wasm.settings_usage_positive_amounts)
  },
  settingsUsageSnapshotRows<T>(input: unknown): T {
    return callJson(input, wasm.settings_usage_snapshot_rows)
  },
  settingsUsageNewHold<T>(input: unknown): T {
    return callJson(input, wasm.settings_usage_new_hold)
  },
  settingsUsageLegacyHold<T>(input: unknown): T {
    return callJson(input, wasm.settings_usage_legacy_hold)
  },
  objectiveMailboxReceipt<T>(scope: unknown, entry: unknown): T {
    return callJson({ scope, entry }, wasm.objective_mailbox_receipt)
  },
  objectiveMailboxAccess(entry: unknown, now: number): { kind: string } {
    return callJson({ entry: entry ?? null, now }, wasm.objective_mailbox_access)
  },
  objectiveMailboxAccept<T>(input: unknown): T {
    return callJson(input, wasm.objective_mailbox_accept)
  },
  objectiveMailboxDeliverPrecheck<T>(input: unknown): T {
    return callJson(input, wasm.objective_mailbox_deliver_precheck)
  },
  objectiveMailboxDeliverApply<T>(input: unknown): T {
    return callJson(input, wasm.objective_mailbox_deliver_apply)
  },
  objectiveMailboxIncorporate<T>(input: unknown): T {
    return callJson(input, wasm.objective_mailbox_incorporate)
  },
  providerNormalizeRequest<T>(input: unknown): T {
    return isolatedJson(input, local => local.provider_normalize_request)
  },
  providerSerializeReply<T>(input: unknown): T {
    return isolatedJson(input, local => local.provider_serialize_reply)
  },
  usageExecutionTerminal<T>(input: unknown): T | null {
    return callJson(input, wasm.usage_execution_terminal)
  },
  usageReplayPlan<T>(input: unknown): T {
    return callJson(input, wasm.usage_replay_plan)
  },
  usageCursorDecision<T>(input: unknown): T {
    return callJson(input, wasm.usage_cursor_decision)
  },
  usageTerminalProof(input: unknown): boolean {
    return callJson(input, wasm.usage_terminal_proof)
  },
  cleanupUsageReplayPlan<T>(input: unknown): T {
    return callJson(input, wasm.cleanup_usage_replay_plan)
  },
  cleanupUsageExecutionUnsafe(input: unknown): boolean {
    return callJson(input, wasm.cleanup_usage_execution_unsafe) === true
  },
  cleanupUsageError<T>(input: unknown): T {
    return callJson(input, wasm.cleanup_usage_error)
  },
  idleCloseParseMs<T>(input: unknown): T | null {
    return callJson(input, wasm.idle_close_parse_ms)
  },
  idleCloseIneligibleReason(input: unknown): string {
    return callJson(input, wasm.idle_close_ineligible_reason)
  },
  idleCloseDeadline<T>(input: unknown): T {
    return callJson(input, wasm.idle_close_deadline)
  },
}
