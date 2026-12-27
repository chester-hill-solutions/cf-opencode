import { maxJsonBytes, requestBodyLimit } from "./api-request-body.js"
import { workspaceCheckContract } from "./api-workspace-checks.js"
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
  callJson,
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
function workspaceRepositoryInput(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.hasOwn(value, "expectedBaseCommit") &&
      (value as Record<string, unknown>).expectedBaseCommit === undefined) {
    return { ...(value as Record<string, unknown>), expectedBaseCommit: null }
  }
  return value
}

function validTenantId(value: unknown): boolean {
  if (typeof value !== "string") return false
  const encoded = writeText(jsonForBlood(value))
  return bool(wasm.valid_tenant_id(encoded.pointer, encoded.length))
}

// Short-circuit before reading agentID. Never serialize the caller's object.
function agentInput(value: unknown): TenantAgentRefJson | null {
  if (!value) return null
  const agent = value as { tenantID?: unknown; agentID?: unknown }
  const tenantID = agent.tenantID
  if (typeof tenantID !== "string" || !validTenantId(tenantID)) return null
  const agentID = agent.agentID
  return typeof agentID === "string" ? { tenantID, agentID } : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

// The channel decision distinguishes missing IDs from truthy but unsafe IDs.
function bindingId(value: unknown): string | boolean {
  return typeof value === "string" ? value : Boolean(value)
}

function agentListInput(agents: unknown) {
  return Array.isArray(agents) ? Array.from(agents, agentInput) : null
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
  maxJsonBytes,
  requestBodyLimit,
  assessObjectiveEvidence(input: unknown): ObjectiveEvidenceResultJson {
    return callJson(input, wasm.assess_objective_evidence)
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
    return callJson(value, wasm.parse_publication_request)
  },
  publicationRepositoryIdentity(repository: string): RepositoryIdentityJson {
    return callJson(repository, wasm.publication_repository_identity)
  },
  matchingBranch(matches: unknown, branch: string): MatchingBranchJson {
    return callJson({ matches, branch }, wasm.matching_branch)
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
    return callJson(payload, wasm.github_pull)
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
    return callJson(value, wasm.parse_workspace_repository_url)
  },
  parseWorkspaceBranch(value: unknown): WorkspaceRepositoryEnvelopeJson<string> {
    return callJson(value, wasm.parse_workspace_branch)
  },
  parseWorkspaceRepositorySelection(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositorySelectionJson> {
    return callJson(workspaceRepositoryInput(value), wasm.parse_workspace_repository_selection)
  },
  parseWorkspaceRepositoryBinding(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBindingJson> {
    return callJson(workspaceRepositoryInput(value), wasm.parse_workspace_repository_binding)
  },
  parseWorkspaceRepositoryReceipt(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBindingJson> {
    return callJson(workspaceRepositoryInput(value), wasm.parse_workspace_repository_receipt)
  },
  parseWorkspaceRepositoryImportIdentity(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryImportIdentityJson> {
    return callJson(value, wasm.parse_workspace_repository_import_identity)
  },
  branchReference(value: unknown): WorkspaceRepositoryEnvelopeJson<WorkspaceRepositoryBranchReferenceJson> {
    return callJson(value, wasm.branch_reference)
  },
  sameWorkspaceRepositorySelection(left: unknown, right: unknown): boolean {
    const encoded = writeText(jsonForBlood({ left, right }))
    return bool(wasm.same_workspace_repository_selection(encoded.pointer, encoded.length))
  },
  formatWorkspaceReviewSummary(input: unknown): ReviewSummaryOutJson {
    return callJson(input, wasm.format_workspace_review_summary)
  },
  workspaceReviewSummaryFilename(commit: string): ReviewSummaryOutJson {
    return callJson(commit, wasm.workspace_review_summary_filename)
  },
  normalizeSettings<T>(stored: unknown, fallback: T): T {
    const input = stored === undefined || stored === null ? { fallback } : { stored, fallback }
    return callJson(input, wasm.normalize_settings)
  },
  validateSettings<T>(input: unknown, base: T): { ok: true; value: T } | { ok: false; error: string } {
    return callJson({ input, base }, wasm.validate_settings)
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
    return callJson(env, wasm.default_settings)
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
    return callJson({ metadata, credentials, now }, wasm.attach_connections)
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
    return callJson(input, wasm.cache_read)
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
    return callJson(input, wasm.live_cache_entry)
  },
  isSecretField(key: string): boolean {
    return callText((pointer, length, out, outLength) =>
      wasm.is_secret_field(pointer, length, out, outLength), key) === "true"
  },
  visibleFields(form: unknown): unknown[] {
    return callJson(form, wasm.visible_fields)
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
    return callJson({ form, limit }, wasm.slack_form_buttons)
  },
  parseSlackFormAnswer(form: unknown, input: string): SlackFormParseJson {
    return callJson({ form, input }, wasm.parse_slack_form_answer)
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
    return callJson({ lists, workspace, stateRoot }, wasm.build_permission_rules)
  },
  reviewEvidenceMarker(input: unknown): ReviewEvidenceEnvelopeJson<string> {
    return callJson(input, wasm.review_evidence_marker)
  },
  parseReviewEvidenceRecord<T>(value: unknown): ReviewEvidenceEnvelopeJson<T> {
    return callJson(value, wasm.parse_review_evidence_record)
  },
  composeReviewEvidence<T>(input: unknown): ReviewEvidenceEnvelopeJson<T> {
    return callJson(input, wasm.compose_review_evidence)
  },
  summarizeReviewEvidence<T>(record: unknown): ReviewEvidenceEnvelopeJson<T> {
    return callJson(record, wasm.summarize_review_evidence)
  },
  formatReviewEvidenceComment(record: unknown): ReviewEvidenceEnvelopeJson<string> {
    return callJson(record, wasm.format_review_evidence_comment)
  },
  changedRows(value: unknown): number {
    const changes = (value as { meta?: { changes?: unknown } } | null)?.meta?.changes
    // Only integer row counts round-trip reliably through the numeric ABI.
    if (typeof changes === "number" && (!Number.isSafeInteger(changes) || Object.is(changes, -0))) return changes
    const meta = { changes: typeof changes === "number" ? changes : null }
    return callJson<{ changes: number }>({ meta }, wasm.changed_rows).changes
  },
  validTenantId,
  validAgentRef(agent: unknown): boolean {
    const encoded = writeText(jsonForBlood(agentInput(agent)))
    return bool(wasm.valid_agent_ref(encoded.pointer, encoded.length))
  },
  agentKeyPrefix(agent: TenantAgentRefJson): string {
    // Prefix formatting accepts unvalidated IDs and uses template-string coercion.
    const fields = { tenantID: `${agent.tenantID}`, agentID: `${agent.agentID}` }
    // UTF-8 would replace unmatched UTF-16 surrogate code units.
    if (/[\uD800-\uDFFF]/u.test(fields.tenantID) || /[\uD800-\uDFFF]/u.test(fields.agentID)) {
      return `tenant:${fields.tenantID}:agent:${fields.agentID}:`
    }
    return callJson<{ prefix: string }>(fields, wasm.agent_key_prefix).prefix
  },
  conversationKey(agent: unknown, legacyKey: string): { ok: boolean; key: string; error: string } {
    const fields = agentInput(agent)
    // Keep the opaque JS suffix out of the UTF-8 ABI, even for malformed UTF-16.
    const result = callJson<{ ok: boolean; key: string; error: string }>({ agent: fields, legacyKey: "" }, wasm.conversation_key)
    if (result.ok) result.key += `${legacyKey}`
    return result
  },
  parseConversationKey(key: unknown): TenantAgentRefJson | null {
    return callJson<{ agent: TenantAgentRefJson | null }>(stringOrNull(key), wasm.parse_conversation_key).agent
  },
  tenantAccountStateKey(agent: unknown): string {
    return callJson<{ key: string }>(agentInput(agent), wasm.account_state_key).key
  },
  tenancyMode(tenancyPresent: boolean, mode: string | null | undefined): "legacy" | "strict" {
    const tenancyMode = mode === undefined ? null : stringOrNull(mode) ?? ""
    return callJson<{ mode: "legacy" | "strict" }>({ tenancyPresent, tenancyMode }, wasm.tenancy_mode).mode
  },
  selectAgents(agents: unknown): AgentSelectionJson {
    return callJson(agentListInput(agents), wasm.select_agents)
  },
  resolveChannelAgentDecision(input: {
    tenancyPresent: boolean
    tenancyMode?: string
    teamId?: string
    channelId?: string
    row?: { agent_id: unknown; tenant_id: unknown } | null
  }): ChannelResolutionJson {
    const tenancyPresent = Boolean(input.tenancyPresent)
    const teamId = tenancyPresent ? stringOrNull(input.teamId) : null
    const channelId = teamId ? stringOrNull(input.channelId) : null
    const row = channelId ? input.row : null
    const agent_id = row && bindingId(row.agent_id)
    return callJson({
      tenancyPresent, tenancyMode: tenancyPresent ? null : stringOrNull(input.tenancyMode), teamId, channelId,
      row: row ? { agent_id, tenant_id: agent_id && bindingId(row.tenant_id) } : null,
    }, wasm.resolve_channel_agent_decision)
  },
  requireTenantRoleDecision(input: {
    tenantID: string
    tenancyPresent: boolean
    dbUnavailable: boolean
    row: { owner_user_id: string | null } | null
    actor: { kind: string; userID?: string }
    requiredRole: string
  }): TenantRoleDecisionJson {
    const tenantID = stringOrNull(input.tenantID)
    const tenancyPresent = validTenantId(tenantID) && Boolean(input.tenancyPresent)
    const dbUnavailable = tenancyPresent && Boolean(input.dbUnavailable)
    const actor = tenancyPresent && !dbUnavailable ? input.actor : null
    const row = actor ? input.row : null
    const kind = stringOrNull(actor?.kind)
    const facts = { tenantID, tenancyPresent, dbUnavailable, actor: { kind }, row: Boolean(row) }
    if (!row || kind === "bearer") return callJson(facts, wasm.require_tenant_role_decision)
    return callJson({
      ...facts,
      row: { owner_user_id: stringOrNull(row.owner_user_id) },
      actor: { kind, userID: stringOrNull(actor?.userID) },
      requiredRole: stringOrNull(input.requiredRole),
    }, wasm.require_tenant_role_decision)
  },
  agentRegistryDecision(input: { tenancyPresent: boolean; tenancyMode?: string; agents?: unknown }): {
    ok: boolean
    error: string
    agents: TenantAgentRefJson[]
    rejected: number
  } {
    const tenancyPresent = Boolean(input.tenancyPresent)
    return callJson({
      tenancyPresent, tenancyMode: tenancyPresent ? null : stringOrNull(input.tenancyMode),
      agents: tenancyPresent ? agentListInput(input.agents) : null,
    }, wasm.agent_registry_decision)
  },
  tenantRoleRank(role: unknown): number | null {
    return callJson<{ rank: number | null }>(stringOrNull(role), wasm.tenant_role_rank).rank
  },
  legacyAccountStateKey(): string {
    return callOut((out, outLength) => wasm.legacy_account_state_key(out, outLength))
  },
  tenantRoleOwnerRank(): number {
    return wasm.tenant_role_owner_rank()
  },
  ...workspaceCheckContract,
  projectQuestions<T>(input: unknown): T {
    return callJson(input, wasm.project_questions)
  },
  permissionOptions(action: string, turnID: string | undefined): string[] {
    return callJson({ action, turnID: turnID === undefined ? null : turnID }, wasm.permission_options)
  },
  turnProgress<T>(state: unknown, turn: unknown): T {
    return callJson({ state, turn }, wasm.turn_progress)
  },
  conversationProgress<T>(state: unknown, now: number): T {
    return callJson({ state, now }, wasm.conversation_progress)
  },
  turnAttention<T>(state: unknown, turn: unknown): T {
    return callJson({ state, turn }, wasm.turn_attention)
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
    return callJson(value, wasm.is_recovery_action) === true
  },
  recoveryRequest<T>(value: unknown): RecoveryEnvelopeJson<T> {
    return callJson(value, wasm.recovery_request)
  },
  recoveryQueueSummary(state: unknown): RecoveryQueueSummaryJson {
    return callJson(state, wasm.recovery_queue_summary)
  },
  classifyRecovery(input: unknown): RecoveryClassificationJson {
    return callJson(input, wasm.classify_recovery)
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
    return callJson(value, wasm.parse_commit_request)
  },
  parseRuntimeUpgradePending<T>(value: unknown): ValueEnvelopeJson<T> {
    return callJson(value, wasm.parse_runtime_upgrade_pending)
  },
  runtimeUpgradeTimeoutMs(value: unknown): ValueEnvelopeJson<number> {
    return callJson(value, wasm.runtime_upgrade_timeout_ms)
  },
  verifyRestoredRuntimeUpgrade<T>(input: unknown): ValueEnvelopeJson<T> {
    return callJson(input, wasm.verify_restored_runtime_upgrade)
  },
  runtimeUpgradeRestoreError(aborted: boolean, ownError: string | null): string {
    const parsed = callJson<ValueEnvelopeJson<string>>({ aborted, ownError }, wasm.runtime_upgrade_restore_error)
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
    return callJson(input, wasm.new_turn)
  },
  retainTurns<T>(input: unknown): T {
    return callJson(input, wasm.retain_turns)
  },
  publicTurn<T>(input: unknown): T {
    return callJson(input, wasm.public_turn)
  },
  waitingKey<T>(input: unknown): T | null {
    return callJson(input, wasm.waiting_key)
  },
  admitTurn<T>(input: unknown): T {
    return callJson(input, wasm.admit_turn)
  },
  isFreshTurnState(state: unknown): boolean {
    const input = writeText(jsonForBlood(state))
    return bool(wasm.is_fresh_turn_state(input.pointer, input.length))
  },
  existingTurnKey<T>(input: unknown): T | null {
    return callJson(input, wasm.existing_turn_key)
  },
  reconcileLostQueueTurn<T>(input: unknown): T {
    return callJson(input, wasm.reconcile_lost_queue_turn)
  },
  abandonedTurn<T>(input: unknown): T | null {
    return callJson(input, wasm.abandoned_turn)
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
    return callJson({ state, id, patch: defined, unset }, wasm.transitioned_turn)
  },
  turnById<T>(input: unknown): T | null {
    return callJson(input, wasm.turn_by_id)
  },
  claimedQueuedRevision<T>(input: unknown): T | null {
    return callJson(input, wasm.claimed_queued_revision)
  },
  blockedQueuedRevision<T>(input: unknown): T | null {
    return callJson(input, wasm.blocked_queued_revision)
  },
  cancelWaitingTurns<T>(input: unknown): T {
    return callJson(input, wasm.cancel_waiting_turns)
  },
  hasInterruptionEvidence(input: unknown): boolean {
    const encoded = writeText(jsonForBlood(input))
    return bool(wasm.has_interruption_evidence(encoded.pointer, encoded.length))
  },
  dispatchConversationTurn<T>(input: unknown): T {
    return callJson(input, wasm.dispatch_conversation_turn)
  },
  withoutQueueEntry<T>(input: unknown): T {
    return callJson(input, wasm.without_queue_entry)
  },
  turnListTurns<T>(state: unknown): T {
    return callJson(state, wasm.turn_list_turns)
  },
  turnListView<T>(state: unknown, now: number): T {
    return callJson(state, (pointer, length, out, outLength) => wasm.turn_list_view(pointer, length, now, out, outLength))
  },
  sameRun(left: unknown, right: unknown): boolean {
    return callJson({ left, right }, wasm.same_run) === true
  },
  branchTargets<T>(grant: unknown): { ok: boolean; error: string; value: T | null } {
    return callJson(grant, wasm.branch_targets)
  },
  branchScope<T>(grant: unknown): { ok: boolean; error: string; value: T | null } {
    return callJson(grant, wasm.branch_scope)
  },
  conversationSessionParseModelRef<T>(input: unknown): T | null {
    return callJson(input, wasm.conversation_session_parse_model_ref)
  },
  conversationSessionModelPlan<T>(input: unknown): T {
    return callJson(input, wasm.conversation_session_model_plan)
  },
  conversationSessionModelMatches(input: unknown): boolean {
    return callJson(input, wasm.conversation_session_model_matches) === true
  },
  conversationSessionModelListed(input: unknown): boolean {
    return callJson(input, wasm.conversation_session_model_listed) === true
  },
  conversationSessionTitle<T>(input: unknown): T {
    return callJson(input, wasm.conversation_session_title)
  },
  conversationSessionNotFound(input: unknown): boolean {
    return callJson(input, wasm.conversation_session_not_found) === true
  },
  conversationSessionBaseline<T>(input: unknown): T {
    return callJson(input, wasm.conversation_session_baseline)
  },
  conversationSessionRetentionOk(input: unknown): boolean {
    return callJson(input, wasm.conversation_session_retention_ok) === true
  },
  conversationSessionReset<T>(input: unknown): T {
    return callJson(input, wasm.conversation_session_reset)
  },
}
