import { finalReplies } from "./api-final-replies.js"
import type {
  AlertJson,
  AutomationAdviceEntryJson,
  InspectionRequestJson,
  NativeExecutionSummaryJson,
  ObserveResultJson,
  ParseProposalResultJson,
  PolicyParseResultJson,
  SessionChoiceJson,
  SlackCommandJson,
  SlackModelListInput,
  SlackModelRefInput,
  SlackModelSuggestionsInput,
  SlackModelSummaryJson,
  SlackRelativeTimeInput,
  SlackResolveSessionChoiceInput,
  SlackSegmentsJson,
  SlackSessionListInput,
  SlackSessionSummaryJson,
  TriageParseJson,
  TurnRetryStatusJson,
  ValueEnvelopeJson,
  VerifySectionsJson,
  WorkOrderOutputJson,
} from "./types.js"
import {
  BloodRefusalError,
  bool,
  callOut,
  callText,
  jsonForBlood,
  wasm,
  writePair,
  writeText,
  writeTriple,
} from "./runtime.js"

interface SlackPublicationJson {
  ok: boolean
  error: string
  value: {
    requestID: string | null
    revision: {
      bindingID: string
      base: string
      commit: string
      tree: string
      remoteHead: string | null
    } | null
    title: string | null
  }
}

function finiteNumber(value: number | null | undefined): number | null {
  return value !== undefined && value !== null && Number.isFinite(value) ? value : null
}

function slackModelRefInput(model: SlackModelRefInput): SlackModelRefInput {
  return { providerID: model.providerID, id: model.id, variant: model.variant ?? null }
}

function slackModelSummaryInput(model: SlackModelSummaryJson): SlackModelSummaryJson {
  return {
    providerID: model.providerID,
    id: model.id,
    name: model.name ?? null,
    status: model.status ?? null,
    enabled: model.enabled ?? null,
    type: model.type ?? null,
  }
}

function slackSessionSummaryInput(session: SlackSessionSummaryJson): SlackSessionSummaryJson {
  return {
    id: session.id,
    title: session.title ?? null,
    time: session.time === undefined || session.time === null
      ? null
      : { updated: finiteNumber(session.time.updated) },
    model: session.model === undefined || session.model === null ? null : slackModelRefInput(session.model),
  }
}

function slackTextOut(raw: string): string {
  const parsed = JSON.parse(raw) as { ok: boolean; error: string; value: string }
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.value
}

function slackEnvelopeValue<T>(raw: string): T {
  const parsed = JSON.parse(raw) as { ok: boolean; error: string; value: T }
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.value
}

export const policyBackend = {
  cronParse(expression: string): {
    valid: boolean
    description: string
    minutes: number[]
    monthsMask: number
    daysMask: number
    weekMask: number
    either: boolean
  } {
    const raw = callText((input, length, out, outLength) => wasm.cron_parse(input, length, out, outLength), expression)
    const parsed = JSON.parse(raw) as {
      valid: boolean
      description: string
      minutes: number[]
      months_mask: number
      days_mask: number
      week_mask: number
      either: boolean
    }
    return {
      valid: parsed.valid,
      description: parsed.description,
      minutes: parsed.minutes,
      monthsMask: parsed.months_mask,
      daysMask: parsed.days_mask,
      weekMask: parsed.week_mask,
      either: parsed.either,
    }
  },
  cronMatchesMasks(input: {
    monthsMask: number
    daysMask: number
    weekMask: number
    either: boolean
    month: number
    day: number
    weekday: number
  }): boolean {
    return bool(wasm.cron_matches_masks(
      input.monthsMask, input.daysMask, input.weekMask, input.either ? 1 : 0,
      input.month, input.day, input.weekday))
  },
  internetHostname(hostname: string): string | undefined {
    const input = writeText(hostname)
    try {
      return callOut((out, outLength) => wasm.internet_hostname(input.pointer, input.length, out, outLength))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  parseInternetPolicy(input: unknown): PolicyParseResultJson {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_internet_policy(pointer, length, out, outLength), text)
    return JSON.parse(raw) as PolicyParseResultJson
  },
  allowsInternetHost(policies: unknown, hostname: string): boolean {
    const policyText = JSON.stringify(policies) ?? "null"
    const combined = writePair(policyText, hostname)
    return bool(wasm.allows_internet_host(
      combined.firstPointer, combined.firstLength, combined.secondPointer, combined.secondLength))
  },
  internetPolicy(settings: unknown): { mode: "on" | "off" | "filtered"; hosts: string[] }[] | undefined {
    const text = JSON.stringify(settings) ?? "null"
    const input = writeText(text)
    try {
      const raw = callOut((out, outLength) => wasm.internet_policy(input.pointer, input.length, out, outLength))
      return JSON.parse(raw) as { mode: "on" | "off" | "filtered"; hosts: string[] }[]
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  slackActorVerdict(input: unknown): number {
    const encoded = writeText(JSON.stringify(input) ?? "null")
    return wasm.slack_actor_verdict(encoded.pointer, encoded.length)
  },
  slackChannelAllowlisted(allowed: string | undefined, channel: string | undefined): boolean {
    const pair = writePair(allowed ?? "", channel ?? "")
    return bool(wasm.slack_channel_allowlisted(
      pair.firstPointer, pair.firstLength, allowed === undefined ? 0 : 1,
      pair.secondPointer, pair.secondLength, channel === undefined ? 0 : 1))
  },
  approvalVerdict(input: unknown): number {
    const encoded = writeText(JSON.stringify(input) ?? "null")
    return wasm.approval_verdict(encoded.pointer, encoded.length)
  },
  evaluateAlerts(input: unknown): AlertJson[] {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      wasm.evaluate_alerts(pointer, length, out, outLength), text)
    return JSON.parse(raw) as AlertJson[]
  },
  recommendModel(modelsJson: string): number {
    const input = writeText(modelsJson)
    return wasm.recommend_model(input.pointer, input.length)
  },
  findModel(modelsJson: string, reference: string): number {
    const pair = writePair(modelsJson, reference)
    return wasm.find_model(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength)
  },
  groupModels(modelsJson: string): { provider: string; indices: number[] }[] {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.group_models(pointer, length, out, outLength), modelsJson)
    return JSON.parse(raw) as { provider: string; indices: number[] }[]
  },
  workOrderDetailLimit(): number {
    return wasm.work_order_detail_limit()
  },
  workOrderGoalLimit(): number {
    return wasm.work_order_goal_limit()
  },
  parseWorkOrder(input: unknown): WorkOrderOutputJson {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_work_order(pointer, length, out, outLength), text)
    return JSON.parse(raw) as WorkOrderOutputJson
  },
  parseMessageWorkOrder(input: unknown): WorkOrderOutputJson {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_message_work_order(pointer, length, out, outLength), text)
    return JSON.parse(raw) as WorkOrderOutputJson
  },
  workOrderPrompt(goal: string, order: unknown): string {
    const orderText = JSON.stringify(order) ?? "null"
    const pair = writePair(goal, orderText)
    return callOut((out, outLength) =>
      wasm.work_order_prompt(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
  },
  observeMessages(query: unknown): ObserveResultJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.messages_observe(input, length, out, outLength), jsonForBlood(query))
    return JSON.parse(raw) as ObserveResultJson
  },
  turnRetryLimit(): number {
    return wasm.turn_retry_limit()
  },
  linearRetryAttempts(): number {
    return wasm.linear_retry_attempts()
  },
  linearRetryStep(attempt: number, attempts: number): "stop" | "call" | "callAndWaitOnFailure" {
    const step = wasm.linear_retry_step(attempt, attempts)
    return step === 0 ? "stop" : step === 1 ? "call" : "callAndWaitOnFailure"
  },
  linearRetryDelay(attempt: number, delayMs?: number): number {
    return wasm.linear_retry_delay(attempt, delayMs ?? 0, Number(delayMs === undefined || delayMs === null))
  },
  turnRetryDelay(attempt: number): number {
    return wasm.turn_retry_delay(attempt)
  },
  turnRetryReason(message: string): string {
    return callText((input, length, out, outLength) =>
      wasm.turn_retry_reason(input, length, out, outLength), message)
  },
  isRetryableTurnFailure(message: string): boolean {
    const input = writeText(message)
    return bool(wasm.is_retryable_turn_failure(input.pointer, input.length))
  },
  turnRetryStatus(input: unknown): TurnRetryStatusJson {
    const raw = callText((inputPtr, length, out, outLength) =>
      wasm.turn_retry_status(inputPtr, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as TurnRetryStatusJson
  },
  parseOperatorReconciliationProposal(input: unknown): ParseProposalResultJson {
    const raw = callText((inputPtr, length, out, outLength) =>
      wasm.parse_operator_reconciliation_proposal(inputPtr, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as ParseProposalResultJson
  },
  canonicalOperatorQuiescenceProof(proof: unknown): string {
    return callText((input, length, out, outLength) =>
      wasm.canonical_operator_quiescence_proof(input, length, out, outLength), JSON.stringify(proof) ?? "null")
  },
  canonicalOperatorReconciliationProposal(proposal: unknown): string {
    return callText((input, length, out, outLength) =>
      wasm.canonical_operator_reconciliation_proposal(input, length, out, outLength), JSON.stringify(proposal) ?? "null")
  },
  operatorReceiptKey(receiptID: string): string {
    return callText((input, length, out, outLength) =>
      wasm.operator_receipt_key(input, length, out, outLength), receiptID)
  },
  operatorOwnerKey(conversationID: string, reservationID: string): string {
    const pair = writePair(conversationID, reservationID)
    return callOut((out, outLength) =>
      wasm.operator_owner_key(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
  },
  operatorCoverageKey(conversationID: string, sessionID: string, assistantMessageID: string): string {
    const triple = writeTriple(conversationID, sessionID, assistantMessageID)
    return callOut((out, outLength) => wasm.operator_coverage_key(
      triple.firstPointer, triple.firstLength, triple.secondPointer, triple.secondLength,
      triple.thirdPointer, triple.thirdLength, out, outLength))
  },
  operatorOverlapWarningKey(conversationID: string, sessionID: string): string {
    const pair = writePair(conversationID, sessionID)
    return callOut((out, outLength) =>
      wasm.operator_overlap_warning_key(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
  },
  parseTriage(text: string): TriageParseJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.parse_triage(input, length, out, outLength), text)
    return JSON.parse(raw) as TriageParseJson
  },
  verifyTriageSections(input: unknown): VerifySectionsJson {
    const raw = callText((inputPtr, length, out, outLength) =>
      wasm.verify_triage_sections(inputPtr, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as VerifySectionsJson
  },
  shouldSuggest(triage: unknown): boolean {
    const input = writeText(jsonForBlood(triage))
    return bool(wasm.should_suggest(input.pointer, input.length))
  },
  renderTriageComment(input: unknown): string {
    return callText((inputPtr, length, out, outLength) =>
      wasm.render_triage_comment(inputPtr, length, out, outLength), jsonForBlood(input))
  },
  priorityVariables(input: unknown): Record<string, unknown> {
    const raw = callText((inputPtr, length, out, outLength) =>
      wasm.priority_variables(inputPtr, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as Record<string, unknown>
  },
  slackMaxReplyBytes(): number {
    return wasm.slack_max_reply_bytes()
  },
  slackMaxSegmentChars(): number {
    return wasm.slack_max_segment_chars()
  },
  slackMaxSegments(): number {
    return wasm.slack_max_segments()
  },
  slackMaxSegmentBytes(): number {
    return wasm.slack_max_segment_bytes()
  },
  slackFallbackText(): string {
    return callOut((out, outLength) => wasm.slack_fallback_text(out, outLength))
  },
  prepareSlackReplySegments(text: string): SlackSegmentsJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.prepare_slack_reply_segments(input, length, out, outLength), text)
    return JSON.parse(raw) as SlackSegmentsJson
  },
  turnTimeoutMs(): number {
    return wasm.turn_timeout_ms()
  },
  staleSettleMs(): number {
    return wasm.stale_settle_ms()
  },
  staleAction(input: unknown): number {
    const encoded = writeText(jsonForBlood(input))
    return wasm.stale_action(encoded.pointer, encoded.length)
  },
  isOnboardingProxyPath(path: string, method: string): boolean {
    const pair = writePair(path, method)
    return bool(wasm.is_onboarding_proxy_path(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  hasConnectedProvider(integrations: unknown): boolean {
    const encoded = writeText(JSON.stringify(integrations) ?? "null")
    return bool(wasm.has_connected_provider(encoded.pointer, encoded.length))
  },
  summarizeNativeExecution(sample: unknown): NativeExecutionSummaryJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.summarize_native_execution(input, length, out, outLength), jsonForBlood(sample))
    return JSON.parse(raw) as NativeExecutionSummaryJson
  },
  codeChatText(comment: string): string {
    return callText((input, length, out, outLength) =>
      wasm.code_chat_text(input, length, out, outLength), comment)
  },
  truncateMessage(text: string): string {
    return callText((input, length, out, outLength) =>
      wasm.truncate_message(input, length, out, outLength), text)
  },
  codeChatChannelKind(configured: string): number {
    const encoded = writeText(configured)
    return wasm.code_chat_channel_kind(encoded.pointer, encoded.length)
  },
  automationReasonText(reason: string | undefined): string {
    return callText((input, length, out, outLength) =>
      wasm.automation_reason_text(input, length, out, outLength), jsonForBlood(reason === undefined ? null : reason))
  },
  automationReasonAdvice(): AutomationAdviceEntryJson[] {
    const raw = callOut((out, outLength) => wasm.automation_reason_advice(out, outLength))
    return JSON.parse(raw) as AutomationAdviceEntryJson[]
  },
  formatAutomationSlackDelivery(run: unknown, resultText: string | undefined): string {
    const input = jsonForBlood({ run, resultText: resultText === undefined ? null : resultText })
    return callText((pointer, length, out, outLength) =>
      wasm.format_automation_slack_delivery(pointer, length, out, outLength), input)
  },
  repositoryInspectionPath(value: unknown): string | undefined {
    try {
      return callText((input, length, out, outLength) =>
        wasm.repository_inspection_path(input, length, out, outLength), jsonForBlood(value))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  repositoryInspectionRequest(request: unknown): InspectionRequestJson {
    const input = jsonForBlood(request)
    const raw = callText((pointer, length, out, outLength) =>
      wasm.repository_inspection_request(pointer, length, out, outLength), input)
    return JSON.parse(raw) as InspectionRequestJson
  },
  slackModelRef(model: SlackModelRefInput): string {
    const input = slackModelRefInput(model)
    return callText((pointer, length, out, outLength) =>
      wasm.slack_model_ref(pointer, length, out, outLength), jsonForBlood(input))
  },
  slackCleanArg(raw: string): string {
    return callText((pointer, length, out, outLength) =>
      wasm.slack_clean_arg(pointer, length, out, outLength), raw)
  },
  slackModelSuggestions(models: SlackModelSummaryJson[], ref: string, limit = 3): string[] {
    const input: SlackModelSuggestionsInput = {
      models: models.map(slackModelSummaryInput),
      ref,
      limit,
    }
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_model_suggestions(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as string[]
  },
  slackRelativeTime(timestamp: number | undefined, now: number): string {
    const input: SlackRelativeTimeInput = { timestamp: finiteNumber(timestamp), now }
    return callText((pointer, length, out, outLength) =>
      wasm.slack_relative_time(pointer, length, out, outLength), jsonForBlood(input))
  },
  slackFormatModelList(
    models: SlackModelSummaryJson[],
    options: { current?: string; limit?: number } = {},
  ): string {
    const input: SlackModelListInput = {
      models: models.map(slackModelSummaryInput),
      current: options.current ?? null,
      limit: options.limit ?? 25,
    }
    return callText((pointer, length, out, outLength) =>
      wasm.slack_format_model_list(pointer, length, out, outLength), jsonForBlood(input))
  },
  slackParseCommand(text: string): SlackCommandJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_parse_command(pointer, length, out, outLength), text)
    return JSON.parse(raw) as SlackCommandJson
  },
  slackFormatSessionList(
    sessions: SlackSessionSummaryJson[],
    options: { now?: number; limit?: number; current?: string } = {},
  ): string {
    const input: SlackSessionListInput = {
      sessions: sessions.map(slackSessionSummaryInput),
      now: options.now ?? Date.now(),
      limit: options.limit ?? 10,
      current: options.current ?? null,
    }
    return callText((pointer, length, out, outLength) =>
      wasm.slack_format_session_list(pointer, length, out, outLength), jsonForBlood(input))
  },
  slackResolveSessionChoice(sessions: SlackSessionSummaryJson[], arg: string): SessionChoiceJson {
    const input: SlackResolveSessionChoiceInput = {
      sessions: sessions.map(slackSessionSummaryInput),
      arg,
    }
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_resolve_session_choice(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as SessionChoiceJson
  },
  decodeSlackCommandEntities(text: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.decode_slack_command_entities(pointer, length, out, outLength), jsonForBlood(text))
    return JSON.parse(raw) as string
  },
  slackWorkspaceCommandEntry(name: string, servicesAvailable: boolean): {
    command: string
    handled: boolean
    reply: string
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_command_entry(pointer, length, out, outLength),
    jsonForBlood({ name, servicesAvailable }))
    return slackEnvelopeValue<{ command: string; handled: boolean; reply: string }>(raw)
  },
  slackWorkspaceCommandRequestInput(command: string, conversationKey: string, eventID: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_command_request_input(pointer, length, out, outLength),
    jsonForBlood({ command, conversationKey, eventID }))
    return slackTextOut(raw)
  },
  slackWorkspaceCommandRequestId(command: string, conversationKey: string, eventID: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_command_request_id(pointer, length, out, outLength),
    jsonForBlood({ command, conversationKey, eventID }))
    return slackTextOut(raw)
  },
  slackWorkspaceDiscardRequestId(conversationKey: string, eventID: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_discard_request_id(pointer, length, out, outLength),
    jsonForBlood({ conversationKey, eventID }))
    return slackTextOut(raw)
  },
  slackWorkspacePublishRequestId(conversationKey: string, eventID: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_publish_request_id(pointer, length, out, outLength),
    jsonForBlood({ conversationKey, eventID }))
    return slackTextOut(raw)
  },
  describeWorkspaceProfile(profile: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.describe_workspace_profile(pointer, length, out, outLength), jsonForBlood(profile))
    return slackTextOut(raw)
  },
  slackWorkspaceStatusReply(profile: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_status_reply(pointer, length, out, outLength), jsonForBlood(profile))
    return slackTextOut(raw)
  },
  slackWorkspaceRetentionReply(profile: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_retention_reply(pointer, length, out, outLength), jsonForBlood(profile))
    return slackTextOut(raw)
  },
  slackWorkspaceParseCommand(rawArgs: string): {
    kind: string
    retention: string
    name: string | null
    message: string
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_slack_workspace_command(pointer, length, out, outLength), jsonForBlood(rawArgs))
    return slackEnvelopeValue<{ kind: string; retention: string; name: string | null; message: string }>(raw)
  },
  slackWorkspacePublishControlKind(rawArgs: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_publish_control_kind(pointer, length, out, outLength), jsonForBlood(rawArgs))
    return JSON.parse(raw) as string
  },
  slackWorkspaceDiscardReply(outcome: string, priorPresent: boolean, profileRetention: string | null): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_discard_reply(pointer, length, out, outLength),
    jsonForBlood({ outcome, priorPresent, profileRetention }))
    return slackTextOut(raw)
  },
  parseSlackRepoCommand(rawArgs: string): {
    kind: string
    repository: string
    baseBranch: string
    workingBranch: string
    message: string
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_slack_repo_command(pointer, length, out, outLength), jsonForBlood(rawArgs))
    return slackEnvelopeValue<{ kind: string; repository: string; baseBranch: string; workingBranch: string; message: string }>(raw)
  },
  slackWorkspaceRepoReply(input: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_repo_reply(pointer, length, out, outLength), jsonForBlood(input))
    return slackTextOut(raw)
  },
  parseSlackCheckCommand(name: string, rawArgs: string): {
    kind: string
    argv: string[]
    target: string
    message: string
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_slack_check_command(pointer, length, out, outLength), jsonForBlood({ name, rawArgs }))
    return slackEnvelopeValue<{ kind: string; argv: string[]; target: string; message: string }>(raw)
  },
  parseSlackPublication(args: string): SlackPublicationJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_slack_publication(pointer, length, out, outLength), jsonForBlood(args))
    return JSON.parse(raw) as SlackPublicationJson
  },
  describePublicationReply(responseOk: boolean, body: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.describe_publication_reply(pointer, length, out, outLength),
    jsonForBlood({ ok: responseOk, body }))
    return slackTextOut(raw)
  },
  slackWorkspacePublishStatusReply(statusOk: boolean, body: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_publish_status_reply(pointer, length, out, outLength),
    jsonForBlood({ statusOk, body }))
    return slackTextOut(raw)
  },
  slackWorkspacePublishPreviewReply(input: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_publish_preview_reply(pointer, length, out, outLength), jsonForBlood(input))
    return slackTextOut(raw)
  },
  slackWorkspacePublishNowReply(input: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_publish_now_reply(pointer, length, out, outLength), jsonForBlood(input))
    return slackTextOut(raw)
  },
  slackWorkspaceProfileResponse<T>(ok: boolean, body: unknown): {
    ok: boolean
    error: string
    value: T | null
  } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_profile_response(pointer, length, out, outLength), jsonForBlood({ ok, body }))
    return JSON.parse(raw) as { ok: boolean; error: string; value: T | null }
  },
  slackWorkspaceMessage(key: string): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.slack_workspace_message(pointer, length, out, outLength), jsonForBlood(key))
    return slackTextOut(raw)
  },
  withAgentBounds<T>(settings: unknown, stored: boolean): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.with_agent_bounds(pointer, length, out, outLength), jsonForBlood({ settings, stored }))
    return JSON.parse(raw) as T
  },
  withOperatorBounds<T>(next: unknown, current: unknown, body: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.with_operator_bounds(pointer, length, out, outLength), jsonForBlood({ next, current, body }))
    return JSON.parse(raw) as T
  },
  parseOwnerPolicy<T>(value: unknown, bounds: unknown): ValueEnvelopeJson<T> & { field?: string } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_owner_policy(pointer, length, out, outLength),
    jsonForBlood({ value, bounds: bounds === undefined ? null : bounds }))
    return JSON.parse(raw) as ValueEnvelopeJson<T> & { field?: string }
  },
  changedPolicy<T>(next: unknown, current: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.changed_policy(pointer, length, out, outLength), jsonForBlood({ next, current }))
    return JSON.parse(raw) as T
  },
  assertOpenCodeVersion(input: unknown): { ok: boolean; error: string } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.assert_open_code_version(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as { ok: boolean; error: string }
  },
  assertAccountingPolicy(input: unknown): { ok: boolean; error: string } {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.assert_accounting_policy(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as { ok: boolean; error: string }
  },
  ...finalReplies,
  nativeExecutionInputs<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_execution_inputs(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeExecutionMerge<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_execution_merge(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeExecutionIdentity<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_execution_identity(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeExecutionTurnIds<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_execution_turn_ids(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeExecutionRead<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_execution_read(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeExecutionCharge<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_execution_charge(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterIntentSha256<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_intent_sha256(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterValidateProof<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_validate_proof(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterUsageSample<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_usage_sample(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterInspectSetup<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_inspect_setup(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterInspectResult<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_inspect_result(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterSettleSetup<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_settle_setup(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterPublished<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_published(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  nativeWriterDiscarded<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.native_writer_discarded(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  turnNativeWriterAssert(...[gate, ...facts]:
    | [gate: "identity", valid: boolean]
    | [gate: "call", valid: boolean]
    | [gate: "active", turn: boolean, operation: boolean, session: boolean]
    | [gate: "intent", revision: boolean, operation: boolean, session: boolean, turn: boolean, paths: boolean]
    | [gate: "snapshot", binding: boolean]
    | [gate: "owner", session: boolean, active: boolean, turn: boolean, operation: boolean]
    | [gate: "usage", request: boolean]
    | [gate: "load", present: boolean, request: boolean]
  ): void {
    const mask = facts.reduce<number>((bits, fact, index) => bits | (Number(fact) << index), 0)
    const message = callText((p, n, out, length) => wasm.turn_native_writer_gate(p, n, mask, out, length), gate)
    if (message) throw new Error(message)
  },
  turnNativeWriterEnqueue(enqueued: boolean, claimed: boolean): boolean {
    return bool(wasm.turn_native_writer_enqueue(Number(enqueued), Number(claimed)))
  },
  turnNativeWriterRevoke(claimed: boolean, authorized: boolean): boolean {
    return bool(wasm.turn_native_writer_revoke(Number(claimed), Number(authorized)))
  },
  turnNativeWriterCancel(preparing: boolean, authorized: boolean, decided: boolean): boolean {
    return bool(wasm.turn_native_writer_cancel(Number(preparing), Number(authorized), Number(decided)))
  },
  turnNativeWriterUncertain([claimed, handoff, legacy, stopped, settling]: [boolean, boolean, boolean, boolean, boolean]): boolean {
    return bool(wasm.turn_native_writer_uncertain(Number(claimed), Number(handoff), Number(legacy), Number(stopped), Number(settling)))
  },
  turnNativeWriterAccepted(decided: boolean, publish: boolean, accepted: boolean): boolean {
    return bool(wasm.turn_native_writer_accepted(Number(decided), Number(publish), Number(accepted)))
  },
  turnNativeWriterDenied(denied: boolean, conflict: boolean): boolean {
    return bool(wasm.turn_native_writer_denied(Number(denied), Number(conflict)))
  },
  turnNativeWriterPending(queued: boolean, running: boolean): boolean {
    return bool(wasm.turn_native_writer_pending(Number(queued), Number(running)))
  },
  turnNativeWriterCallValid(input: unknown): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_call_valid(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  turnNativeWriterRequestIdValid(input: unknown): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_request_id_valid(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  turnNativeWriterReduceHandoff<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_reduce_handoff(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  turnNativeWriterClaimDecision<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_claim_decision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  turnNativeWriterHandoffReady(input: unknown): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_handoff_ready(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  turnNativeWriterCancellationFenced(input: unknown): boolean {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_cancellation_fenced(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  turnNativeWriterPinnedUnresolved<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_pinned_unresolved(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  turnNativeWriterStoppedDecision(input: unknown): string {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_stopped_decision(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as string
  },
  turnNativeWriterObserved<T>(input: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.turn_native_writer_observed(pointer, length, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
}
