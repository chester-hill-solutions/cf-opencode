/**
 * Reading one stored credential, and saying so when it cannot be read.
 *
 * Lives outside `conversation.ts` (which sits at its size budget) and outside
 * the vault route itself, because the caller is the one that has to decide what
 * a missing credential means. A read that fails silently is expensive: the
 * workspace clone simply runs unauthenticated and the only symptom is Git
 * asking for a username.
 *
 * The caller supplies the Settings DO: an agent conversation passes its own
 * agent-scoped one, never the legacy global DO.
 */
import { logEvent } from "./log"
import type { ReviewEvidenceCapability } from "./workspace-review-evidence"
import { GITHUB_TOKEN_KEY, type SettingsHandle } from "./vault"

/** Decrypt one stored credential through a Settings DO. */
export async function readCredential(
  settings: SettingsHandle,
  key: string,
): Promise<string | undefined> {
  try {
    const res = await settings.fetch("https://settings/secrets/get", {
      method: "POST",
      body: JSON.stringify({ key }),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      logEvent("credential.read.failed", {
        key,
        status: res.status,
        ...(body.error ? { reason: body.error } : {}),
      })
      return undefined
    }
    const body = (await res.json()) as { value?: string | null }
    return body.value ?? undefined
  } catch (error) {
    logEvent("credential.read.failed", {
      key,
      reason: error instanceof Error ? error.message : "unavailable",
    })
    return undefined
  }
}

/**
 * Write one credential into a Settings vault.
 *
 * The value is sent in the request body to the Durable Object and is never
 * logged here. A failed write says which key and status, never the value.
 */
export async function writeCredential(
  settings: SettingsHandle,
  key: string,
  value: string,
): Promise<void> {
  const response = await settings.fetch("https://settings/secrets/put", {
    method: "POST",
    body: JSON.stringify({ key, value }),
  })
  if (response.ok) return
  logEvent("credential.write.failed", { key, status: response.status })
  throw new Error("The vault did not accept the credential.")
}

interface StoredCodeCapability {
  resource: string
  login: string
  reviewEvidence: boolean
}

function storedEvidenceFlag(record: Record<string, unknown>): boolean | null {
  const keys = Object.keys(record)
  const hasEvidence = Object.hasOwn(record, "reviewEvidence")
  if (![2, 3].includes(keys.length) || hasEvidence !== (keys.length === 3)) return null
  if (!hasEvidence) return false
  return typeof record.reviewEvidence === "boolean" ? record.reviewEvidence : null
}

function storedConnection(value: unknown): { login: string; resource: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const { login, resource } = value as Record<string, unknown>
  return typeof login === "string" && typeof resource === "string" ? { login, resource } : undefined
}

function parseCodeCapability(value: unknown): StoredCodeCapability | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const reviewEvidence = storedEvidenceFlag(record)
  if (reviewEvidence === null || typeof record.revision !== "string" ||
      !/^(?:initial|[a-f0-9-]{36})$/.test(record.revision)) return undefined
  const connection = storedConnection(record.connection)
  return connection ? { ...connection, reviewEvidence } : undefined
}

/**
 * Read the owner's review-evidence opt-in from the same-repository code
 * connection. Missing, replaced, revoked or unreadable metadata stays off.
 * Kept self-contained so low-level credential reads do not import the Worker
 * connection graph.
 */
export async function readGitHubReviewEvidenceCapability(
  settings: SettingsHandle,
  repository: string,
): Promise<ReviewEvidenceCapability | undefined> {
  const prefix = "https://github.com/"
  if (!repository.startsWith(prefix)) return undefined
  const resource = repository.slice(prefix.length)
  if (!resource.includes("/")) return undefined
  try {
    const res = await settings.fetch("https://settings/github/code")
    if (!res.ok) return undefined
    const stored = parseCodeCapability(await res.json())
    if (!stored || stored.resource !== resource) return undefined
    return { enabled: stored.reviewEvidence, login: stored.login }
  } catch (error) {
    logEvent("credential.read.failed", {
      key: GITHUB_TOKEN_KEY,
      reason: error instanceof Error ? error.message : "unavailable",
    })
    return undefined
  }
}

/**
 * Decrypt the agent's code/publish credential only when it was connected for
 * this exact repository. Absence, replacement and revocation all fail closed.
 */
export async function readGitHubCredential(
  settings: SettingsHandle,
  repository: string,
): Promise<string | undefined> {
  if (!repository) return undefined
  try {
    const res = await settings.fetch("https://settings/github/code/credential", {
      method: "POST",
      body: JSON.stringify({ repository }),
    })
    if (!res.ok) {
      if (res.status !== 404) logEvent("credential.read.failed", { key: GITHUB_TOKEN_KEY, status: res.status })
      return undefined
    }
    const body = (await res.json()) as { token?: string | null }
    return typeof body.token === "string" && body.token ? body.token : undefined
  } catch (error) {
    logEvent("credential.read.failed", {
      key: GITHUB_TOKEN_KEY,
      reason: error instanceof Error ? error.message : "unavailable",
    })
    return undefined
  }
}
