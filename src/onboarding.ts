/**
 * Worker-side onboarding policy. Kept pure so the proxy allowlist and the
 * finish gate can be tested without a Worker or container. The allowlist and
 * connection check run in blood/backend/onboarding.blood.
 */
import { policyBackend as backend } from "./blood/api-policy"

/**
 * The onboarding proxy may only reach the control-server endpoints the setup
 * wizard actually uses. Everything else (`/configure`, `/start`, `/restore`,
 * `/seed-state`, `/checkpoint`, `/state-checkpoint`) is internal.
 */
export function isOnboardingProxyPath(path: string, method: string): boolean {
  return backend.isOnboardingProxyPath(path, method)
}

export interface IntegrationLike {
  connections?: unknown[]
}

/** A provider counts as connected only when it has at least one connection. */
export function hasConnectedProvider(integrations: IntegrationLike[]): boolean {
  return backend.hasConnectedProvider(integrations)
}
