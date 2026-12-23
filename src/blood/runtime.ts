/**
 * WebAssembly host for the Blood backend: loads blood/backend/aboiteau_backend.wasm,
 * owns the reusable input/output scratch region and exposes the raw ABI helpers.
 * See docs/blood-backend.md.
 */
/// <reference path="./wasm-module.d.ts" />
import wasmModuleImport from "../../blood/backend/aboiteau_backend.wasm"

export class BloodRefusalError extends Error {
  constructor(readonly code: number) {
    super(`Blood backend refused the call (${code})`)
    this.name = "BloodRefusalError"
  }
}

export interface BloodExports {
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
  turn_retry_limit(): number
  turn_retry_delay(attempt: number): number
  turn_retry_reason(message: number, messageLength: number, out: number, outLength: number): number
  is_retryable_turn_failure(message: number, messageLength: number): number
  turn_retry_status(input: number, length: number, out: number, outLength: number): number
  parse_operator_reconciliation_proposal(input: number, length: number, out: number, outLength: number): number
  canonical_operator_quiescence_proof(input: number, length: number, out: number, outLength: number): number
  canonical_operator_reconciliation_proposal(input: number, length: number, out: number, outLength: number): number
  operator_receipt_key(receiptID: number, receiptLength: number, out: number, outLength: number): number
  operator_owner_key(conversationID: number, conversationLength: number, reservationID: number, reservationLength: number, out: number, outLength: number): number
  operator_coverage_key(conversationID: number, conversationLength: number, sessionID: number, sessionLength: number, assistantMessageID: number, assistantLength: number, out: number, outLength: number): number
  operator_overlap_warning_key(conversationID: number, conversationLength: number, sessionID: number, sessionLength: number, out: number, outLength: number): number
  parse_triage(input: number, length: number, out: number, outLength: number): number
  verify_triage_sections(input: number, length: number, out: number, outLength: number): number
  should_suggest(input: number, length: number): number
  render_triage_comment(input: number, length: number, out: number, outLength: number): number
  priority_variables(input: number, length: number, out: number, outLength: number): number
  slack_max_reply_bytes(): number
  slack_max_segment_chars(): number
  slack_max_segments(): number
  slack_max_segment_bytes(): number
  slack_fallback_text(out: number, outLength: number): number
  prepare_slack_reply_segments(input: number, length: number, out: number, outLength: number): number
  turn_timeout_ms(): number
  stale_settle_ms(): number
  stale_action(input: number, length: number): number
  workspace_sync_mode(input: number, length: number): number
  workspace_sync_commit(input: number, length: number): number
  workspace_sync_outcome(input: number, length: number): number
  is_onboarding_proxy_path(path: number, pathLength: number, method: number, methodLength: number): number
  has_connected_provider(input: number, length: number): number
  summarize_native_execution(input: number, length: number, out: number, outLength: number): number
  code_chat_text(input: number, length: number, out: number, outLength: number): number
  truncate_message(input: number, length: number, out: number, outLength: number): number
  code_chat_channel_kind(input: number, length: number): number
  automation_reason_text(input: number, length: number, out: number, outLength: number): number
  automation_reason_advice(out: number, outLength: number): number
  format_automation_slack_delivery(input: number, length: number, out: number, outLength: number): number
  repository_inspection_path(input: number, length: number, out: number, outLength: number): number
  repository_inspection_request(input: number, length: number, out: number, outLength: number): number
  workspace_patch_max_bytes(): number
  workspace_patch_header_max_bytes(): number
  parse_workspace_patch_revision(input: number, length: number, out: number, outLength: number): number
  workspace_patch_filename(commit: number, commitLength: number, out: number, outLength: number): number
  workspace_patch_header(input: number, length: number, out: number, outLength: number): number
  parse_workspace_patch(bytes: number, bytesLength: number, expected: number, expectedLength: number, expectedPresent: number, out: number, outLength: number): number
  allowed_from(out: number, outLength: number): number
  can_transition(from: number, fromLength: number, to: number, toLength: number): number
  is_conversation_lease_record(input: number, length: number): number
  is_fresh_legacy_alarm_migration(input: number, length: number): number
  is_container_idle_record(input: number, length: number): number
  is_embedded_marker(input: number, length: number): number
  is_embedded_session_owner_metadata(key: number, keyLength: number, value: number, valueLength: number): number
  parse_workspace_profile(input: number, length: number, out: number, outLength: number): number
  parse_workspace_discard_record(input: number, length: number, out: number, outLength: number): number
  parse_workspace_discard_alias(input: number, length: number, out: number, outLength: number): number
  parse_workspace_control_event(input: number, length: number, out: number, outLength: number): number
  workspace_control_event_key(input: number, length: number, out: number, outLength: number): number
  is_workspace_lifecycle_metadata(key: number, keyLength: number, value: number, valueLength: number): number
  feedback_report(input: number, length: number, out: number, outLength: number): number
  mrkdwn_escape(input: number, length: number, out: number, outLength: number): number
  chunk_text(input: number, length: number, limit: number, out: number, outLength: number): number
  format_slack_context(input: number, length: number, out: number, outLength: number): number
  parse_interaction_body(input: number, length: number, out: number, outLength: number): number
  email_from(input: number, length: number, out: number, outLength: number): number
  email_link(input: number, length: number, out: number, outLength: number): number
  verification_email(input: number, length: number, out: number, outLength: number): number
  password_reset_email(input: number, length: number, out: number, outLength: number): number
  parse_system_one(input: number, length: number, out: number, outLength: number): number
  memory_verdict(input: number, length: number, out: number, outLength: number): number
  has_memory_marker(input: number, length: number): number
  decision_trim(input: number, length: number, out: number, outLength: number): number
  sniff_image_mime(bytes: number, bytesLength: number): number
  check_slack_image_model(input: number, length: number, out: number, outLength: number): number
  format_slack_image_model_suggestions(input: number, length: number, out: number, outLength: number): number
  job_descriptor(kind: number, kindLength: number, out: number, outLength: number): number
  job_kind_for_function(fnName: number, fnLength: number, out: number, outLength: number): number
  parse_job_payload(input: number, length: number, out: number, outLength: number): number
  same_job_owner(input: number, length: number): number
  coalesced_job_time(input: number, length: number): number
  memory_team_chars(): number
  memory_user_chars(): number
  memory_entry_chars(): number
  memory_entry_limit(): number
  memory_valid_user(input: number, length: number): number
  memory_checked_text(input: number, length: number, out: number, outLength: number): number
  memory_scope_user(input: number, length: number, out: number, outLength: number): number
  memory_usage(input: number, length: number, out: number, outLength: number): number
  memory_render(input: number, length: number, out: number, outLength: number): number
  memory_add_check(input: number, length: number, out: number, outLength: number): number
  memory_parse_action(input: number, length: number, out: number, outLength: number): number
  rate_limit_client_key(direct: number, directLength: number, real: number, realLength: number, forwarded: number, forwardedLength: number, out: number, outLength: number): number
  parse_thread_request(input: number, length: number, out: number, outLength: number): number
  valid_thread_row(input: number, length: number): number
  valid_opencode_catalogue(input: number, length: number): number
  comparison_profile(input: number, length: number, out: number, outLength: number): number
  compare_retained_checks(input: number, length: number, out: number, outLength: number): number
  parse_workspace_revision(input: number, length: number, out: number, outLength: number): number
  parse_workspace_review_changes(input: number, length: number, out: number, outLength: number): number
  is_hidden_path_character(input: number, length: number): number
  workspace_github_ci_run_url(repository: number, repositoryLength: number, runId: number, attempt: number, out: number, outLength: number): number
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
export const wasm = instance.exports as BloodExports
wasm.__wasm_call_ctors()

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
  if (inputPointer !== 0) wasm.blood_free(inputPointer, inputCapacity)
  const next = Math.max(1024, inputCapacity * 2, needed)
  inputPointer = wasm.blood_alloc(next, 1) >>> 0
  if (inputPointer === 0) throw new Error("Blood backend: input allocation failed")
  inputCapacity = next
  return inputPointer
}

function growOutput(needed: number): number {
  if (needed <= outputCapacity) return outputPointer
  if (outputPointer !== 0) wasm.blood_free(outputPointer, outputCapacity)
  const next = Math.max(4096, outputCapacity * 2, needed)
  outputPointer = wasm.blood_alloc(next, 1) >>> 0
  if (outputPointer === 0) throw new Error("Blood backend: output allocation failed")
  outputCapacity = next
  return outputPointer
}

export function writeBytes(source: Uint8Array): { pointer: number; length: number } {
  const pointer = growInput(source.byteLength)
  if (source.byteLength > 0) new Uint8Array(wasm.memory.buffer, pointer, source.byteLength).set(source)
  return { pointer, length: source.byteLength }
}

export function writeText(text: string): { pointer: number; length: number } {
  return writeBytes(encoder.encode(text))
}

/** Writes both byte strings into one grown input region so neither pointer is freed. */
export function writeBytesPair(first: Uint8Array, second: Uint8Array): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  const pointer = growInput(first.byteLength + second.byteLength)
  const view = new Uint8Array(wasm.memory.buffer)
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
export function writePair(first: string, second: string): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  return writeBytesPair(encoder.encode(first), encoder.encode(second))
}

/** Writes three strings into one grown input region so no earlier pointer is freed. */
export function writeTriple(first: string, second: string, third: string): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
  thirdPointer: number
  thirdLength: number
} {
  const a = encoder.encode(first)
  const b = encoder.encode(second)
  const c = encoder.encode(third)
  const pointer = growInput(a.byteLength + b.byteLength + c.byteLength)
  const view = new Uint8Array(wasm.memory.buffer)
  view.set(a, pointer)
  view.set(b, pointer + a.byteLength)
  view.set(c, pointer + a.byteLength + b.byteLength)
  return {
    firstPointer: pointer,
    firstLength: a.byteLength,
    secondPointer: pointer + a.byteLength,
    secondLength: b.byteLength,
    thirdPointer: pointer + a.byteLength + b.byteLength,
    thirdLength: c.byteLength,
  }
}

/** UTF-8 encode a string for exports that need raw slice inputs. */
export function encodeText(text: string): Uint8Array {
  return encoder.encode(text)
}

function readText(pointer: number, length: number): string {
  return decoder.decode(new Uint8Array(wasm.memory.buffer, pointer, length))
}

/** Calls an export that writes text into the shared output buffer. */
export function callOut(invoke: (out: number, outLength: number) => number): string {
  for (;;) {
    growOutput(outputCapacity)
    const written = invoke(outputPointer, outputCapacity)
    if (written >= 0) return readText(outputPointer, written)
    if (written !== -1) throw new BloodRefusalError(written)
    growOutput(outputCapacity * 2)
  }
}

/** Calls an export that writes text into the shared output buffer from one text input. */
export function callText(invoke: (input: number, length: number, out: number, outLength: number) => number, text: string): string {
  const input = writeText(text)
  return callOut((out, outLength) => invoke(input.pointer, input.length, out, outLength))
}

export function bool(value: number): boolean {
  return value !== 0
}

/** JSON for Blood, keeping non-finite numbers visible instead of turning them into null. */
export function jsonForBlood(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) =>
    typeof item === "number" && !Number.isFinite(item) ? { __aboiteauNonFiniteNumber__: true } : item) ?? "null"
}
