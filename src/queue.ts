/**
 * Queue helpers. The capacity policy runs in blood/backend/queue.blood so it is
 * testable without a Durable Object.
 */
import { baseBackend as backend } from "./blood/api-base"

/** Error raised when the container lease cap has no free slot. */
export const CAPACITY_ERROR = backend.capacityError() as "container capacity reached"

/** Retry cadence while the cap is full. Leases outlive a turn, so keep waiting. */
export const CAPACITY_RETRY_MS = backend.capacityRetryMs() as 30000

/** Retry cadence while a dispatched turn still holds the conversation. */
export const BLOCKED_QUEUE_RETRY_MS = backend.blockedQueueRetryMs() as 60000

/**
 * A dispatched reservation blocks every drain until its own turn settles, and
 * settlement schedules the next admission wake. Retrying the refusal at the
 * normal poll cadence therefore repeats a decision that cannot have changed.
 */
export function queueRetryDelay(
  state: { budgetReservation?: { dispatched?: boolean } },
  pollMs: number,
): number {
  return backend.queueRetryDelay(Boolean(state.budgetReservation?.dispatched), pollMs)
}

/** Maximum configurable FIFO depth; invalid values fall back to the default. */
export const DEFAULT_QUEUE_CAPACITY = backend.defaultQueueCapacity() as 10
export const MAX_QUEUE_CAPACITY = backend.maxQueueCapacity() as 100

export function queueCapacity(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_QUEUE_CAPACITY
  const value = typeof raw === "number" ? raw : Number(raw)
  return backend.queueCapacity(value)
}

/**
 * Is this failure "no container slot right now" rather than a broken prompt?
 * Capacity pressure must not consume the bounded prompt-retry budget, or a
 * message can be dropped while a slot is still about to free up.
 */
export function isCapacityRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "")
  return backend.isCapacityRejection(message)
}
