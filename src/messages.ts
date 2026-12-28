/** Message-shape helpers shared by the reply pump and its tests. The parsing and selection run in blood/backend/messages.blood. */
import { policyBackend } from "./blood/api-policy"
import { baseBackend } from "./blood/api-base"
import type { TurnFailureJson } from "./blood/types"

export interface MessageInfo {
  /** Stable message id; used to find the start of the current turn. */
  id?: string
  type?: string
  text?: string
  content?: Array<{
    type?: string
    text?: string
    time?: { created?: unknown; ran?: unknown; completed?: unknown }
  }>
  time?: { created?: number; completed?: number }
  finish?: string
  /** Provider/runtime failure attached to a terminal `idle` message. */
  error?: { type?: string; name?: string; code?: string; reason?: string; message?: string } | string
  /** Spend for this step, when the runtime reports it. */
  cost?: number
  tokens?: { input?: number; output?: number }
}

function query(messages: MessageInfo[], afterID?: string, runStartedAt?: number, now?: number) {
  // The Blood reader walks fields in document order with Cursor; keep the
  // message array last so scalar lookups never scan past it.
  return {
    has_after: afterID !== undefined,
    after_id: afterID ?? "",
    reply_has_after: afterID !== undefined,
    reply_after_id: afterID ?? "",
    has_run_started: runStartedAt !== undefined && Boolean(runStartedAt),
    run_started_at: runStartedAt ?? 0,
    now: now ?? runStartedAt ?? 0,
    messages,
  }
}

function projectFailure(messages: MessageInfo[], start: number, result: TurnFailureJson): TurnFailure | undefined {
  if (!result.present) return undefined
  const at = result.at_present ? result.at : undefined
  const id = result.id_present ? result.id : undefined
  const kind = selectedFailureKind(messages.slice(start), id, at)
  return {
    ...(kind ? { kind } : {}),
    message: result.message,
    ...(result.at_present ? { at } : {}),
    ...(result.id_present ? { id } : {}),
  }
}

// Blood selects the last failing assistant before falling back to idle.
// Match the selected message even when neither error has an ID.
function selectedFailureKind(turn: MessageInfo[], id?: string, at?: number) {
  const assistant = turn.filter(item => item.type === "assistant" && item.error).at(-1)
  const source = assistant && assistant.id === id && assistant.time?.created === at
    ? assistant : turn.filter(item => item.type === "idle" && item.error).at(-1)
  return source?.error ? failureKindForError(source.error) : undefined
}

export interface TurnObservation {
  start: number
  reply: string
  settled: boolean
  failure: TurnFailure | undefined
  toolActivityAt: number | undefined
}

export interface ObserveTurnOptions {
  baseline: string | null
  replyBaseline?: string | null
  runStartedAt?: number
  now?: number
}

/**
 * One Blood call for every value the conversation poll reads from the same
 * message list: turn start, public reply, settlement, failure and tool activity.
 */
export function observeTurnMessages(messages: MessageInfo[], options: ObserveTurnOptions): TurnObservation {
  const baseline = options.baseline
  const replyBaseline = options.replyBaseline === undefined ? baseline : options.replyBaseline
  const result = policyBackend.observeMessages({
    has_after: baseline !== null,
    after_id: baseline ?? "",
    reply_has_after: replyBaseline !== null,
    reply_after_id: replyBaseline ?? "",
    has_run_started: options.runStartedAt !== undefined && Boolean(options.runStartedAt),
    run_started_at: options.runStartedAt ?? 0,
    now: options.now ?? Date.now(),
    messages,
  })
  return {
    start: result.start,
    reply: result.reply,
    settled: result.settled,
    failure: projectFailure(messages, result.start, result.failure),
    toolActivityAt: result.tool_activity_present ? result.tool_activity : undefined,
  }
}

/**
 * OpenCode timestamps are documented as milliseconds but some responses use
 * Unix seconds. Normalise before comparing with `Date.now()`.
 */
export function toMillis(value: number): number {
  return baseBackend.toMillis(value)
}

/** Most recent bounded timestamp from a tool part in the current turn. */
export function latestToolActivityAt(messages: MessageInfo[], afterID?: string, now = Date.now()): number | undefined {
  const at = baseBackend.latestToolActivityAt(query(messages, afterID, undefined, now))
  return Number.isNaN(at) ? undefined : at
}

/**
 * The messages that belong to the current turn. When the caller knows the last
 * assistant message from before the prompt, everything after it is this turn.
 * Otherwise fall back to everything after the latest user message.
 */
export function turnMessages(messages: MessageInfo[], afterID?: string): MessageInfo[] {
  const start = baseBackend.turnMessagesStart(query(messages, afterID))
  return messages.slice(start)
}

/** All assistant text emitted during the current turn. */
export function latestAssistantReply(messages: MessageInfo[], afterID?: string): string {
  return baseBackend.latestAssistantReply(query(messages, afterID))
}

/** The user prompt and the assistant reply that belong to the latest turn. */
export function lastTurnPair(messages: MessageInfo[]): { user: string; assistant: string } | undefined {
  const pair = baseBackend.lastTurnPair(query(messages))
  return pair.present ? { user: pair.user, assistant: pair.assistant } : undefined
}

/** A run is settled once the current turn's latest assistant step completed. */
export function isSettled(messages: MessageInfo[], afterID?: string): boolean {
  return baseBackend.isSettled(query(messages, afterID))
}

export type TurnFailureKind = "denied_tool" | "intentional_end" | "transient_interruption" | "failure"

export interface TurnFailure {
  message: string
  /** Creation time of the failing message, for at-most-once delivery. */
  at?: number
  /** The failing message's id, so a retried step's error can be excluded. */
  id?: string
  /**
   * Structured kind derived from recognised runtime error payload tags. Legacy
   * message-only payloads and unrecognised structured tags leave this absent
   * and use the bounded text fallback.
   */
  kind?: TurnFailureKind
}

const TRANSIENT_TOKENS = new Set([
  "interrupted", "transient", "unavailable", "restart", "restarted", "recycled", "overloaded",
  "timeout", "timed_out", "aborted",
])
const TRANSIENT_REASON_TOKENS = new Set([
  "shutdown", "runtime", "transient", "restart", "restarted", "interrupted", "unavailable",
  "overloaded", "timeout",
])
const TRANSIENT_ACTIVITY = new Set([
  "shutdown", "interrupted", "restart", "restarted", "recycled", "unavailable", "overloaded",
  "timeout", "timed_out", "aborted",
])
const RUNTIME_CONTEXT = new Set(["runtime", "container", "provider", "stream", "session", "step", "execution"])
const FAILURE_TOKENS = new Set([
  "invalid", "unauthorized", "unauthorised", "forbidden", "billing", "quota", "credits", "credit",
  "payment", "content_filter", "policy", "authentication", "credentials", "insufficient", "malformed",
])
const INTENTIONAL_TOKENS = new Set(["user", "client", "operator", "intentional"])
const INTENTIONAL_REASON_TOKENS = new Set([
  "user", "client", "operator", "stop", "stopped", "stopping", "cancel", "cancelled", "canceled",
  "abort", "aborted", "intentional",
])
const DENIED_ACTIONS = new Set(["denied", "rejected", "declined", "forbidden"])
const DENIED_TARGETS = new Set(["permission", "tool", "tools", "approval"])

interface FailureTags {
  reasonTokens: string[]
  tokenized: string[][]
  tokens: string[]
}

function structuredTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function failureTags(error: NonNullable<MessageInfo["error"]>): FailureTags | undefined {
  if (typeof error === "string") return undefined
  const values = [error.type, error.name, error.code, error.reason]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
  if (!values.length) return undefined
  const tokenized = values.map(structuredTokens).filter((parts) => parts.length > 0)
  const reasonTokens = typeof error.reason === "string" ? structuredTokens(error.reason) : []
  return { reasonTokens, tokenized, tokens: tokenized.flat() }
}

function hasAny(tokens: readonly string[], allowed: ReadonlySet<string>): boolean {
  return tokens.some((token) => allowed.has(token))
}

function hasTokenPair(tokenized: readonly string[][], first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  return tokenized.some((parts) => hasAny(parts, first) && hasAny(parts, second))
}

function isIntentionalFailure(tags: FailureTags): boolean {
  return hasAny(tags.tokens, INTENTIONAL_TOKENS) || hasAny(tags.reasonTokens, INTENTIONAL_REASON_TOKENS)
}

function isDeniedFailure(tags: FailureTags): boolean {
  return hasTokenPair(tags.tokenized, DENIED_ACTIONS, DENIED_TARGETS)
}

function isTransientFailure(tags: FailureTags): boolean {
  if (hasAny(tags.reasonTokens, TRANSIENT_REASON_TOKENS)) return true
  if (hasAny(tags.tokens, TRANSIENT_TOKENS)) return true
  if (hasTokenPair(tags.tokenized, RUNTIME_CONTEXT, TRANSIENT_ACTIVITY)) return true
  if (hasTokenPair(tags.tokenized, new Set(["rate"]), new Set(["limit", "limited"]))) return true
  return hasTokenPair(tags.tokenized, new Set(["container", "runtime"]), new Set(["stopped"]))
}

function isGenericFailure(tags: FailureTags): boolean {
  if (hasAny(tags.tokens, FAILURE_TOKENS)) return true
  if (hasTokenPair(tags.tokenized, new Set(["content"]), new Set(["filter"]))) return true
  if (hasTokenPair(tags.tokenized, new Set(["model"]), new Set(["not", "unknown", "unavailable"]))) return true
  return hasTokenPair(tags.tokenized, new Set(["not"]), new Set(["found"]))
}

/** Classify only explicit structured error tags; never infer intent from prose here. */
function failureKindForError(error: NonNullable<MessageInfo["error"]>): TurnFailureKind | undefined {
  const tags = failureTags(error)
  if (!tags) return undefined
  if (isIntentionalFailure(tags)) return "intentional_end"
  if (isDeniedFailure(tags)) return "denied_tool"
  if (isGenericFailure(tags)) return "failure"
  if (isTransientFailure(tags)) return "transient_interruption"
  return undefined
}
/**
 * A turn can also end without an assistant message: a provider that cannot
 * route the model (or a runtime fault) ends the session with a terminal `idle`
 * message carrying an `error`. Settlement has to accept that too, otherwise the
 * conversation stays `running` forever.
 *
 * `runStartedAt` scopes the check to the current run: an `idle` message can sit
 * after the baseline assistant of the previous turn, so a timestamp guard keeps
 * a stale failure from settling the next turn.
 */
export function turnFailure(
  messages: MessageInfo[],
  afterID?: string,
  runStartedAt?: number,
): TurnFailure | undefined {
  const input = query(messages, afterID, runStartedAt)
  const result = baseBackend.turnFailure(input)
  return result.present ? projectFailure(messages, baseBackend.turnMessagesStart(input), result) : undefined
}

/** Stable identity for a failure, so a redelivered poll does not repeat it. */
export function failureKey(failure: TurnFailure): string {
  return baseBackend.failureKey(failure.at !== undefined, failure.at ?? 0, failure.message)
}
