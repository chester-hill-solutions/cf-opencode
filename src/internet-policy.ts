/**
 * Sandbox Internet policy. Hostname validation, pattern compilation and matching
 * run in blood/backend/internet_policy.blood so no caller-supplied pattern can
 * reach a backtracking regular-expression engine.
 */
import { policyBackend as backend } from "./blood/api-policy"
import type { HarnessSettings } from "./settings"

export type InternetPolicy = { mode: "on" | "off" | "filtered"; hosts: string[] }

/**
 * Accept only plain, canonical ASCII DNS names with a nonnumeric final
 * label. Reject URLs, ambiguous IP forms and single-label search suffixes.
 */
export function internetHostname(hostname: string): string | undefined {
  return backend.internetHostname(hostname)
}

export function parseInternetPolicy(input: unknown): InternetPolicy | { error: string } {
  const result = backend.parseInternetPolicy(input)
  if (!result.ok) return { error: result.error }
  return { mode: result.policy.mode, hosts: result.policy.hosts }
}

export function allowsInternetHost(policies: InternetPolicy[], hostname: string): boolean {
  return backend.allowsInternetHost(policies, hostname)
}

export const openInternet = (): InternetPolicy => ({ mode: "on", hosts: [] })

/** An invalid stored restriction must never become an unrestricted startup. */
export function internetPolicy(settings: Pick<HarnessSettings, "internet" | "internetBounds">): InternetPolicy[] {
  const policies = backend.internetPolicy({
    internetBounds: settings.internetBounds,
    internet: settings.internet,
  })
  if (policies === undefined) throw new Error("Invalid sandbox Internet policy")
  return policies
}
