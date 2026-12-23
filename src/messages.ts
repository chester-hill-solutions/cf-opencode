/** Message-shape helpers shared by the reply pump and its tests. The parsing and selection run in blood/backend/messages.blood. */
import { backend } from "./blood/backend"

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
  error?: { type?: string; message?: string } | string
  /** Spend for this step, when the runtime reports it. */
  cost?: number
  tokens?: { input?: number; output?: number }
}

function query(messages: MessageInfo[], afterID?: string, runStartedAt?: number, now?: number) {
  return {
    messages,
    has_after: afterID !== undefined,
    after_id: afterID ?? "",
    has_run_started: runStartedAt !== undefined && Boolean(runStartedAt),
    run_started_at: now ?? runStartedAt ?? 0,
  }
}

/**
 * OpenCode timestamps are documented as milliseconds but some responses use
 * Unix seconds. Normalise before comparing with `Date.now()`.
 */
export function toMillis(value: number): number {
  return backend.toMillis(value)
}

/** Most recent bounded timestamp from a tool part in the current turn. */
export function latestToolActivityAt(messages: MessageInfo[], afterID?: string, now = Date.now()): number | undefined {
  const at = backend.latestToolActivityAt(query(messages, afterID, undefined, now))
  return Number.isNaN(at) ? undefined : at
}

/**
 * The messages that belong to the current turn. When the caller knows the last
 * assistant message from before the prompt, everything after it is this turn.
 * Otherwise fall back to everything after the latest user message.
 */
export function turnMessages(messages: MessageInfo[], afterID?: string): MessageInfo[] {
  const start = backend.turnMessagesStart(query(messages, afterID))
  return messages.slice(start)
}

/** All assistant text emitted during the current turn. */
export function latestAssistantReply(messages: MessageInfo[], afterID?: string): string {
  return backend.latestAssistantReply(query(messages, afterID))
}

/** The user prompt and the assistant reply that belong to the latest turn. */
export function lastTurnPair(messages: MessageInfo[]): { user: string; assistant: string } | undefined {
  const pair = backend.lastTurnPair(query(messages))
  return pair.present ? { user: pair.user, assistant: pair.assistant } : undefined
}

/** A run is settled once the current turn's latest assistant step completed. */
export function isSettled(messages: MessageInfo[], afterID?: string): boolean {
  return backend.isSettled(query(messages, afterID))
}

export interface TurnFailure {
  message: string
  /** Creation time of the failing message, for at-most-once delivery. */
  at?: number
  /** The failing message's id, so a retried step's error can be excluded. */
  id?: string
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
  const result = backend.turnFailure(query(messages, afterID, runStartedAt))
  if (!result.present) return undefined
  return {
    message: result.message,
    ...(result.at_present ? { at: result.at } : {}),
    ...(result.id_present ? { id: result.id } : {}),
  }
}

/** Stable identity for a failure, so a redelivered poll does not repeat it. */
export function failureKey(failure: TurnFailure): string {
  return backend.failureKey(failure.at !== undefined, failure.at ?? 0, failure.message)
}
