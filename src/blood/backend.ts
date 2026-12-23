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
/// <reference path="./wasm-module.d.ts" />
import wasmModuleImport from "../../blood/backend/aboiteau_backend.wasm"

export interface LeaseDecisionInput {
  leases: { id: string; expiresAt: number }[]
  id: string
  now: number
  ttlMs: number
  cap: number
}

export interface LeaseDecisionJson {
  grant: boolean
  expiresAt: number
  active: number
  refreshed: boolean
  retryAt: number
}

export interface PolicyParseResultJson {
  ok: boolean
  error: string
  policy: { mode: "on" | "off" | "filtered"; hosts: string[] }
}

export interface WorkOrderOutputJson {
  error: "invalid_work_order" | "work_order_goal_too_long" | null
  has_order: boolean
  goal: string | null
  context: string | null
  constraints: string | null
  acceptance_criteria: string | null
}

export interface AlertJson {
  name: string
  message: string
  value: number
  severity: "escalation" | "notice"
}

export interface SseParseResultJson {
  messages: { event: string | null; data: string | null; id: string | null }[]
  rest: string
}

export interface TurnPairJson {
  present: boolean
  user: string
  assistant: string
}

export interface TurnFailureJson {
  present: boolean
  message: string
  at_present: boolean
  at: number
  id_present: boolean
  id: string
}

export interface UsageEventResultJson {
  outcome: "usage" | "none" | "error" | "unknown_price"
  error: string
  report: {
    sourceID: string
    sessionID: string
    date: string
    costUSD: number
    input: number
    output: number
    seq: number
    assistantMessageID: string | null
  }
}

export interface ReconciledUsageCostJson {
  error: string
  costUSD: number | null
  knownUSD: number
  unknownSourceIDs: string[]
}

export interface ParseEventResultJson {
  ok: boolean
  reason: string
  event: {
    repository: string
    repositoryID: number
    pullNumber: number
    baseBranch: string
    baseRepositoryID: number
    headSHA: string
    draft: boolean
    labels: string[]
    state: string
    reviewer: { kind: string; id: number }
  }
}

export interface GitHubReviewMatchJson {
  matched: boolean
  reason: string
  missingLabels: string[] | null
}

export interface SettlementStatusJson {
  present: boolean
  state: "progressing" | "retrying" | "needs_operator"
  reason: string
  attempts: number
  pausedAt: number | null
  lastAttemptAt: number | null
  nextRetryAt: number | null
  hold: boolean
}

export interface PublicationReceiptJson {
  schemaVersion: number
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  commit: string
  pullRequest: { number: number; url: string; draft: boolean }
  publishedAt: number
}

export interface PublicationReceiptResultJson {
  ok: boolean
  receipt: PublicationReceiptJson
}

export interface ObserveResultJson {
  start: number
  reply: string
  settled: boolean
  failure: TurnFailureJson
  tool_activity_present: boolean
  tool_activity: number
}

export class BloodRefusalError extends Error {
  constructor(readonly code: number) {
    super(`Blood backend refused the call (${code})`)
    this.name = "BloodRefusalError"
  }
}

interface BloodExports {
  [name: string]: unknown
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  blood_alloc(bytes: number, align: number): number
  blood_free(pointer: number, bytes: number): void
  budget_exceeded(spentUsd: number, budgetUsd: number): number
  next_budget_reset(now: number): number
  retry_after_seconds(value: number, length: number, max: number): number
  decide_container_lease(input: number, length: number, out: number, outLength: number): number
  capacity_error(out: number, outLength: number): number
  capacity_retry_ms(): number
  blocked_queue_retry_ms(): number
  default_queue_capacity(): number
  max_queue_capacity(): number
  queue_retry_delay(dispatched: number, pollMs: number): number
  queue_capacity(value: number): number
  is_capacity_rejection(message: number, length: number): number
  plaintext_archives_allowed(masterPresent: number, allowPlaintext: number, length: number): number
  encryption_required(masterPresent: number, allowPlaintext: number, length: number): number
  slow_subscriber_bytes(): number
  is_slow_subscriber(desiredSize: number, present: number): number
  decide_secret_read(input: number, length: number): number
  constant_time_equal(a: number, aLength: number, b: number, bLength: number): number
  bearer_authorized(header: number, headerLength: number, token: number, tokenLength: number): number
  bytes_to_hex(input: number, inputLength: number, out: number, outLength: number): number
  safe_archive_members(list: number, length: number): number
  safe_relative_link(target: number, length: number): number
  link_stays_inside(root: number, rootLength: number, target: number, targetLength: number): number
  cron_parse(expression: number, length: number, out: number, outLength: number): number
  cron_matches_masks(monthsMask: number, daysMask: number, weekMask: number, either: number, month: number, day: number, weekday: number): number
  internet_hostname(hostname: number, length: number, out: number, outLength: number): number
  parse_internet_policy(input: number, length: number, out: number, outLength: number): number
  allows_internet_host(input: number, inputLength: number, hostname: number, hostnameLength: number): number
  internet_policy(input: number, length: number, out: number, outLength: number): number
  slack_actor_verdict(input: number, length: number): number
  slack_channel_allowlisted(allowed: number, allowedLength: number, allowedPresent: number, channel: number, channelLength: number, channelPresent: number): number
  approval_verdict(input: number, length: number): number
  evaluate_alerts(input: number, length: number, out: number, outLength: number): number
  recommend_model(input: number, length: number): number
  find_model(input: number, length: number, reference: number, referenceLength: number): number
  group_models(input: number, length: number, out: number, outLength: number): number
  work_order_detail_limit(): number
  work_order_goal_limit(): number
  parse_work_order(input: number, length: number, out: number, outLength: number): number
  parse_message_work_order(input: number, length: number, out: number, outLength: number): number
  work_order_prompt(goal: number, goalLength: number, order: number, orderLength: number, out: number, outLength: number): number
  printable(value: number, length: number): number
  is_turn_model(input: number, length: number): number
  sse_parse(buffer: number, bufferLength: number, chunk: number, chunkLength: number, out: number, outLength: number): number
  checked_edit_text(utf16: number, length: number): number
  max_edit_file_bytes(): number
  agent_tool_allowed(input: number, length: number): number
  workspace_status_allowed(input: number, length: number): number
  advertised_head(bytes: number, bytesLength: number, branch: number, branchLength: number, out: number, outLength: number): number
  format_sse(input: number, length: number, out: number, outLength: number): number
  to_millis(value: number): number
  messages_observe(input: number, length: number, out: number, outLength: number): number
  turn_messages_start(input: number, length: number): number
  latest_assistant_reply(input: number, length: number, out: number, outLength: number): number
  last_turn_pair(input: number, length: number, out: number, outLength: number): number
  is_settled(input: number, length: number): number
  turn_failure(input: number, length: number, out: number, outLength: number): number
  latest_tool_activity_at(input: number, length: number): number
  failure_key(atPresent: number, at: number, message: number, messageLength: number, out: number, outLength: number): number
  durable_usage_event(input: number, length: number, out: number, outLength: number): number
  reconcile_usage_cost(input: number, length: number, out: number, outLength: number): number
  parse_github_review_event(input: number, length: number, out: number, outLength: number): number
  match_github_review_state(input: number, length: number, out: number, outLength: number): number
  match_github_review(input: number, length: number, out: number, outLength: number): number
  revalidate_github_review(input: number, length: number, out: number, outLength: number): number
  github_review_occurrence_identity(input: number, length: number, out: number, outLength: number): number
  settlement_backoff_after_ms(): number
  settlement_status(input: number, length: number, now: number, out: number, outLength: number): number
  is_branch_conversation(key: number, keyLength: number, present: number): number
  safe_decode(value: number, valueLength: number, out: number, outLength: number): number
  publication_block_reason(input: number, length: number, out: number, outLength: number): number
  parse_publication_receipt(input: number, length: number, out: number, outLength: number): number
  validate_publication_string(input: number, length: number, pattern: number, out: number, outLength: number): number
  validate_publication_integer(input: number, length: number, minimum: number): number
  validate_publication_boolean(input: number, length: number): number
}

const wasmModule: unknown = wasmModuleImport

function isBunRuntime(): boolean {
  return typeof process !== "undefined" && typeof process.versions === "object" &&
    process.versions !== null && "bun" in process.versions
}

/** Read the wasm bytes when the host gives a path or URL instead of a Module. */
async function readWasmBytes(source: string): Promise<ArrayBuffer> {
  const location = isBunRuntime() && source.startsWith("/") ? `file://${source}` : source
  const response = await fetch(location)
  if (!response.ok) throw new Error(`Blood backend: cannot load the WebAssembly module (${response.status})`)
  return response.arrayBuffer()
}

type InstantiateFromBytes = (
  source: ArrayBuffer,
  imports?: Record<string, Record<string, unknown>>,
) => Promise<{ instance: WebAssembly.Instance }>

async function instantiate(): Promise<WebAssembly.Instance> {
  if (wasmModule instanceof WebAssembly.Module) {
    return WebAssembly.instantiate(wasmModule, {})
  }
  const bytes = await readWasmBytes(String(wasmModule))
  // @cloudflare/workers-types declares only the Module overload; Bun and the
  // browser take an ArrayBuffer and resolve to { module, instance }.
  const rawInstantiate: unknown = Reflect.get(WebAssembly, "instantiate")
  const instantiateBytes = rawInstantiate as InstantiateFromBytes
  return (await instantiateBytes(bytes, {})).instance
}

const instance = await instantiate()
const exports = instance.exports as BloodExports
exports.__wasm_call_ctors()

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })

let inputPointer = 0
let inputCapacity = 0
let outputPointer = 0
let outputCapacity = 0

growInput(1024)
growOutput(4096)

function growInput(needed: number): number {
  if (needed <= inputCapacity) return inputPointer
  if (inputPointer !== 0) exports.blood_free(inputPointer, inputCapacity)
  const next = Math.max(1024, inputCapacity * 2, needed)
  inputPointer = exports.blood_alloc(next, 1) >>> 0
  if (inputPointer === 0) throw new Error("Blood backend: input allocation failed")
  inputCapacity = next
  return inputPointer
}

function growOutput(needed: number): number {
  if (needed <= outputCapacity) return outputPointer
  if (outputPointer !== 0) exports.blood_free(outputPointer, outputCapacity)
  const next = Math.max(4096, outputCapacity * 2, needed)
  outputPointer = exports.blood_alloc(next, 1) >>> 0
  if (outputPointer === 0) throw new Error("Blood backend: output allocation failed")
  outputCapacity = next
  return outputPointer
}

function writeBytes(source: Uint8Array): { pointer: number; length: number } {
  const pointer = growInput(source.byteLength)
  if (source.byteLength > 0) new Uint8Array(exports.memory.buffer, pointer, source.byteLength).set(source)
  return { pointer, length: source.byteLength }
}

function writeText(text: string): { pointer: number; length: number } {
  return writeBytes(encoder.encode(text))
}

/** Writes both byte strings into one grown input region so neither pointer is freed. */
function writeBytesPair(first: Uint8Array, second: Uint8Array): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  const pointer = growInput(first.byteLength + second.byteLength)
  const view = new Uint8Array(exports.memory.buffer)
  view.set(first, pointer)
  view.set(second, pointer + first.byteLength)
  return {
    firstPointer: pointer,
    firstLength: first.byteLength,
    secondPointer: pointer + first.byteLength,
    secondLength: second.byteLength,
  }
}

/** Writes both strings into one grown input region so neither pointer is freed. */
function writePair(first: string, second: string): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  return writeBytesPair(encoder.encode(first), encoder.encode(second))
}

function readText(pointer: number, length: number): string {
  return decoder.decode(new Uint8Array(exports.memory.buffer, pointer, length))
}

/** Calls an export that writes text into the shared output buffer. */
function callOut(invoke: (out: number, outLength: number) => number): string {
  for (;;) {
    growOutput(outputCapacity)
    const written = invoke(outputPointer, outputCapacity)
    if (written >= 0) return readText(outputPointer, written)
    if (written !== -1) throw new BloodRefusalError(written)
    growOutput(outputCapacity * 2)
  }
}

/** Calls an export that writes text into the shared output buffer from one text input. */
function callText(invoke: (input: number, length: number, out: number, outLength: number) => number, text: string): string {
  const input = writeText(text)
  return callOut((out, outLength) => invoke(input.pointer, input.length, out, outLength))
}

function bool(value: number): boolean {
  return value !== 0
}

/** JSON for Blood, keeping non-finite numbers visible instead of turning them into null. */
export function jsonForBlood(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) =>
    typeof item === "number" && !Number.isFinite(item) ? { __aboiteauNonFiniteNumber__: true } : item) ?? "null"
}

export const backend = {
  budgetExceeded(spentUsd: number, budgetUsd: number): boolean {
    return bool(exports.budget_exceeded(spentUsd, budgetUsd))
  },
  nextBudgetReset(now: number): number {
    return exports.next_budget_reset(now)
  },
  retryAfterSeconds(value: string, max: number): number {
    const input = writeText(value)
    return exports.retry_after_seconds(input.pointer, input.length, max)
  },
  decideContainerLease(request: LeaseDecisionInput): LeaseDecisionJson {
    const raw = callOut((out, outLength) => {
      const input = writeText(JSON.stringify(request))
      return exports.decide_container_lease(input.pointer, input.length, out, outLength)
    })
    return JSON.parse(raw) as LeaseDecisionJson
  },
  capacityError(): string {
    return callOut((out, outLength) => exports.capacity_error(out, outLength))
  },
  capacityRetryMs(): number {
    return exports.capacity_retry_ms()
  },
  blockedQueueRetryMs(): number {
    return exports.blocked_queue_retry_ms()
  },
  defaultQueueCapacity(): number {
    return exports.default_queue_capacity()
  },
  maxQueueCapacity(): number {
    return exports.max_queue_capacity()
  },
  queueRetryDelay(dispatched: boolean, pollMs: number): number {
    return exports.queue_retry_delay(dispatched ? 1 : 0, pollMs)
  },
  queueCapacity(value: number): number {
    return exports.queue_capacity(value)
  },
  isCapacityRejection(message: string): boolean {
    const input = writeText(message)
    return bool(exports.is_capacity_rejection(input.pointer, input.length))
  },
  plaintextArchivesAllowed(masterPresent: boolean, allowPlaintext: string): boolean {
    const input = writeText(allowPlaintext)
    return bool(exports.plaintext_archives_allowed(masterPresent ? 1 : 0, input.pointer, input.length))
  },
  encryptionRequired(masterPresent: boolean, allowPlaintext: string): boolean {
    const input = writeText(allowPlaintext)
    return bool(exports.encryption_required(masterPresent ? 1 : 0, input.pointer, input.length))
  },
  slowSubscriberBytes(): number {
    return exports.slow_subscriber_bytes()
  },
  isSlowSubscriber(desiredSize: number, present: boolean): boolean {
    return bool(exports.is_slow_subscriber(desiredSize, present ? 1 : 0))
  },
  decideSecretRead(input: unknown, jsLength: number, allowed: string[]): number {
    const value = JSON.stringify({ value: input, length: jsLength, allowed }) ?? "null"
    const encoded = writeText(value)
    return exports.decide_secret_read(encoded.pointer, encoded.length)
  },
  constantTimeEqual(a: string, b: string): boolean {
    const pair = writePair(a, b)
    return bool(exports.constant_time_equal(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  bearerAuthorized(header: string, token: string): boolean {
    const pair = writePair(header, token)
    return bool(exports.bearer_authorized(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  bytesToHex(input: Uint8Array): string {
    const source = writeBytes(input)
    return callOut((out, outLength) => exports.bytes_to_hex(source.pointer, source.length, out, outLength))
  },
  safeArchiveMembers(list: string): boolean {
    const input = writeText(list)
    return bool(exports.safe_archive_members(input.pointer, input.length))
  },
  safeRelativeLink(target: string): boolean {
    const input = writeText(target)
    return bool(exports.safe_relative_link(input.pointer, input.length))
  },
  linkStaysInside(root: string, target: string): boolean {
    const pair = writePair(root, target)
    return bool(exports.link_stays_inside(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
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
    const raw = callText((input, length, out, outLength) => exports.cron_parse(input, length, out, outLength), expression)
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
    return bool(exports.cron_matches_masks(
      input.monthsMask, input.daysMask, input.weekMask, input.either ? 1 : 0,
      input.month, input.day, input.weekday))
  },
  internetHostname(hostname: string): string | undefined {
    const input = writeText(hostname)
    try {
      return callOut((out, outLength) => exports.internet_hostname(input.pointer, input.length, out, outLength))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  parseInternetPolicy(input: unknown): PolicyParseResultJson {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      exports.parse_internet_policy(pointer, length, out, outLength), text)
    return JSON.parse(raw) as PolicyParseResultJson
  },
  allowsInternetHost(policies: unknown, hostname: string): boolean {
    const policyText = JSON.stringify(policies) ?? "null"
    const combined = writePair(policyText, hostname)
    return bool(exports.allows_internet_host(
      combined.firstPointer, combined.firstLength, combined.secondPointer, combined.secondLength))
  },
  internetPolicy(settings: unknown): { mode: "on" | "off" | "filtered"; hosts: string[] }[] | undefined {
    const text = JSON.stringify(settings) ?? "null"
    const input = writeText(text)
    try {
      const raw = callOut((out, outLength) => exports.internet_policy(input.pointer, input.length, out, outLength))
      return JSON.parse(raw) as { mode: "on" | "off" | "filtered"; hosts: string[] }[]
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  slackActorVerdict(input: unknown): number {
    const encoded = writeText(JSON.stringify(input) ?? "null")
    return exports.slack_actor_verdict(encoded.pointer, encoded.length)
  },
  slackChannelAllowlisted(allowed: string | undefined, channel: string | undefined): boolean {
    const pair = writePair(allowed ?? "", channel ?? "")
    return bool(exports.slack_channel_allowlisted(
      pair.firstPointer, pair.firstLength, allowed === undefined ? 0 : 1,
      pair.secondPointer, pair.secondLength, channel === undefined ? 0 : 1))
  },
  approvalVerdict(input: unknown): number {
    const encoded = writeText(JSON.stringify(input) ?? "null")
    return exports.approval_verdict(encoded.pointer, encoded.length)
  },
  evaluateAlerts(input: unknown): AlertJson[] {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      exports.evaluate_alerts(pointer, length, out, outLength), text)
    return JSON.parse(raw) as AlertJson[]
  },
  recommendModel(modelsJson: string): number {
    const input = writeText(modelsJson)
    return exports.recommend_model(input.pointer, input.length)
  },
  findModel(modelsJson: string, reference: string): number {
    const pair = writePair(modelsJson, reference)
    return exports.find_model(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength)
  },
  groupModels(modelsJson: string): { provider: string; indices: number[] }[] {
    const raw = callText((pointer, length, out, outLength) =>
      exports.group_models(pointer, length, out, outLength), modelsJson)
    return JSON.parse(raw) as { provider: string; indices: number[] }[]
  },
  workOrderDetailLimit(): number {
    return exports.work_order_detail_limit()
  },
  workOrderGoalLimit(): number {
    return exports.work_order_goal_limit()
  },
  parseWorkOrder(input: unknown): WorkOrderOutputJson {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      exports.parse_work_order(pointer, length, out, outLength), text)
    return JSON.parse(raw) as WorkOrderOutputJson
  },
  parseMessageWorkOrder(input: unknown): WorkOrderOutputJson {
    const text = JSON.stringify(input) ?? "null"
    const raw = callText((pointer, length, out, outLength) =>
      exports.parse_message_work_order(pointer, length, out, outLength), text)
    return JSON.parse(raw) as WorkOrderOutputJson
  },
  workOrderPrompt(goal: string, order: unknown): string {
    const orderText = JSON.stringify(order) ?? "null"
    const pair = writePair(goal, orderText)
    return callOut((out, outLength) =>
      exports.work_order_prompt(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
  },
  observeMessages(query: unknown): ObserveResultJson {
    const raw = callText((input, length, out, outLength) =>
      exports.messages_observe(input, length, out, outLength), jsonForBlood(query))
    return JSON.parse(raw) as ObserveResultJson
  },
  printable(value: string): boolean {
    const input = writeText(value)
    return bool(exports.printable(input.pointer, input.length))
  },
  isTurnModel(value: unknown): boolean {
    const text = JSON.stringify(value) ?? "null"
    const input = writeText(text)
    return bool(exports.is_turn_model(input.pointer, input.length))
  },
  sseParse(buffer: string, chunk: string): SseParseResultJson {
    const left = encoder.encode(buffer)
    const right = encoder.encode(chunk)
    const pair = writeBytesPair(left, right)
    const raw = callOut((out, outLength) =>
      exports.sse_parse(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
    return JSON.parse(raw) as SseParseResultJson
  },
  checkedEditText(utf16le: Uint8Array): number {
    if (utf16le.byteLength > 0) {
      growInput(utf16le.byteLength)
      new Uint8Array(exports.memory.buffer, inputPointer, utf16le.byteLength).set(utf16le)
    }
    return exports.checked_edit_text(inputPointer, utf16le.byteLength)
  },
  maxEditFileBytes(): number {
    return exports.max_edit_file_bytes()
  },
  agentToolAllowed(origin: string, allowed: string, key: string): boolean {
    const input = writeText(JSON.stringify({ origin, allowed, key }))
    return bool(exports.agent_tool_allowed(input.pointer, input.length))
  },
  workspaceStatusAllowed(origin: string, key: string): boolean {
    const input = writeText(JSON.stringify({ origin, key }))
    return bool(exports.workspace_status_allowed(input.pointer, input.length))
  },
  advertisedHead(bytes: Uint8Array, branch: string): string | null | undefined {
    const pair = writeBytesPair(bytes, encoder.encode(branch))
    try {
      const head = callOut((out, outLength) =>
        exports.advertised_head(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
      return head.length === 0 ? null : head
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  formatSse(event: unknown, seqPresent: boolean, seq: number): string {
    return callText((input, length, out, outLength) =>
      exports.format_sse(input, length, out, outLength), jsonForBlood({ event, seq_present: seqPresent, seq }))
  },
  toMillis(value: number): number {
    return exports.to_millis(value)
  },
  turnMessagesStart(query: unknown): number {
    const input = writeText(jsonForBlood(query))
    return exports.turn_messages_start(input.pointer, input.length)
  },
  latestAssistantReply(query: unknown): string {
    return callText((input, length, out, outLength) =>
      exports.latest_assistant_reply(input, length, out, outLength), jsonForBlood(query))
  },
  lastTurnPair(query: unknown): TurnPairJson {
    const raw = callText((input, length, out, outLength) =>
      exports.last_turn_pair(input, length, out, outLength), jsonForBlood(query))
    return JSON.parse(raw) as TurnPairJson
  },
  isSettled(query: unknown): boolean {
    const input = writeText(jsonForBlood(query))
    return bool(exports.is_settled(input.pointer, input.length))
  },
  turnFailure(query: unknown): TurnFailureJson {
    const raw = callText((input, length, out, outLength) =>
      exports.turn_failure(input, length, out, outLength), jsonForBlood(query))
    return JSON.parse(raw) as TurnFailureJson
  },
  latestToolActivityAt(query: unknown): number {
    const input = writeText(jsonForBlood(query))
    return exports.latest_tool_activity_at(input.pointer, input.length)
  },
  failureKey(atPresent: boolean, at: number, message: string): string {
    const input = writeText(message)
    return callOut((out, outLength) =>
      exports.failure_key(atPresent ? 1 : 0, at, input.pointer, input.length, out, outLength))
  },
  durableUsageEvent(event: unknown, expected: string): UsageEventResultJson {
    const text = jsonForBlood({ event: event === undefined ? null : event, expected })
    const raw = callText((input, length, out, outLength) =>
      exports.durable_usage_event(input, length, out, outLength), text)
    return JSON.parse(raw) as UsageEventResultJson
  },
  reconcileUsageCost(parts: unknown[]): ReconciledUsageCostJson {
    const raw = callText((input, length, out, outLength) =>
      exports.reconcile_usage_cost(input, length, out, outLength), jsonForBlood(parts))
    return JSON.parse(raw) as ReconciledUsageCostJson
  },
  parseGitHubReviewEvent(payload: unknown): ParseEventResultJson {
    const raw = callText((input, length, out, outLength) =>
      exports.parse_github_review_event(input, length, out, outLength), jsonForBlood(payload))
    return JSON.parse(raw) as ParseEventResultJson
  },
  matchGitHubReviewState(rule: unknown, state: unknown, requested: boolean): GitHubReviewMatchJson {
    const raw = callText((input, length, out, outLength) =>
      exports.match_github_review_state(input, length, out, outLength),
    jsonForBlood({ rule, state, requested }))
    return JSON.parse(raw) as GitHubReviewMatchJson
  },
  matchGitHubReview(rule: unknown, event: unknown): GitHubReviewMatchJson {
    const raw = callText((input, length, out, outLength) =>
      exports.match_github_review(input, length, out, outLength), jsonForBlood({ rule, event }))
    return JSON.parse(raw) as GitHubReviewMatchJson
  },
  revalidateGitHubReview(rule: unknown, event: unknown, currentState: unknown, requested: boolean): GitHubReviewMatchJson {
    const raw = callText((input, length, out, outLength) =>
      exports.revalidate_github_review(input, length, out, outLength),
    jsonForBlood({ rule, event, currentState, requested }))
    return JSON.parse(raw) as GitHubReviewMatchJson
  },
  githubReviewOccurrenceIdentity(ruleID: string, repositoryID: number, pullNumber: number, headSHA: string): string | undefined {
    try {
      return callOut((out, outLength) => {
        const input = writeText(JSON.stringify({ ruleID, repositoryID, pullNumber, headSHA }))
        return exports.github_review_occurrence_identity(input.pointer, input.length, out, outLength)
      })
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  settlementBackoffAfterMs(): number {
    return exports.settlement_backoff_after_ms()
  },
  settlementStatus(input: unknown, now: number): SettlementStatusJson {
    const raw = callText((pointer, length, out, outLength) =>
      exports.settlement_status(pointer, length, now, out, outLength), jsonForBlood(input))
    return JSON.parse(raw) as SettlementStatusJson
  },
  isBranchConversation(key: string | undefined): boolean {
    const input = writeText(key ?? "")
    return bool(exports.is_branch_conversation(input.pointer, input.length, key === undefined ? 0 : 1))
  },
  safeDecode(value: string): string | undefined {
    try {
      return callText((pointer, length, out, outLength) =>
        exports.safe_decode(pointer, length, out, outLength), value)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  publicationBlockReason(blocked: unknown): string {
    return callText((pointer, length, out, outLength) =>
      exports.publication_block_reason(pointer, length, out, outLength), jsonForBlood(blocked))
  },
  parsePublicationReceipt(value: unknown): PublicationReceiptResultJson {
    const raw = callText((pointer, length, out, outLength) =>
      exports.parse_publication_receipt(pointer, length, out, outLength), jsonForBlood(value))
    return JSON.parse(raw) as PublicationReceiptResultJson
  },
  validatePublicationString(value: unknown, pattern: number): string | undefined {
    try {
      return callText((pointer, length, out, outLength) =>
        exports.validate_publication_string(pointer, length, pattern, out, outLength), jsonForBlood(value))
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  validatePublicationInteger(value: unknown, minimum: number): number {
    const input = writeText(jsonForBlood(value))
    return exports.validate_publication_integer(input.pointer, input.length, minimum)
  },
  validatePublicationBoolean(value: unknown): number {
    const input = writeText(jsonForBlood(value))
    return exports.validate_publication_boolean(input.pointer, input.length)
  },
}
