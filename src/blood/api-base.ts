import type {
  GitHubReviewMatchJson,
  LeaseDecisionInput,
  LeaseDecisionJson,
  ParseEventResultJson,
  PublicationReceiptResultJson,
  ReconciledUsageCostJson,
  SettlementStatusJson,
  SseParseResultJson,
  TurnFailureJson,
  TurnPairJson,
  UsageEventResultJson,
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
} from "./runtime.js"

// These two exports borrow the byte slices directly, without decoding or
// copying them. Clear both contiguous inputs even on a refusal or trap.
function comparePrivate(a: string, b: string, compare: typeof wasm.constant_time_equal) {
  const pair = writePair(a, b)
  try {
    return bool(compare(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  } finally {
    new Uint8Array(wasm.memory.buffer, pair.firstPointer, pair.firstLength + pair.secondLength).fill(0)
  }
}

const historyStages = { read: 0, identity: 1, bytes: 2, binding: 3, original: 4, file: 5, publication: 6, tree: 7 } as const

interface RecoveryReply {
  status: 200 | 202 | 409 | 502 | 503
  body: Record<string, unknown>
}

type RecoveryTerminal =
  | { stage: "scheduled" | "abandoned" | "sealed_failure" | "failure" }
  | { stage: "stop"; fact: boolean }

type RecoveryGate =
  | { stage: "busy" | "release" | "reservation" | "dispatch" | "proposal" | "receipt" | "clear"; fact: boolean }
  | { stage: "authority"; digest: string }

type RetirementFacts = Record<"conversation" | "reservation", () => boolean> &
  Record<"cancelReason" | "releaseReason", () => unknown>

type ReceiptFacts = RetirementFacts & Record<
  "record" | "ok" | "releasedFlag" | "retirementRecord" | "numericTime" | "finiteTime" |
  "hasDate" | "stringDate" | "capturedDate" | "comparable" | "sameDate", () => boolean
> & { day: () => string }

type RetirementProbe = keyof ReceiptFacts | "accept" | "reject"

function recoveryRetirement(input: { receipt: false; facts: RetirementFacts } | { receipt: true; facts: ReceiptFacts }): boolean {
  let probe: RetirementProbe = input.receipt ? "record" : "conversation"
  const facts: Partial<ReceiptFacts> = input.facts
  while (probe !== "accept" && probe !== "reject") {
    const observe = facts[probe]
    if (!observe) throw new Error(`Unexpected retirement probe: ${probe}`)
    const value = observe()
    const pair = writePair(probe, typeof value === "string" ? value : "")
    probe = callOut((o, ol) => wasm.recovery_retirement_next(
      pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength,
      Number(input.receipt), Number(value === true), o, ol,
    )) as RetirementProbe
  }
  return probe === "accept"
}

function recoveryActionGate<T extends RecoveryTerminal | RecoveryGate>(input: T): T extends RecoveryTerminal ? RecoveryReply : RecoveryReply | null {
  return callJson<T extends RecoveryTerminal ? RecoveryReply : RecoveryReply | null>(input, wasm.recovery_action_gate)
}

function strictStatus(status: number): number {
  return typeof status === "number" ? status : NaN
}

export const baseBackend = {
  projectTurnObservation<T>(state: unknown, now: number, timeout: unknown): T {
    const raw = callText((pointer, length, out, outLength) =>
      wasm.project_turn_observation(pointer, length, out, outLength),
    jsonForBlood({ state, now, timeout: timeout ?? null }))
    return JSON.parse(raw) as T
  },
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
    return comparePrivate(a, b, wasm.constant_time_equal)
  },
  bearerAuthorized(header: string, token: string): boolean {
    return comparePrivate(header, token, wasm.bearer_authorized)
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
  stowHistory(stage: keyof typeof historyStages, yes: boolean, size = 0) {
    const result = wasm.stow_history_step(historyStages[stage], yes, size)
    if (result < 0) throw new Error(callOut((out, length) => wasm.stow_history_error(result, out, length)))
    return result === 1 ? "base" : result === 2 ? "apply" : "continue"
  },
  stowWorkspaceId(value: string): boolean {
    const { pointer, length } = writeText(value)
    return bool(wasm.stow_workspace_id(pointer, length))
  },
  stowWorkspaceEndpoint(value: string): boolean {
    const { pointer, length } = writeText(value)
    return bool(wasm.stow_workspace_endpoint(pointer, length))
  },
  stowNativeWriterConfigValid(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.stow_native_writer_config_valid(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  stowNativeWriterValidNonce(input: unknown): boolean {
    return isolatedJson(input, local => local.stow_native_writer_valid_nonce) === true
  },
  stowNativeWriterSameClaim(input: unknown): boolean {
    return isolatedJson(input, local => local.stow_native_writer_same_claim) === true
  },
  stowNativeWriterPinnedMachine(input: unknown): boolean {
    return isolatedJson(input, local => local.stow_native_writer_pinned_machine) === true
  },
  stowNativeWriterReservation<T>(input: unknown): T {
    return isolatedJson(input, local => local.stow_native_writer_reservation)
  },
  stowNativeWriterParseOwner<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.stow_native_writer_parse_owner(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  stowNativeWriterMatchesUnverifiedClaim(input: unknown): boolean {
    return isolatedJson(input, local => local.stow_native_writer_matches_unverified_claim) === true
  },
  stowNativeWriterComplete(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.stow_native_writer_complete(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  stowNativeWriterUnresolved<T>(input: unknown): T | null {
    return isolatedJson(input, local => local.stow_native_writer_unresolved)
  },
  stowNativeWriterMatchesMachineReceipt(input: unknown): boolean {
    return isolatedJson(input, local => local.stow_native_writer_matches_machine_receipt) === true
  },
  stowNativeWriterCanSettle(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.stow_native_writer_can_settle(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  stowNativeWriterCanCancelPrepared(input: unknown): boolean {
    return isolatedJson(input, local => local.stow_native_writer_can_cancel_prepared) === true
  },
  stowNativeWriterCancellationClaim<T>(input: unknown): T | null {
    return isolatedJson(input, local => local.stow_native_writer_cancellation_claim)
  },
  stowNativeWriterCancelledPost(input: unknown): boolean {
    const raw = callText((p, l, o, ol) =>
      wasm.stow_native_writer_cancelled_post(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) === true
  },
  nativeWriterProofParseRef<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.native_writer_proof_parse_ref(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  recoveryActionGate,
  recoveryRetirement,
  recoveryActionFence(input: { snapshot: boolean; allowed: boolean } & (
    | { stage: "entry" | "force" | "sealed" | "cancel" }
    | { stage: "retry"; owner: boolean }
  )): RecoveryReply | null {
    return callJson(input, wasm.recovery_action_fence)
  },
  recoveryTransactionRefusal(stage: "epoch" | "owner", current: boolean): string {
    return callOut((o, ol) => wasm.recovery_transaction_refusal(Number(stage === "epoch"), Number(current), o, ol))
  },
  recoveryStopSucceeded(status: number): boolean {
    return wasm.recovery_response_status(3, strictStatus(status)) === 1
  },
  recoveryResponseTelemetry(response: { readonly status: number }) {
    const code = wasm.recovery_response_status(0, strictStatus(response.status)) ||
      wasm.recovery_response_status(1, strictStatus(response.status)) ||
      wasm.recovery_response_status(2, Number(response.status))
    if (code === 1) return { event: "recovery.blocked", result: "blocked" } as const
    if (code === 2) return { event: "recovery.scheduled", result: "scheduled" } as const
    return { event: "recovery.settled", result: code === 3 ? "succeeded" : "failed" } as const
  },
  recoveryOrphanFreeState<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.recovery_orphan_free_state(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  recoveryMissingSessionConstants<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.recovery_missing_session_constants(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  recoveryMissingSessionPlan<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.recovery_missing_session_plan(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
  recoveryMissingSessionReport<T>(input: unknown): T {
    const raw = callText((p, l, o, ol) =>
      wasm.recovery_missing_session_report(p, l, o, ol), jsonForBlood(input))
    return JSON.parse(raw) as T
  },
}
