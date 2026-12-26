import { secretFieldsBackend } from "./api-secret-fields.js"
import type {
  AgentSelectionJson,
  ChannelResolutionJson,
  MatchingBranchJson,
  ObjectiveEvidenceResultJson,
  PermissionRuleJson,
  RecoveryClassificationJson,
  RecoveryEnvelopeJson,
  RecoveryQueueSummaryJson,
  ReviewEvidenceEnvelopeJson,
  ValueEnvelopeJson,
  PublicationPullJson,
  PublicationRequestParseJson,
  RepositoryIdentityJson,
  ReviewSummaryOutJson,
  TenantAgentRefJson,
  TenantRoleDecisionJson,
  WorkspaceCheckEnvelopeJson,
  SlackFormButtonJson,
  SlackFormParseJson,
  WorkTurnLinkJson,
  WorkspaceRepositoryBindingJson,
  WorkspaceRepositoryBranchReferenceJson,
  WorkspaceRepositoryEnvelopeJson,
  WorkspaceRepositoryImportIdentityJson,
  WorkspaceRepositorySelectionJson,
} from "./types.js"
import {
  BloodRefusalError,
  bool,
  callOut,
  callText,
  encodeText,
  jsonForBlood,
  wasm,
  writeBytes,
  writePair,
  writeText,
} from "./runtime.js"

/** JSON cannot carry own properties whose value is undefined; expectedBaseCommit presence is significant. */
function workspaceRepositoryInput(value: unknown): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.hasOwn(value, "expectedBaseCommit") &&
      (value as Record<string, unknown>).expectedBaseCommit === undefined) {
    return jsonForBlood({ ...(value as Record<string, unknown>), expectedBaseCommit: null })
  }
  return jsonForBlood(value)
}

export const turnsBackend = {
  ...secretFieldsBackend,
  workTurnPath(conversation: string, turnID: string): string | undefined {
    const pair = writePair(conversation, turnID)
    try {
      return callOut((out, outLength) =>
        wasm.work_turn_path(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  workTurnURL(protocol: string, origin: string, conversation: string, turnID: string): string | undefined {
    const protocolPart = encodeText(protocol)
    const originPart = encodeText(origin)
    const conversationPart = encodeText(conversation)
    const turnPart = encodeText(turnID)
    const originOffset = protocolPart.byteLength
    const conversationOffset = originOffset + originPart.byteLength
    const turnOffset = conversationOffset + conversationPart.byteLength
    const joined = new Uint8Array(turnOffset + turnPart.byteLength)
    joined.set(protocolPart, 0)
    joined.set(originPart, originOffset)
    joined.set(conversationPart, conversationOffset)
    joined.set(turnPart, turnOffset)
    const input = writeBytes(joined)
    try {
      return callOut((out, outLength) => wasm.work_turn_url(
        input.pointer, protocolPart.byteLength,
        input.pointer + originOffset, originPart.byteLength,
        input.pointer + conversationOffset, conversationPart.byteLength,
        input.pointer + turnOffset, turnPart.byteLength,
        out, outLength))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  workTurnProtocolValid(protocol: string): boolean {
    const input = writeText(protocol)
    return bool(wasm.work_turn_protocol_valid(input.pointer, input.length))
  },
  readWorkTurnLink(search: string): WorkTurnLinkJson | undefined {
    try {
      const raw = callText((input, length, out, outLength) =>
        wasm.read_work_turn_link(input, length, out, outLength), search)
      return JSON.parse(raw) as WorkTurnLinkJson
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  maxJsonBytes(): number {
    return wasm.max_json_bytes()
  },
  requestBodyLimit(path: string): number {
    const input = writeText(path)
    return wasm.request_body_limit(input.pointer, input.length)
  },
  assessObjectiveEvidence(input: unknown): ObjectiveEvidenceResultJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.assess_objective_evidence(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ObjectiveEvidenceResultJson
  },
  objectiveEvidenceLimitFacts(): number {
    return wasm.objective_evidence_limit_facts()
  },
  objectiveEvidenceLimitHistory(): number {
    return wasm.objective_evidence_limit_history()
  },
  objectiveEvidenceLimitInputs(): number {
    return wasm.objective_evidence_limit_inputs()
  },
  parsePublicationRequest(value: unknown): PublicationRequestParseJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_publication_request(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as PublicationRequestParseJson
  },
  publicationRepositoryIdentity(repository: string): RepositoryIdentityJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.publication_repository_identity(pointer, length, out, outLength), jsonForBlood(repository))
    return JSON.parse(raw) as RepositoryIdentityJson
  },
  matchingBranch(matches: unknown, branch: string): MatchingBranchJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.matching_branch(pointer, length, out, outLength), jsonForBlood({ matches, branch }))
    return JSON.parse(raw) as MatchingBranchJson
  },
  githubPull(input: {
    pull: unknown
    owner: string
    repo: string
    branch: string
    expected?: { commit: string; baseBranch: string }
  }): PublicationPullJson {
    const payload = input.expected === undefined
      ? { pull: input.pull, owner: input.owner, repo: input.repo, branch: input.branch }
      : { pull: input.pull, owner: input.owner, repo: input.repo, branch: input.branch, expected: input.expected }
    const raw = callText((pointer, length, out, outLength) =>
      wasm.github_pull(pointer, length, out, outLength), jsonForBlood(payload))
    return JSON.parse(raw) as PublicationPullJson
  },
  branchStatusOrigin(origin: string): string {
    return callText((pointer, length, out, outLength) =>
      wasm.branch_status_origin(pointer, length, out, outLength), origin)
  },
  validBaseCommit(value: unknown): boolean {
    const encoded = writeText(jsonForBlood(value))
    return bool(wasm.valid_base_commit(encoded.pointer, encoded.length))
  },
  parseWorkspaceRepositoryURL(value: unknown): WorkspaceRepositoryEnvelopeJson<string> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_repository_url(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<string>
  },
  parseWorkspaceBranch(value: unknown): WorkspaceRepositoryEnvelopeJson<string> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_branch(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<string>
  },
  parseWorkspaceRepositorySelection(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositorySelectionJson> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_repository_selection(pointer, length, out, outLength), workspaceRepositoryInput(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<WorkspaceRepositorySelectionJson>
  },
  parseWorkspaceRepositoryBinding(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBindingJson> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_repository_binding(pointer, length, out, outLength), workspaceRepositoryInput(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBindingJson>
  },
  parseWorkspaceRepositoryReceipt(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBindingJson> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_repository_receipt(pointer, length, out, outLength), workspaceRepositoryInput(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBindingJson>
  },
  parseWorkspaceRepositoryImportIdentity(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryImportIdentityJson> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_repository_import_identity(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryImportIdentityJson>
  },
  branchReference(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBranchReferenceJson> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.branch_reference(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBranchReferenceJson>
  },
  sameWorkspaceRepositorySelection(left: unknown, right: unknown): boolean {
    const encoded = writeText(jsonForBlood({ left, right }))
    return bool(wasm.same_workspace_repository_selection(encoded.pointer, encoded.length))
  },
  formatWorkspaceReviewSummary(input: unknown): ReviewSummaryOutJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.format_workspace_review_summary(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ReviewSummaryOutJson
  },
  workspaceReviewSummaryFilename(commit: string): ReviewSummaryOutJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.workspace_review_summary_filename(pointer, length, out, outLength), jsonForBlood(commit))
    return JSON.parse(raw) as ReviewSummaryOutJson
  },
  normalizeSettings<T>(stored: unknown, fallback: T): T {
    const input = stored === undefined || stored === null ? { fallback } : { stored, fallback }
    const raw = callText((pointer, length, out, outLength) =>
      wasm.normalize_settings(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  validateSettings<T>(input: unknown, base: T): { ok: true; value: T } | { ok: false; error: string } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.validate_settings(pointer, length, out, outLength), jsonForBlood({ input, base }))
    return JSON.parse(raw) as { ok: true; value: T } | { ok: false; error: string }
  },
  validSettingsModel(value: unknown, current: unknown): boolean {
    const encoded = writeText(jsonForBlood({ value, current }))
    return bool(wasm.valid_settings_model(encoded.pointer, encoded.length))
  },
  maxPermissionPatterns(): number {
    return wasm.max_permission_patterns()
  },
  maxPatternLength(): number {
    return wasm.max_pattern_length()
  },
  defaultPollSeconds(): number {
    return wasm.default_poll_seconds()
  },
  defaultSettings<T>(env: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.default_settings(pointer, length, out, outLength), jsonForBlood(env))
    return JSON.parse(raw) as T
  },
  defaultAllow(): string[] {
    const raw = callOut((out, outLength) => wasm.default_allow(out, outLength))
    return JSON.parse(raw) as string[]
  },
  defaultAsk(): string[] {
    const raw = callOut((out, outLength) => wasm.default_ask(out, outLength))
    return JSON.parse(raw) as string[]
  },
  defaultDeny(): string[] {
    const raw = callOut((out, outLength) => wasm.default_deny(out, outLength))
    return JSON.parse(raw) as string[]
  },
  catalogSlot(operation: string): string {
    return callText((pointer, length, out, outLength) =>
      wasm.catalog_slot(pointer, length, out, outLength), operation)
  },
  attachConnections(metadata: unknown, credentials: unknown, now: number): unknown {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.attach_connections(pointer, length, out, outLength), jsonForBlood({ metadata, credentials, now }))
    return JSON.parse(raw) as unknown
  },
  cacheReadAllowed(input: unknown): boolean {
    const encoded = writeText(jsonForBlood(input))
    return bool(wasm.cache_read_allowed(encoded.pointer, encoded.length))
  },
  cacheRead(input: unknown): {
    hit: boolean
    asOf: number | null
    payload: unknown
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.cache_read(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as { hit: boolean; asOf: number | null; payload: unknown }
  },
  cacheExpires(asOf: number, credentials: unknown): number {
    const input = writeText(jsonForBlood(credentials))
    return wasm.cache_expires(asOf, input.pointer, input.length)
  },
  cacheRetainMemory(bytes: number): boolean {
    return bool(wasm.cache_retain_memory(bytes))
  },
  cacheRetainStorage(bytes: number): boolean {
    return bool(wasm.cache_retain_storage(bytes))
  },
  liveCacheEntry(input: unknown): {
    cacheable: boolean
    key: string | null
    expires: number | null
    bytes: number | null
    storeMemory: boolean
    storeStorage: boolean
    payload: unknown
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.live_cache_entry(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as {
      cacheable: boolean
      key: string | null
      expires: number | null
      bytes: number | null
      storeMemory: boolean
      storeStorage: boolean
      payload: unknown
    }
  },
  isSecretField(key: string): boolean {
    return callText((pointer, length, out, outLength) =>
      wasm.is_secret_field(pointer, length, out, outLength), key) === "true"
  },
  visibleFields(form: unknown): unknown[] {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.visible_fields(pointer, length, out, outLength), jsonForBlood(form))
    return JSON.parse(raw) as unknown[]
  },
  describeSlackForm(form: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.describe_slack_form(pointer, length, out, outLength), jsonForBlood(form))
  },
  slackAnswerHint(form: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.slack_answer_hint(pointer, length, out, outLength), jsonForBlood(form))
  },
  slackFormButtons(form: unknown, limit: number): SlackFormButtonJson[] {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_form_buttons(pointer, length, out, outLength), jsonForBlood({ form, limit }))
    return JSON.parse(raw) as SlackFormButtonJson[]
  },
  parseSlackFormAnswer(form: unknown, input: string): SlackFormParseJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_slack_form_answer(pointer, length, out, outLength), jsonForBlood({ form, input }))
    return JSON.parse(raw) as SlackFormParseJson
  },
  describeSlackFormAnswer(answers: unknown, fields: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.describe_slack_form_answer(pointer, length, out, outLength), jsonForBlood({ answers, fields }))
  },
  safeCommands(): string[] {
    const raw = callOut((out, outLength) => wasm.safe_commands(out, outLength))
    return JSON.parse(raw) as string[]
  },
  denyCommands(): string[] {
    const raw = callOut((out, outLength) => wasm.deny_commands(out, outLength))
    return JSON.parse(raw) as string[]
  },
  buildPermissionRules(lists: unknown, workspace: string, stateRoot: string): PermissionRuleJson[] {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.build_permission_rules(pointer, length, out, outLength),
    jsonForBlood({ lists, workspace, stateRoot }))
    return JSON.parse(raw) as PermissionRuleJson[]
  },
  reviewEvidenceMarker(input: unknown): ReviewEvidenceEnvelopeJson<string> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.review_evidence_marker(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ReviewEvidenceEnvelopeJson<string>
  },
  parseReviewEvidenceRecord<T>(value: unknown): ReviewEvidenceEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_review_evidence_record(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as ReviewEvidenceEnvelopeJson<T>
  },
  composeReviewEvidence<T>(input: unknown): ReviewEvidenceEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.compose_review_evidence(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ReviewEvidenceEnvelopeJson<T>
  },
  summarizeReviewEvidence<T>(record: unknown): ReviewEvidenceEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.summarize_review_evidence(pointer, length, out, outLength), jsonForBlood(record))
    return JSON.parse(raw) as ReviewEvidenceEnvelopeJson<T>
  },
  formatReviewEvidenceComment(record: unknown): ReviewEvidenceEnvelopeJson<string> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.format_review_evidence_comment(pointer, length, out, outLength), jsonForBlood(record))
    return JSON.parse(raw) as ReviewEvidenceEnvelopeJson<string>
  },
  changedRows(value: unknown): number {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.changed_rows(pointer, length, out, outLength), jsonForBlood(value))
    const parsed = JSON.parse(raw) as { changes: number }
    return parsed.changes
  },
  validTenantId(value: unknown): boolean {
    const encoded = writeText(jsonForBlood(value))
    return bool(wasm.valid_tenant_id(encoded.pointer, encoded.length))
  },
  validAgentRef(agent: unknown): boolean {
    const encoded = writeText(jsonForBlood(agent))
    return bool(wasm.valid_agent_ref(encoded.pointer, encoded.length))
  },
  agentKeyPrefix(agent: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.agent_key_prefix(pointer, length, out, outLength), jsonForBlood(agent))
    return (JSON.parse(raw) as { prefix: string }).prefix
  },
  conversationKey(agent: unknown, legacyKey: string): { ok: boolean; key: string; error: string } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.conversation_key(pointer, length, out, outLength), jsonForBlood({ agent, legacyKey }))
    return JSON.parse(raw) as { ok: boolean; key: string; error: string }
  },
  parseConversationKey(key: unknown): TenantAgentRefJson | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_conversation_key(pointer, length, out, outLength), jsonForBlood(key))
    return (JSON.parse(raw) as { agent: TenantAgentRefJson | null }).agent
  },
  tenantAccountStateKey(agent: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.account_state_key(pointer, length, out, outLength), jsonForBlood(agent))
    return (JSON.parse(raw) as { key: string }).key
  },
  tenancyMode(tenancyPresent: boolean, mode: string | null | undefined): "legacy" | "strict" {
    const tenancyMode = mode === undefined ? null : mode === null ? "" : mode
    const raw = callText((pointer, length, out, outLength) =>
      wasm.tenancy_mode(pointer, length, out, outLength), jsonForBlood({ tenancyPresent, tenancyMode }))
    return (JSON.parse(raw) as { mode: "legacy" | "strict" }).mode
  },
  selectAgents(agents: unknown): AgentSelectionJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.select_agents(pointer, length, out, outLength), jsonForBlood(agents))
    return JSON.parse(raw) as AgentSelectionJson
  },
  resolveChannelAgentDecision(input: unknown): ChannelResolutionJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.resolve_channel_agent_decision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ChannelResolutionJson
  },
  requireTenantRoleDecision(input: unknown): TenantRoleDecisionJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.require_tenant_role_decision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as TenantRoleDecisionJson
  },
  agentRegistryDecision(input: unknown): {
    ok: boolean
    error: string
    agents: TenantAgentRefJson[]
    rejected: number
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.agent_registry_decision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as { ok: boolean; error: string; agents: TenantAgentRefJson[]; rejected: number }
  },
  tenantRoleRank(role: unknown): number | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.tenant_role_rank(pointer, length, out, outLength), jsonForBlood(role))
    return (JSON.parse(raw) as { rank: number | null }).rank
  },
  legacyAccountStateKey(): string {
    return callOut((out, outLength) => wasm.legacy_account_state_key(out, outLength))
  },
  tenantRoleOwnerRank(): number {
    return wasm.tenant_role_owner_rank()
  },
  parseWorkspaceCheckArgv<T>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_check_argv(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<T>
  },
  parseWorkspaceCheckRequest<T>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_check_request(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<T>
  },
  workspaceCheckRequestFrom<T>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.workspace_check_request_from(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<T>
  },
  parseWorkspaceCheckIntent<T>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_check_intent(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<T>
  },
  sameWorkspaceCheckRequest(left: unknown, right: unknown): WorkspaceCheckEnvelopeJson<boolean> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.same_workspace_check_request(pointer, length, out, outLength), jsonForBlood({ left, right }))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<boolean>
  },
  parseWorkspaceCheckLocalReceipt<T>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_workspace_check_local_receipt(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<T>
  },
  workspaceCheckRecord<T>(value: unknown, required: string[], optional: string[]): WorkspaceCheckEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.workspace_check_record(pointer, length, out, outLength), jsonForBlood({ value, required, optional }))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<T>
  },
  workspaceCheckString(value: unknown, pattern: string): WorkspaceCheckEnvelopeJson<string> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.workspace_check_string(pointer, length, out, outLength), jsonForBlood({ value, pattern }))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<string>
  },
  workspaceCheckInteger(value: unknown, max: number): WorkspaceCheckEnvelopeJson<number> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.workspace_check_integer(pointer, length, out, outLength), jsonForBlood({ value, max }))
    return JSON.parse(raw) as WorkspaceCheckEnvelopeJson<number>
  },
  projectQuestions<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.project_questions(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  permissionOptions(action: string, turnID: string | undefined): string[] {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.permission_options(pointer, length, out, outLength),
    jsonForBlood({ action, turnID: turnID === undefined ? null : turnID }))
    return JSON.parse(raw) as string[]
  },
  turnProgress<T>(state: unknown, turn: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_progress(pointer, length, out, outLength), jsonForBlood({ state, turn }))
    return JSON.parse(raw) as T
  },
  conversationProgress<T>(state: unknown, now: number): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.conversation_progress(pointer, length, out, outLength), jsonForBlood({ state, now }))
    return JSON.parse(raw) as T
  },
  turnAttention<T>(state: unknown, turn: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_attention(pointer, length, out, outLength), jsonForBlood({ state, turn }))
    return JSON.parse(raw) as T
  },
  waitCanReturn(turn: unknown): boolean {
    const encoded = writeText(jsonForBlood(turn))
    return bool(wasm.wait_can_return(encoded.pointer, encoded.length))
  },
  workProgressLabels(): Record<string, string> {
    const raw = callOut((out, outLength) => wasm.work_progress_labels(out, outLength))
    return JSON.parse(raw) as Record<string, string>
  },
  admissionFailureGuidances(): Record<string, string> {
    const raw = callOut((out, outLength) => wasm.admission_failure_guidances(out, outLength))
    return JSON.parse(raw) as Record<string, string>
  },
  workAttentionLabels(): Record<string, string> {
    const raw = callOut((out, outLength) => wasm.work_attention_labels(out, outLength))
    return JSON.parse(raw) as Record<string, string>
  },
  isRecoveryAction(value: unknown): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.is_recovery_action(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) === true
  },
  recoveryRequest<T>(value: unknown): RecoveryEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.recovery_request(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as RecoveryEnvelopeJson<T>
  },
  recoveryQueueSummary(state: unknown): RecoveryQueueSummaryJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.recovery_queue_summary(pointer, length, out, outLength), jsonForBlood(state))
    return JSON.parse(raw) as RecoveryQueueSummaryJson
  },
  classifyRecovery(input: unknown): RecoveryClassificationJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.classify_recovery(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as RecoveryClassificationJson
  },
  recoverySnapshotPayload(input: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.recovery_snapshot_payload(pointer, length, out, outLength), jsonForBlood(input))
  },
  recoverySnapshotId(input: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.recovery_snapshot_id(pointer, length, out, outLength), jsonForBlood(input))
  },
  parseCommitRequest<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_commit_request(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  parseRuntimeUpgradePending<T>(value: unknown): ValueEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_runtime_upgrade_pending(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  runtimeUpgradeTimeoutMs(value: unknown): ValueEnvelopeJson<number> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.runtime_upgrade_timeout_ms(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as ValueEnvelopeJson<number>
  },
  verifyRestoredRuntimeUpgrade<T>(input: unknown): ValueEnvelopeJson<T> {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.verify_restored_runtime_upgrade(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ValueEnvelopeJson<T>
  },
  runtimeUpgradeRestoreError(aborted: boolean, ownError: string | null): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.runtime_upgrade_restore_error(pointer, length, out, outLength), jsonForBlood({ aborted, ownError }))
    const parsed = JSON.parse(raw) as ValueEnvelopeJson<string>
    return parsed.value ?? ""
  },
  turnRetentionCount(): number {
    return wasm.turn_retention_count()
  },
  turnRetentionMs(): number {
    return wasm.turn_retention_ms()
  },
  turnKeyWindowMs(): number {
    return wasm.turn_key_window_ms()
  },
  turnKeyLimit(): number {
    return wasm.turn_key_limit()
  },
  terminalTurnStates(): string[] {
    const raw = callOut((out, outLength) => wasm.terminal_turn_states(out, outLength))
    return JSON.parse(raw) as string[]
  },
  isTerminalTurn(state: unknown): boolean {
    const input = writeText(jsonForBlood(state))
    return bool(wasm.is_terminal_turn(input.pointer, input.length))
  },
  hasVerifiedStop(turn: unknown): boolean {
    const input = writeText(jsonForBlood(turn))
    return bool(wasm.has_verified_stop(input.pointer, input.length))
  },
  turnDigestBody(input: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.turn_digest_body(pointer, length, out, outLength), jsonForBlood(input))
  },
  newTurn<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.new_turn(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  retainTurns<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.retain_turns(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  publicTurn<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.public_turn(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  waitingKey<T>(input: unknown): T | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.waiting_key(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  admitTurn<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.admit_turn(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  isFreshTurnState(state: unknown): boolean {
    const input = writeText(jsonForBlood(state))
    return bool(wasm.is_fresh_turn_state(input.pointer, input.length))
  },
  existingTurnKey<T>(input: unknown): T | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.existing_turn_key(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  reconcileLostQueueTurn<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.reconcile_lost_queue_turn(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  abandonedTurn<T>(input: unknown): T | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.abandoned_turn(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  transitionedTurn<T>(
    state: unknown,
    id: string,
    patch: Record<string, unknown>,
  ): T | null {
    const defined: Record<string, unknown> = {}
    const unset: string[] = []
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) unset.push(key)
      else defined[key] = value
    }
    const raw = callText((pointer, length, out, outLength) =>
      wasm.transitioned_turn(pointer, length, out, outLength), jsonForBlood({ state, id, patch: defined, unset }))
    return JSON.parse(raw) as T | null
  },
  turnById<T>(input: unknown): T | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_by_id(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  claimedQueuedRevision<T>(input: unknown): T | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.claimed_queued_revision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  blockedQueuedRevision<T>(input: unknown): T | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.blocked_queued_revision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  cancelWaitingTurns<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.cancel_waiting_turns(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  hasInterruptionEvidence(input: unknown): boolean {
    const encoded = writeText(jsonForBlood(input))
    return bool(wasm.has_interruption_evidence(encoded.pointer, encoded.length))
  },
  dispatchConversationTurn<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.dispatch_conversation_turn(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  withoutQueueEntry<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.without_queue_entry(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  turnListTurns<T>(state: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_list_turns(pointer, length, out, outLength), jsonForBlood(state))
    return JSON.parse(raw) as T
  },
  turnListView<T>(state: unknown, now: number): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_list_view(pointer, length, now, out, outLength), jsonForBlood(state))
    return JSON.parse(raw) as T
  },
  sameRun(left: unknown, right: unknown): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.same_run(pointer, length, out, outLength), jsonForBlood({ left, right }))
    return JSON.parse(raw) === true
  },
  branchTargets<T>(grant: unknown): { ok: boolean; error: string; value: T | null } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.branch_targets(pointer, length, out, outLength), jsonForBlood(grant))
    return JSON.parse(raw) as { ok: boolean; error: string; value: T | null }
  },
  branchScope<T>(grant: unknown): { ok: boolean; error: string; value: T | null } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.branch_scope(pointer, length, out, outLength), jsonForBlood(grant))
    return JSON.parse(raw) as { ok: boolean; error: string; value: T | null }
  },
  branchBearerToken(authorization: string | null): string | null {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.branch_bearer_token(pointer, length, out, outLength), jsonForBlood(authorization))
    return (JSON.parse(raw) as { token: string | null }).token
  },
  branchTokenAllowed(authorization: string | null, apiToken: string | null, mcpToken: string | null): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.branch_token_allowed(pointer, length, out, outLength),
    jsonForBlood({ authorization, apiToken, mcpToken }))
    return JSON.parse(raw) === true
  },
  conversationSessionParseModelRef<T>(input: unknown): T | null {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_parse_model_ref(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T | null
  },
  conversationSessionModelPlan<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_model_plan(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  conversationSessionModelMatches(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_model_matches(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  conversationSessionModelListed(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_model_listed(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  conversationSessionTitle<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_title(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  conversationSessionNotFound(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_not_found(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  conversationSessionBaseline<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_baseline(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  conversationSessionRetentionOk(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_retention_ok(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  conversationSessionReset<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.conversation_session_reset(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
}
