/** Message-shape helpers shared by the reply pump and its tests. */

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

/**
 * OpenCode timestamps are documented as milliseconds but some responses use
 * Unix seconds. Normalise before comparing with `Date.now()`.
 */
export function toMillis(value: number): number {
  return value < 1e12 ? value * 1000 : value
}

const MIN_TOOL_ACTIVITY_AT = Date.UTC(2000, 0, 1)
const TOOL_ACTIVITY_FUTURE_SKEW_MS = 5 * 60_000

function validToolTimestamp(value: unknown, now: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  const at = toMillis(value)
  return Number.isFinite(at) && at >= MIN_TOOL_ACTIVITY_AT && at <= now + TOOL_ACTIVITY_FUTURE_SKEW_MS ? at : undefined
}

function toolPartActivityAt(part: NonNullable<MessageInfo["content"]>[number], now: number): number | undefined {
  if (part?.type !== "tool") return undefined
  let latest: number | undefined
  for (const value of [part.time?.created, part.time?.ran, part.time?.completed]) {
    const at = validToolTimestamp(value, now)
    if (at !== undefined && (latest === undefined || at > latest)) latest = at
  }
  return latest
}

/** Most recent bounded timestamp from a tool part in the current turn. */
export function latestToolActivityAt(messages: MessageInfo[], afterID?: string, now = Date.now()): number | undefined {
  let latest: number | undefined
  for (const message of turnMessages(messages, afterID)) {
    if (message.type !== "assistant") continue
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const at = toolPartActivityAt(part, now)
      if (at !== undefined && (latest === undefined || at > latest)) latest = at
    }
  }
  return latest
}

/**
 * Assistant finishes that mean the turn is over. `tool-calls` is deliberately
 * absent: an assistant step that hands off to tools is followed by another
 * assistant step, so settling on it would cut a multi-step turn short.
 */
const TERMINAL_FINISH = new Set(["stop", "length", "content-filter", "error", "unknown"])

/**
 * The messages that belong to the current turn. When the caller knows the last
 * assistant message from before the prompt, everything after it is this turn.
 * Otherwise fall back to everything after the latest user message.
 */
export function turnMessages(messages: MessageInfo[], afterID?: string): MessageInfo[] {
  if (afterID) {
    const index = messages.findIndex((message) => message.id === afterID)
    if (index >= 0) return messages.slice(index + 1)
  }
  let lastUser = -1
  for (let i = 0; i < messages.length; i++) if (messages[i]?.type === "user") lastUser = i
  return messages.slice(lastUser + 1)
}

/** All assistant text emitted during the current turn. */
export function latestAssistantReply(messages: MessageInfo[], afterID?: string): string {
  return turnMessages(messages, afterID)
    .filter((message) => message.type === "assistant")
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n\n")
    .trim()
}

/** The user prompt and the assistant reply that belong to the latest turn. */
export function lastTurnPair(messages: MessageInfo[]): { user: string; assistant: string } | undefined {
  let lastUser = -1
  for (let i = 0; i < messages.length; i++) if (messages[i]?.type === "user") lastUser = i
  if (lastUser < 0) return undefined
  const user = textOf(messages[lastUser])
  const assistant = messages.slice(lastUser + 1)
    .filter((message) => message.type === "assistant")
    .map((message) => textOf(message))
    .filter((text) => text.length > 0)
    .join("\n\n")
    .trim()
  return user && assistant ? { user, assistant } : undefined
}

function textOf(message: MessageInfo | undefined): string {
  const parts = Array.isArray(message?.content) ? message.content : []
  return parts
    .filter((part): part is { type?: string; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

/** A run is settled once the current turn's latest assistant step completed. */
export function isSettled(messages: MessageInfo[], afterID?: string): boolean {
  const assistant = turnMessages(messages, afterID)
    .filter((message) => message.type === "assistant")
    .at(-1)
  if (!assistant) return false
  const completed = Boolean(assistant.time?.completed)
  if (!completed && !assistant.finish) return false
  return assistant.finish ? TERMINAL_FINISH.has(assistant.finish) : completed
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
  const turn = turnMessages(messages, afterID)

  // A step that failed still produces a terminal assistant message with an
  // empty body, so settlement succeeds with nothing to deliver. Surface the
  // attached error instead of going quiet.
  const assistant = turn
    .filter((message) => message.type === "assistant" && message.error)
    .at(-1)
  if (assistant?.error) {
    const at = assistant.time?.created
    if (!runStartedAt || typeof at !== "number" || toMillis(at) >= runStartedAt) {
      return recordTurnFailure(assistant.error, at, assistant.id)
    }
  }

  const idle = turn.filter((message) => message.type === "idle" && message.error).at(-1)
  if (!idle?.error) return undefined
  const at = idle.time?.created
  if (runStartedAt && typeof at === "number" && toMillis(at) < runStartedAt) return undefined
  return recordTurnFailure(idle.error, at, idle.id)
}

function recordTurnFailure(
  error: NonNullable<MessageInfo["error"]>,
  at: number | undefined,
  id: string | undefined,
): TurnFailure {
  const kind = failureKindForError(error)
  return { message: errorText(error), at, id, ...(kind ? { kind } : {}) }
}

function errorText(error: NonNullable<MessageInfo["error"]>): string {
  const message =
    typeof error === "string" ? error : (error.message ?? error.type ?? "run failed")
  return message || "run failed"
}

/** Stable identity for a failure, so a redelivered poll does not repeat it. */
export function failureKey(failure: TurnFailure): string {
  return `${failure.at ?? "unknown"}:${failure.message}`
}
