/**
 * Shared mode and containment contract for the hosted GitHub inspection pilot.
 *
 * `VAULT_GITHUB_CONSENT` is backwards-compatible: only "1" activates the
 * pilot, "paused" is explicit operator containment, and every other value
 * (including unset) is the legacy default-off mode. Pause/containment helpers
 * stay pure so Worker routes, DO brokers, Settings and tests agree.
 */

export type GithubConsentMode = "off" | "active" | "paused"

export interface GithubConsentEnv {
  VAULT_GITHUB_CONSENT?: string
}

export const GITHUB_CONSENT_CONTAINMENT_KEY = "github:consent-containment"
export const GITHUB_CONSENT_PAUSED_CODE = "pilot_paused"

export interface GithubConsentContainment {
  readonly epoch: number
  readonly paused: boolean
}

export function githubConsentMode(env: GithubConsentEnv): GithubConsentMode {
  if (env.VAULT_GITHUB_CONSENT === "paused") return "paused"
  if (env.VAULT_GITHUB_CONSENT === "1") return "active"
  return "off"
}

export function githubConsentConfigured(env: GithubConsentEnv): boolean {
  return githubConsentMode(env) !== "off"
}

export function githubConsentActive(env: GithubConsentEnv): boolean {
  return githubConsentMode(env) === "active"
}

export function githubConsentPaused(env: GithubConsentEnv): boolean {
  return githubConsentMode(env) === "paused"
}

export function parseGithubConsentContainment(value: unknown): GithubConsentContainment | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 2 || typeof record.paused !== "boolean") return undefined
  if (typeof record.epoch !== "number" || !Number.isSafeInteger(record.epoch) || record.epoch < 0) return undefined
  return { epoch: record.epoch, paused: record.paused }
}

export function effectiveGithubConsentPolicyRevision(
  baseRevision: string,
  containment: GithubConsentContainment | undefined,
): string {
  const epoch = containment?.epoch ?? 0
  return epoch === 0 ? baseRevision : baseRevision + ":containment:" + epoch
}

export function isGithubCredentialUseBody(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    (value as { provider?: unknown }).provider === "github")
}

export async function requestUsesGithubCredential(request: Request): Promise<boolean> {
  const value: unknown = await request.clone().json().catch(() => undefined)
  return isGithubCredentialUseBody(value)
}

export function githubConsentPausedResponse(message = "GitHub repository inspection is paused by the operator."): Response {
  return Response.json({ error: message, code: GITHUB_CONSENT_PAUSED_CODE }, {
    status: 423,
    headers: { "cache-control": "private, no-store" },
  })
}
