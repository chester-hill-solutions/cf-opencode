import { workspaceCheckGraph } from "./api-snapshot-graph.js"
import { transactionalEmail } from "./api-auth-email.js"
import type {
  AllowedFromJson,
  CheckedTextJson,
  CompareRetainedJson,
  ComparisonProfileJson,
  DecisionResultJson,
  FeedbackReportJson,
  ImageModelCheckJson,
  JobDescriptorJson,
  JobPayloadJson,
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
  workspaceCheckGraph,
  workspacePatchMaxBytes(): number {
    return wasm.workspace_patch_max_bytes()
  },
  workspacePatchHeaderMaxBytes(): number {
    return wasm.workspace_patch_header_max_bytes()
  },
  parseWorkspacePatchRevision(base: unknown, commit: unknown, tree: unknown): PatchRevisionJson | undefined {
    try {
      const raw = callText((pointer, length, out, outLength) =>
        wasm.parse_workspace_patch_revision(pointer, length, out, outLength),
      jsonForBlood([base, commit, tree]))
      return JSON.parse(raw) as PatchRevisionJson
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
    return JSON.parse(callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_profile(pointer, length, out, outLength), jsonForBlood(value))) as WorkspaceProfileParseJson
  },
  parseWorkspaceDiscardRecord(value: unknown): WorkspaceDiscardParseJson {
    return JSON.parse(callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_discard_record(pointer, length, out, outLength), jsonForBlood(value))) as WorkspaceDiscardParseJson
  },
  parseWorkspaceDiscardAlias(value: unknown): WorkspaceDiscardAliasParseJson {
    return JSON.parse(callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_discard_alias(pointer, length, out, outLength), jsonForBlood(value))) as WorkspaceDiscardAliasParseJson
  },
  parseWorkspaceControlEvent(value: unknown): WorkspaceControlEventParseJson {
    return JSON.parse(callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_control_event(pointer, length, out, outLength), jsonForBlood(value))) as WorkspaceControlEventParseJson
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
  feedbackReport(value: unknown): FeedbackReportJson {
    const raw = callText((p, l, o, ol) => wasm.feedback_report(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as FeedbackReportJson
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
    const raw = callText((p, l, o, ol) => wasm.parse_system_one(p, l, o, ol), jsonForBlood(body))
    return JSON.parse(raw) as DecisionResultJson
  },
  memoryVerdict(result: unknown): MemoryVerdictJson {
    const raw = callText((p, l, o, ol) => wasm.memory_verdict(p, l, o, ol), jsonForBlood(result))
    return JSON.parse(raw) as MemoryVerdictJson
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
    const input = jsonForBlood({ selected: selected === undefined ? null : selected, models: models === undefined ? null : models })
    const raw = callText((p, l, o, ol) => wasm.check_slack_image_model(p, l, o, ol), input)
    return JSON.parse(raw) as ImageModelCheckJson
  },
  formatSlackImageModelSuggestions(models: unknown): string {
    return callText((p, l, o, ol) => wasm.format_slack_image_model_suggestions(p, l, o, ol), jsonForBlood(models))
  },
  jobDescriptor(kind: string): JobDescriptorJson | undefined {
    try {
      const raw = callText((p, l, o, ol) => wasm.job_descriptor(p, l, o, ol), kind)
      return JSON.parse(raw) as JobDescriptorJson
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  jobKindForFunction(fnName: string): string | undefined {
    try {
      return callText((p, l, o, ol) => wasm.job_kind_for_function(p, l, o, ol), fnName)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  parseJobPayload(value: unknown): JobPayloadJson {
    const raw = callText((p, l, o, ol) => wasm.parse_job_payload(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as JobPayloadJson
  },
  sameJobOwner(left: unknown, right: unknown): boolean {
    const input = writeText(jsonForBlood([left, right]))
    return bool(wasm.same_job_owner(input.pointer, input.length))
  },
  coalescedJobTime(prior: unknown, next: unknown, now: number): number {
    const input = writeText(jsonForBlood({ prior: prior === undefined ? null : prior, next, now }))
    return wasm.coalesced_job_time(input.pointer, input.length)
  },
  clientKey(direct: string, real: string, forwarded: string): string {
    const triple = writeTriple(direct, real, forwarded)
    return callOut((out, outLength) => wasm.rate_limit_client_key(
      triple.firstPointer, triple.firstLength,
      triple.secondPointer, triple.secondLength,
      triple.thirdPointer, triple.thirdLength,
      out, outLength))
  },
  parseThreadRequest(input: unknown): ThreadRequestJson {
    const raw = callText((p, l, o, ol) => wasm.parse_thread_request(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as ThreadRequestJson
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
    return JSON.parse(callText((p, l, o, ol) => wasm.comparison_profile(p, l, o, ol),
      jsonForBlood(execution))) as ComparisonProfileJson
  },
  compareRetainedChecks(rows: unknown, baseCommit: string, head: unknown): CompareRetainedJson {
    const raw = callText((p, l, o, ol) => wasm.compare_retained_checks(p, l, o, ol),
      jsonForBlood({ rows, baseCommit, head }))
    return JSON.parse(raw) as CompareRetainedJson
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
    const raw = callText((p, l, o, ol) => wasm.memory_scope_user(p, l, o, ol),
      jsonForBlood({ scope, user: user === undefined ? null : user }))
    return JSON.parse(raw) as ScopeUserJson
  },
  memoryUsage(input: unknown): MemoryUsageOutJson {
    const raw = callText((p, l, o, ol) => wasm.memory_usage(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as MemoryUsageOutJson
  },
  memoryRender(input: unknown): string {
    return callText((p, l, o, ol) => wasm.memory_render(p, l, o, ol), jsonForBlood(input))
  },
  memoryAddCheck(input: unknown): MemoryCheckOutJson {
    const raw = callText((p, l, o, ol) => wasm.memory_add_check(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as MemoryCheckOutJson
  },
  memoryParseAction(body: unknown): MemoryActionJson {
    const raw = callText((p, l, o, ol) => wasm.memory_parse_action(p, l, o, ol), jsonForBlood(body))
    return JSON.parse(raw) as MemoryActionJson
  },
  parseWorkspaceRevision(value: unknown): WorkspaceRevisionResultJson {
    const raw = callText((p, l, o, ol) => wasm.parse_workspace_revision(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceRevisionResultJson
  },
  parseWorkspaceReviewChanges(value: unknown, expected: unknown): ReviewChangesResultJson {
    const raw = callText((p, l, o, ol) => wasm.parse_workspace_review_changes(p, l, o, ol),
      jsonForBlood({ value, expected }))
    return JSON.parse(raw) as ReviewChangesResultJson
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
  parseWorkspaceCheckCollectorClaimRequest<T>(value: unknown): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_check_collector_claim_request(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  parseWorkspaceCheckCollectorClaim<T>(value: unknown): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_check_collector_claim(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  parseWorkspaceCheckCollectorCompletion<T>(value: unknown): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_check_collector_completion(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  parseWorkspaceCheckExecution<T>(value: unknown): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_check_execution(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  workspaceCheckTreeEntries<T>(dataBase64: string, oidLength: number): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_check_tree_entries(p, l, o, ol), jsonForBlood({ dataBase64, oidLength }))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  parseWorkspaceCheckSnapshotHeader<T>(value: unknown): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_check_snapshot_header(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  verifyWorkspaceCheckSnapshot<T>(input: unknown): WorkspaceCheckResultJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.verify_workspace_check_snapshot(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as WorkspaceCheckResultJson<T>
  },
  workspaceProjectSetupInventory<T>(packages: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_project_setup_inventory(p, l, o, ol), jsonForBlood(packages))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  sameProjectSetupInventory(left: unknown, right: unknown): boolean {
    const encoded = writeText(jsonForBlood({ left: left ?? null, right }))
    return bool(wasm.same_project_setup_inventory(encoded.pointer, encoded.length))
  },
  parseWorkspaceProjectSetupApproval<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_project_setup_approval(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  workspaceProjectSetupApprovalSha256Input(value: unknown): ValueEnvelopeJson<string> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_project_setup_approval_sha256_input(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<string>
  },
  workspaceProjectSetupArgv<T>(approvalSHA256: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_project_setup_argv(p, l, o, ol), jsonForBlood(approvalSHA256))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  isWorkspaceProjectSetupArgv(argv: unknown): boolean {
    const encoded = writeText(jsonForBlood(argv))
    return wasm.is_workspace_project_setup_argv(encoded.pointer, encoded.length) === 1
  },
  parseWorkspaceProjectSetupWorkReceipt<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_project_setup_work_receipt(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  parseWorkspaceProjectSetupReport<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_project_setup_report(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  workspaceProjectSetupReportSha256Input(value: unknown): ValueEnvelopeJson<string> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_project_setup_report_sha256_input(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<string>
  },
  workspaceProjectSetupReview<T>(input: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_project_setup_review(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  workspaceOfflineSetupEvidence<T>(input: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_offline_setup_evidence(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  workspaceOfflineFileGate(...fact:
    | [stage: "count", count: number]
    | [stage: "encoded", isString: boolean, length: number]
    | [stage: "regular" | "symlink" | "canonical" | "pinned", yes: boolean]
  ): boolean {
    const [stage, value, length] = fact
    if (stage === "count") return wasm.workspace_offline_file_gate(offlineFileStages.count, false, typeof value === "number" ? value : NaN) === 1
    return wasm.workspace_offline_file_gate(offlineFileStages[stage], value, length ?? 0) === 1
  },
  isWorkspaceOfflineSetup(argv: unknown): boolean {
    const encoded = writeText(jsonForBlood(argv))
    return wasm.is_workspace_offline_setup(encoded.pointer, encoded.length) === 1
  },
  parseWorkspaceOfflineSetupReport<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_offline_setup_report(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  workspaceOfflineSetupReportSha256Input(value: unknown): ValueEnvelopeJson<string> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_offline_setup_report_sha256_input(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<string>
  },
  parseWorkspaceOfflineSetupReportAck<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_offline_setup_report_ack(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  parseWorkspaceOfflineSetupRecord<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.parse_workspace_offline_setup_record(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  workspaceOfflineSetupReview<T>(input: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.workspace_offline_setup_review(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  parseGitHubReviewProviderConfig<T>(raw: unknown): T | null {
    const rawText = callText((p, l, o, ol) =>
      wasm.parse_github_review_provider_config(p, l, o, ol), jsonForBlood(raw))
    return JSON.parse(rawText) as T | null
  },
  githubReviewReserveCost(config: unknown): number {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_reserve_cost(p, l, o, ol), jsonForBlood(config))
    return JSON.parse(raw) as number
  },
  githubReviewUsageCost<T>(config: unknown, usage: unknown): ValueEnvelopeJson<T> {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_usage_cost(p, l, o, ol), jsonForBlood({ config, usage }))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  githubReviewValidDate(date: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_valid_date(p, l, o, ol), jsonForBlood(date))
    return JSON.parse(raw) as boolean
  },
  githubReviewValidUsageAmounts(amounts: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_valid_usage_amounts(p, l, o, ol), jsonForBlood(amounts))
    return JSON.parse(raw) as boolean
  },
  githubReviewUsageAcknowledged(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_usage_acknowledged(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as boolean
  },
  githubReviewReleaseAcknowledged(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_release_acknowledged(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as boolean
  },
  githubReviewReserveResponse<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.github_review_reserve_response(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsReservationRetirementKey(input: unknown): string {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_reservation_retirement_key(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as string
  },
  settingsLegacyUsageOwner(key: unknown): string | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_legacy_usage_owner(p, l, o, ol), jsonForBlood(key))
    return JSON.parse(raw) as string | null
  },
  settingsIsStoredUsageDate(value: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_is_stored_usage_date(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as boolean
  },
  settingsPositiveUsageAmount(value: unknown): number {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_positive_usage_amount(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as number
  },
  settingsUsageHasPositiveAmounts(value: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_has_positive_amounts(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as boolean
  },
  settingsParseReserveInput<T>(value: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_parse_reserve_input(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as T | null
  },
  settingsParseReleaseInput<T>(value: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_parse_release_input(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as T | null
  },
  settingsReservePrior<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_reserve_prior(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsReserveRows<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_reserve_rows(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsReserveFinal<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_reserve_final(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsReleaseDecision<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_release_decision(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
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
    const raw = callText((p, l, o, ol) =>
      wasm.objective_authority_reason(p, l, o, ol), jsonForBlood(frozen))
    return JSON.parse(raw) as T | null
  },
  objectiveBudgetReason<T>(frozen: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_budget_reason(p, l, o, ol), jsonForBlood(frozen))
    return JSON.parse(raw) as T | null
  },
  objectiveDecision<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_decision(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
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
    const raw = callText((p, l, o, ol) =>
      wasm.agent_name_quota_view(p, l, o, ol), jsonForBlood(stored))
    return JSON.parse(raw) as T
  },
  agentNameQuotaMutate<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.agent_name_quota_mutate(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  jobFailureReason(message: string): string {
    return callText((p, l, o, ol) =>
      wasm.job_failure_reason(p, l, o, ol), jsonForBlood(message))
  },
  schedulerObservationRetry(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.scheduler_observation_retry(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as boolean
  },
  schedulerOwnedWork<T>(state: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.scheduler_owned_work(p, l, o, ol), jsonForBlood(state))
    return JSON.parse(raw) as T
  },
  schedulerNeedsObservation(state: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.scheduler_needs_observation(p, l, o, ol), jsonForBlood(state))
    return JSON.parse(raw) as boolean
  },
  schedulerObservationHasWork(state: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.scheduler_observation_has_work(p, l, o, ol), jsonForBlood(state))
    return JSON.parse(raw) as boolean
  },
  settingsUsageValidDate(value: unknown, today: string, cutoff: string): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_valid_date(p, l, o, ol), jsonForBlood({ value, today, cutoff }))
    return JSON.parse(raw) as boolean
  },
  settingsUsageHighWater<T>(current: unknown, next: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_high_water(p, l, o, ol), jsonForBlood({ current: current ?? null, next }))
    return JSON.parse(raw) as T
  },
  settingsUsageReceiptKey(conversationID: string): string {
    return callText((p, l, o, ol) =>
      wasm.settings_usage_receipt_key(p, l, o, ol), jsonForBlood(conversationID))
  },
  settingsUsageActualKey<T>(key: string): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_actual_key(p, l, o, ol), jsonForBlood(key))
    return JSON.parse(raw) as T | null
  },
  settingsUsageKeys<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_keys(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsUsageReceiptOutcome<T>(input: unknown, receipt: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_receipt_outcome(p, l, o, ol),
    jsonForBlood({ input, receipt: receipt ?? null }))
    return JSON.parse(raw) as T | null
  },
  settingsUsageCoverageConflict<T>(input: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_coverage_conflict(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  settingsUsageUpdateConflict<T>(input: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_update_conflict(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  settingsUsageAfterCoverage<T>(totals: unknown, coverage: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_after_coverage(p, l, o, ol),
    jsonForBlood({ totals, coverage: coverage ?? null }))
    return JSON.parse(raw) as T
  },
  settingsUsageAggregate<T>(current: unknown, next: unknown, previous: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_aggregate(p, l, o, ol),
    jsonForBlood({ current: current ?? null, next, previous: previous ?? null }))
    return JSON.parse(raw) as T
  },
  settingsUsageValidTotals(value: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_valid_totals(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as boolean
  },
  settingsUsagePositiveAmounts(value: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_positive_amounts(p, l, o, ol), jsonForBlood(value ?? null))
    return JSON.parse(raw) as boolean
  },
  settingsUsageSnapshotRows<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_snapshot_rows(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsUsageNewHold<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_new_hold(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  settingsUsageLegacyHold<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.settings_usage_legacy_hold(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  objectiveMailboxReceipt<T>(scope: unknown, entry: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_mailbox_receipt(p, l, o, ol), jsonForBlood({ scope, entry }))
    return JSON.parse(raw) as T
  },
  objectiveMailboxAccess(entry: unknown, now: number): { kind: string } {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_mailbox_access(p, l, o, ol), jsonForBlood({ entry: entry ?? null, now }))
    return JSON.parse(raw) as { kind: string }
  },
  objectiveMailboxAccept<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_mailbox_accept(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  objectiveMailboxDeliverPrecheck<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_mailbox_deliver_precheck(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  objectiveMailboxDeliverApply<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_mailbox_deliver_apply(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  objectiveMailboxIncorporate<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.objective_mailbox_incorporate(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  providerNormalizeRequest<T>(input: unknown): T {
    return isolatedJson(input, local => local.provider_normalize_request)
  },
  providerSerializeReply<T>(input: unknown): T {
    return isolatedJson(input, local => local.provider_serialize_reply)
  },
  usageExecutionTerminal<T>(input: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.usage_execution_terminal(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  usageReplayPlan<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.usage_replay_plan(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  usageCursorDecision<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.usage_cursor_decision(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  usageTerminalProof(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.usage_terminal_proof(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as boolean
  },
  cleanupUsageReplayPlan<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.cleanup_usage_replay_plan(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  cleanupUsageExecutionUnsafe(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.cleanup_usage_execution_unsafe(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  cleanupUsageError<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.cleanup_usage_error(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  idleCloseParseMs<T>(input: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.idle_close_parse_ms(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  idleCloseIneligibleReason(input: unknown): string {
    const raw = callText((p, l, o, ol) =>
      wasm.idle_close_ineligible_reason(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as string
  },
  idleCloseDeadline<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.idle_close_deadline(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
}

const offlineFileStages = { count: 0, regular: 1, symlink: 2, encoded: 3, canonical: 4, pinned: 5 } as const
