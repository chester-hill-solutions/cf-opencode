/**
 * Published pure container-lease arithmetic, distinct from a credential lease.
 * The tenant/account quota authority (tenancy-quota.ts) now owns the atomic
 * lease store and caps; this decision helper remains for pure policy checks.
 */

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
  const { id, now, ttlMs } = request
  const cap = Math.max(1, request.cap)
  const active = request.leases.filter((lease) => lease.expiresAt > now)

  const held = active.find((lease) => lease.id === id)
  if (held) return { grant: true, expiresAt: now + ttlMs, active: active.length, refreshed: true }

  if (active.length >= cap) {
    const retryAt = Math.min(...active.map((lease) => lease.expiresAt))
    return { grant: false, active: active.length, retryAt }
  }

  return { grant: true, expiresAt: now + ttlMs, active: active.length + 1, refreshed: false }
}
