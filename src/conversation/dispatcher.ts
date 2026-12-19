/**
 * Pure conversation wake and claim decisions. No runtime dependencies.
 * Wiring: Worker ConversationScheduler uses decideJobClaim only; standalone
 * recovery uses decideDueWake/decideUnknownObservation and the wake index uses
 * decideWakeFence. Worker execution and observation retry remain Worker-owned.
 */

export type DueWakeDecision = "run" | "wait" | "refused-kind" | "stale-token" | "superseded"

export interface DueWakeInput {
  readonly supported: boolean
  readonly now: number
  readonly dueAt: number
  readonly tokenCurrent: boolean
  readonly ownerCurrent: boolean
}

/** Host-neutral due/token/owner decision currently wired in standalone wake/recovery; pure and independently testable. */
export function decideDueWake(input: DueWakeInput): DueWakeDecision {
  if (!input.supported) return "refused-kind"
  if (!input.tokenCurrent) return "stale-token"
  if (!input.ownerCurrent) return "superseded"
  return input.dueAt > input.now ? "wait" : "run"
}

export type WakeFenceDecision = "current" | "stale"

export interface WakeFenceInput {
  readonly entryGeneration: number
  readonly entryNonce: string
  readonly currentGeneration: number
  readonly currentNonce: string
}

/** A stale owner fence may not overwrite a newer wake; the current owner may adopt it. */
export function decideWakeFence(input: WakeFenceInput): WakeFenceDecision {
  return input.entryGeneration === input.currentGeneration && input.entryNonce === input.currentNonce
    ? "current"
    : "stale"
}

export const DEFAULT_UNKNOWN_OBSERVATION_RETRY_MS = 2_000
/** Five retry renewals are scheduled; the sixth unresolved observation stops. */
export const DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES = 5

export type UnknownObservationDecision =
  | { readonly action: "retry"; readonly attempts: number; readonly at: number }
  | { readonly action: "stop"; readonly attempts: number }

export interface UnknownObservationInput {
  readonly attempts: number
  readonly now: number
  readonly retryMs?: number
  readonly maxRetries?: number
}

/** Unknown receipt retries are bounded for the lifetime of one dispatched hold. */
export function decideUnknownObservation(input: UnknownObservationInput): UnknownObservationDecision {
  const retryMs = input.retryMs ?? DEFAULT_UNKNOWN_OBSERVATION_RETRY_MS
  const maxRetries = input.maxRetries ?? DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES
  if (!Number.isSafeInteger(retryMs) || retryMs < 0) throw new RangeError("Unknown observation retry delay is invalid")
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 1) throw new RangeError("Unknown observation retry cap is invalid")
  const attempts = Number.isSafeInteger(input.attempts) && input.attempts > 0 ? input.attempts : 0
  if (attempts >= maxRetries) return { action: "stop", attempts }
  return { action: "retry", attempts: attempts + 1, at: input.now + retryMs }
}

export interface JobClaimRecord {
  readonly epoch: number
  readonly claimID: string
  readonly until: number
}

export type JobClaimDecision =
  | { readonly kind: "stale" }
  | { readonly kind: "active"; readonly until: number }
  | { readonly kind: "claimed"; readonly claim: JobClaimRecord }

export interface JobClaimInput {
  readonly currentEpoch: number | undefined
  readonly epoch: number
  readonly sealed: boolean
  readonly claim: JobClaimRecord | undefined
  readonly now: number
  readonly claimID: string
  readonly leaseMs: number
}

/** Shared Worker claim decision: stale epochs refuse, live claims wait, idle claims renew. */
export function decideJobClaim(input: JobClaimInput): JobClaimDecision {
  if (input.currentEpoch !== input.epoch || input.sealed) return { kind: "stale" }
  if (input.claim?.epoch === input.epoch && input.claim.until > input.now) {
    return { kind: "active", until: input.claim.until }
  }
  if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1) throw new RangeError("Job claim lease is invalid")
  return {
    kind: "claimed",
    claim: { epoch: input.epoch, claimID: input.claimID, until: input.now + input.leaseMs },
  }
}
