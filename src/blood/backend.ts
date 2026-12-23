/**
 * Portal to the Blood backend.
 *
 * blood/backend is compiled to a WebAssembly cdylib by scripts/build-blood.ts
 * and committed as blood/backend/aboiteau_backend.wasm. Workers and the Vite
 * worker test pool import it as a precompiled module; Bun and the browser
 * bundle receive its path and instantiate the same bytes. Every ported backend
 * module calls this synchronous, zero-import instance. The ABI is documented
 * in docs/blood-backend.md: scalars pass directly, strings and JSON cross as
 * UTF-8 bytes through one reusable input/output scratch region, and output
 * functions return the byte count written (-1 asks the caller to grow the
 * buffer, other negatives are refusals).
 */
import type {
  AlertJson,
  GitHubReviewMatchJson,
  LeaseDecisionInput,
  LeaseDecisionJson,
  ObserveResultJson,
  ParseEventResultJson,
  ParseProposalResultJson,
  PolicyParseResultJson,
  PublicationReceiptResultJson,
  ReconciledUsageCostJson,
  SettlementStatusJson,
  SlackSegmentsJson,
  SseParseResultJson,
  TriageParseJson,
  TurnFailureJson,
  TurnPairJson,
  TurnRetryStatusJson,
  UsageEventResultJson,
  VerifySectionsJson,
  WorkOrderOutputJson,
} from "./types"
import {
  BloodRefusalError,
  bool,
  callOut,
  callText,
  encodeText,
  jsonForBlood,
  wasm,
  writeBytes,
  writeBytesPair,
  writePair,
  writeText,
  writeTriple,
} from "./runtime"

export { BloodRefusalError, jsonForBlood }
export type * from "./types"

export const backend = {
  budgetExceeded(spentUsd: number, budgetUsd: number): boolean {
    return bool(wasm.budget_exceeded(spentUsd, budgetUsd))
  },
  nextBudgetReset(now: number): number {
    return wasm.next_budget_reset(now)
  },
  retryAfterSeconds(value: string, max: number): number {
    const input = writeText(value)
    return wasm.retry_after_seconds(input.pointer, input.length, max)
  },
  decideContainerLease(request: LeaseDecisionInput): LeaseDecisionJson {
    const raw = callOut((out, outLength) => {
      const input = writeText(JSON.stringify(request))
      return wasm.decide_container_lease(input.pointer, input.length, out, outLength)
    })
    return JSON.parse(raw) as LeaseDecisionJson
  },
  capacityError(): string {
    return callOut((out, outLength) => wasm.capacity_error(out, outLength))
  },
  capacityRetryMs(): number {
    return wasm.capacity_retry_ms()
  },
  blockedQueueRetryMs(): number {
    return wasm.blocked_queue_retry_ms()
  },
  defaultQueueCapacity(): number {
    return wasm.default_queue_capacity()
  },
  maxQueueCapacity(): number {
    return wasm.max_queue_capacity()
  },
  queueRetryDelay(dispatched: boolean, pollMs: number): number {
    return wasm.queue_retry_delay(dispatched ? 1 : 0, pollMs)
  },
  queueCapacity(value: number): number {
    return wasm.queue_capacity(value)
  },
  isCapacityRejection(message: string): boolean {
    const input = writeText(message)
    return bool(wasm.is_capacity_rejection(input.pointer, input.length))
  },
  plaintextArchivesAllowed(masterPresent: boolean, allowPlaintext: string): boolean {
    const input = writeText(allowPlaintext)
    return bool(wasm.plaintext_archives_allowed(masterPresent ? 1 : 0, input.pointer, input.length))
  },
  encryptionRequired(masterPresent: boolean, allowPlaintext: string): boolean {
    const input = writeText(allowPlaintext)
    return bool(wasm.encryption_required(masterPresent ? 1 : 0, input.pointer, input.length))
  },
  slowSubscriberBytes(): number {
    return wasm.slow_subscriber_bytes()
  },
  isSlowSubscriber(desiredSize: number, present: boolean): boolean {
    return bool(wasm.is_slow_subscriber(desiredSize, present ? 1 : 0))
  },
  decideSecretRead(input: unknown, jsLength: number, allowed: string[]): number {
    const value = JSON.stringify({ value: input, length: jsLength, allowed }) ?? "null"
    const encoded = writeText(value)
    return wasm.decide_secret_read(encoded.pointer, encoded.length)
  },
  constantTimeEqual(a: string, b: string): boolean {
    const pair = writePair(a, b)
    return bool(wasm.constant_time_equal(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  bearerAuthorized(header: string, token: string): boolean {
    const pair = writePair(header, token)
    return bool(wasm.bearer_authorized(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  bytesToHex(input: Uint8Array): string {
    const source = writeBytes(input)
    return callOut((out, outLength) => wasm.bytes_to_hex(source.pointer, source.length, out, outLength))
  },
  safeArchiveMembers(list: string): boolean {
    const input = writeText(list)
    return bool(wasm.safe_archive_members(input.pointer, input.length))
  },
  safeRelativeLink(target: string): boolean {
    const input = writeText(target)
    return bool(wasm.safe_relative_link(input.pointer, input.length))
  },
  linkStaysInside(root: string, target: string): boolean {
    const pair = writePair(root, target)
    return bool(wasm.link_stays_inside(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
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
  printable(value: string): boolean {
    const input = writeText(value)
    return bool(wasm.printable(input.pointer, input.length))
  },
  isTurnModel(value: unknown): boolean {
    const text = JSON.stringify(value) ?? "null"
    const input = writeText(text)
    return bool(wasm.is_turn_model(input.pointer, input.length))
  },
  sseParse(buffer: string, chunk: string): SseParseResultJson {
    const left = encodeText(buffer)
    const right = encodeText(chunk)
    const pair = writeBytesPair(left, right)
    const raw = callOut((out, outLength) =>
      wasm.sse_parse(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
    return JSON.parse(raw) as SseParseResultJson
  },
  checkedEditText(utf16le: Uint8Array): number {
    const input = writeBytes(utf16le)
    return wasm.checked_edit_text(input.pointer, input.length)
  },
  maxEditFileBytes(): number {
    return wasm.max_edit_file_bytes()
  },
  agentToolAllowed(origin: string, allowed: string, key: string): boolean {
    const input = writeText(JSON.stringify({ origin, allowed, key }))
    return bool(wasm.agent_tool_allowed(input.pointer, input.length))
  },
  workspaceStatusAllowed(origin: string, key: string): boolean {
    const input = writeText(JSON.stringify({ origin, key }))
    return bool(wasm.workspace_status_allowed(input.pointer, input.length))
  },
  advertisedHead(bytes: Uint8Array, branch: string): string | null | undefined {
    const pair = writeBytesPair(bytes, encodeText(branch))
    try {
      const head = callOut((out, outLength) =>
        wasm.advertised_head(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
      return head.length === 0 ? null : head
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  formatSse(event: unknown, seqPresent: boolean, seq: number): string {
    return callText((input, length, out, outLength) =>
      wasm.format_sse(input, length, out, outLength), jsonForBlood({ event, seq_present: seqPresent, seq }))
  },
  toMillis(value: number): number {
    return wasm.to_millis(value)
  },
  turnMessagesStart(query: unknown): number {
    const input = writeText(jsonForBlood(query))
    return wasm.turn_messages_start(input.pointer, input.length)
  },
  latestAssistantReply(query: unknown): string {
    return callText((input, length, out, outLength) =>
      wasm.latest_assistant_reply(input, length, out, outLength), jsonForBlood(query))
  },
  lastTurnPair(query: unknown): TurnPairJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.last_turn_pair(input, length, out, outLength), jsonForBlood(query))
    return JSON.parse(raw) as TurnPairJson
  },
  isSettled(query: unknown): boolean {
    const input = writeText(jsonForBlood(query))
    return bool(wasm.is_settled(input.pointer, input.length))
  },
  turnFailure(query: unknown): TurnFailureJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.turn_failure(input, length, out, outLength), jsonForBlood(query))
    return JSON.parse(raw) as TurnFailureJson
  },
  latestToolActivityAt(query: unknown): number {
    const input = writeText(jsonForBlood(query))
    return wasm.latest_tool_activity_at(input.pointer, input.length)
  },
  failureKey(atPresent: boolean, at: number, message: string): string {
    const input = writeText(message)
    return callOut((out, outLength) =>
      wasm.failure_key(atPresent ? 1 : 0, at, input.pointer, input.length, out, outLength))
  },
  durableUsageEvent(event: unknown, expected: string): UsageEventResultJson {
    const text = jsonForBlood({ event: event === undefined ? null : event, expected })
    const raw = callText((input, length, out, outLength) =>
      wasm.durable_usage_event(input, length, out, outLength), text)
    return JSON.parse(raw) as UsageEventResultJson
  },
  reconcileUsageCost(parts: unknown[]): ReconciledUsageCostJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.reconcile_usage_cost(input, length, out, outLength), jsonForBlood(parts))
    return JSON.parse(raw) as ReconciledUsageCostJson
  },
  parseGitHubReviewEvent(payload: unknown): ParseEventResultJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.parse_github_review_event(input, length, out, outLength), jsonForBlood(payload))
    return JSON.parse(raw) as ParseEventResultJson
  },
  matchGitHubReviewState(rule: unknown, state: unknown, requested: boolean): GitHubReviewMatchJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.match_github_review_state(input, length, out, outLength),
    jsonForBlood({ rule, state, requested }))
    return JSON.parse(raw) as GitHubReviewMatchJson
  },
  matchGitHubReview(rule: unknown, event: unknown): GitHubReviewMatchJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.match_github_review(input, length, out, outLength), jsonForBlood({ rule, event }))
    return JSON.parse(raw) as GitHubReviewMatchJson
  },
  revalidateGitHubReview(rule: unknown, event: unknown, currentState: unknown, requested: boolean): GitHubReviewMatchJson {
    const raw = callText((input, length, out, outLength) =>
      wasm.revalidate_github_review(input, length, out, outLength),
    jsonForBlood({ rule, event, currentState, requested }))
    return JSON.parse(raw) as GitHubReviewMatchJson
  },
  githubReviewOccurrenceIdentity(ruleID: string, repositoryID: number, pullNumber: number, headSHA: string): string | undefined {
    try {
      return callOut((out, outLength) => {
        const input = writeText(JSON.stringify({ ruleID, repositoryID, pullNumber, headSHA }))
        return wasm.github_review_occurrence_identity(input.pointer, input.length, out, outLength)
      })
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  settlementBackoffAfterMs(): number {
    return wasm.settlement_backoff_after_ms()
  },
  settlementStatus(input: unknown, now: number): SettlementStatusJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.settlement_status(pointer, length, now, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as SettlementStatusJson
  },
  isBranchConversation(key: string | undefined): boolean {
    const input = writeText(key ?? "")
    return bool(wasm.is_branch_conversation(input.pointer, input.length, key === undefined ? 0 : 1))
  },
  safeDecode(value: string): string | undefined {
    try {
      return callText((pointer, length, out, outLength) =>
        wasm.safe_decode(pointer, length, out, outLength), value)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  publicationBlockReason(blocked: unknown): string {
    return callText((pointer, length, out, outLength) =>
      wasm.publication_block_reason(pointer, length, out, outLength), jsonForBlood(blocked))
  },
  parsePublicationReceipt(value: unknown): PublicationReceiptResultJson {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.parse_publication_receipt(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as PublicationReceiptResultJson
  },
  validatePublicationString(value: unknown, pattern: number): string | undefined {
    try {
      return callText((pointer, length, out, outLength) =>
        wasm.validate_publication_string(pointer, length, pattern, out, outLength), jsonForBlood(value))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  validatePublicationInteger(value: unknown, minimum: number): number {
    const input = writeText(jsonForBlood(value))
    return wasm.validate_publication_integer(input.pointer, input.length, minimum)
  },
  validatePublicationBoolean(value: unknown): number {
    const input = writeText(jsonForBlood(value))
    return wasm.validate_publication_boolean(input.pointer, input.length)
  },
}
