/**
 * Published pure container-lease arithmetic, distinct from a credential lease.
 * The tenant/account quota authority (tenancy-quota.ts) now owns the atomic
 * lease store and caps; this decision helper remains for pure policy checks.
 * Blood implements the pure decision in blood/backend/leases.blood.
 */
import { baseBackend as backend } from "./blood/api-base"

export interface ContainerLease {
  id: string
  expiresAt: number
}

export type ContainerLeaseDecision =
  | { grant: true; expiresAt: number; active: number; refreshed: boolean }
  | { grant: false; active: number; retryAt: number }

export interface ContainerLeaseRequest {
  /** All stored leases, including expired ones. */
  leases: ContainerLease[]
  id: string
  now: number
  ttlMs: number
  cap: number
}

/**
 * Refresh a lease the caller already holds, grant one when a slot is free, or
 * refuse with the earliest expiry so the caller knows when to retry.
 */
export function decideContainerLease(request: ContainerLeaseRequest): ContainerLeaseDecision {
  const decision = backend.decideContainerLease({
    leases: request.leases,
    id: request.id,
    now: request.now,
    ttlMs: request.ttlMs,
    cap: request.cap,
  })
  if (decision.grant) {
    return { grant: true, expiresAt: decision.expiresAt, active: decision.active, refreshed: decision.refreshed }
  }
  return { grant: false, active: decision.active, retryAt: decision.retryAt }
}
