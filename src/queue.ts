import type { SlackTarget, Transport } from "./state"

/**
 * Queue helpers, kept pure so capacity handling is testable without a
 * Durable Object.
 */

/** Error raised when the container lease cap has no free slot. */
export const CAPACITY_ERROR = "container capacity reached"

/** Retry cadence while the cap is full. Leases outlive a turn, so keep waiting. */
export const CAPACITY_RETRY_MS = 30_000

/** Retry cadence while a dispatched turn still holds the conversation. */
export const BLOCKED_QUEUE_RETRY_MS = 60_000

/**
 * A dispatched reservation blocks every drain until its own turn settles, and
 * settlement schedules the next admission wake. Retrying the refusal at the
 * normal poll cadence therefore repeats a decision that cannot have changed.
 */
export function queueRetryDelay(
  state: { budgetReservation?: { dispatched?: boolean } },
  pollMs: number,
): number {
  return state.budgetReservation?.dispatched ? BLOCKED_QUEUE_RETRY_MS : pollMs
}

/** Maximum configurable FIFO depth; invalid values fall back to the default. */
export const DEFAULT_QUEUE_CAPACITY = 10
export const MAX_QUEUE_CAPACITY = 100

export function queueCapacity(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_QUEUE_CAPACITY
  const value = typeof raw === "number" ? raw : Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= MAX_QUEUE_CAPACITY
    ? value
    : DEFAULT_QUEUE_CAPACITY
}

/**
 * Is this failure "no container slot right now" rather than a broken prompt?
 * Capacity pressure must not consume the bounded prompt-retry budget, or a
 * message can be dropped while a slot is still about to free up.
 */
export function isCapacityRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "")
  return message.includes(CAPACITY_ERROR)
}

/** One admission held while the container could not accept it. */
export interface QueuedMessage {
  /** Stable owner fence for its Lifecycle admission/retry intent. */
  id: string
  /** Stable FIFO ordering timestamp. */
  enqueuedAt: number
  /** Original admission transport. */
  source: Transport
  /**
   * The person's own message. This is what status, receipts and state expose:
   * never the composed dispatch prompt.
   */
  text: string
  /**
   * Composed prompt (memory, workspace brief, conversation context) used when
   * this entry is dispatched. Internal: strip it before returning state.
   */
  prompt?: string
  /** Optional request id used to return the same pending queue receipt. */
  idempotencyKey?: string
  /** Turn this entry will become once dispatched. */
  turnID?: string
  slack?: SlackTarget
  attempts: number
  /** When the next admission attempt is due. */
  nextAttemptAt?: number
  /** Why the last attempt failed, for operators. */
  lastError?: string
}

/** Legacy singleton queue shape accepted only while normalizing stored records. */
export interface LegacyQueuedMessage extends Partial<Pick<QueuedMessage, "id" | "enqueuedAt" | "source">> {
  text: string
  idempotencyKey?: string
  slack?: SlackTarget
  attempts: number
  nextAttemptAt?: number
  lastError?: string
}

/**
 * State safe to hand back to a caller or render in status. A queued entry keeps
 * the person's text and drops the composed dispatch prompt (soul, memory,
 * workspace brief and conversation context).
 */
export function publicConversationState<T extends { queue?: QueuedMessage[] }>(state: T): T {
  if (!state.queue?.length) return state
  return {
    ...state,
    queue: state.queue.map((entry) => {
      if (!entry.prompt) return entry
      const copy = { ...entry }
      delete copy.prompt
      return copy
    }),
  }
}

export type QueueEnqueueResult =
  | { kind: "enqueued"; id: string; position: number; depth: number; limit: number }
  | { kind: "queue_full" | "admission_in_progress"; depth: number; limit: number }
