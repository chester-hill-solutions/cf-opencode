/**
 * Which stored credentials the Settings DO may decrypt for a caller. The
 * decision runs in blood/backend/secret_read_policy.blood; the readable-key
 * list stays here beside the vault key names.
 *
 * The DO's `fetch` handler is not a public route — it is only reachable through
 * the `SETTINGS` binding — but until this list existed it decrypted whatever key
 * name the caller sent. Every conversation holds that stub, so "can read the
 * GitHub token" and "can read any credential the harness will ever store" were
 * the same permission. They are not the same permission.
 *
 * The list is deliberately tiny and explicit: a new reader is a reviewable edit
 * here, not an arbitrary key string at a call site. Provider credentials stay
 * unreadable by name until there is a use path that does not return the value.
 */
import { baseBackend as backend } from "./blood/api-base"
import { GITHUB_TOKEN_KEY } from "./vault"

/** Slack OAuth client secret; the only Slack credential readable by name. */
export const SLACK_CLIENT_SECRET_KEY = "slack.client_secret"

/** Credential names the Settings DO will decrypt. Nothing else. */
export const READABLE_SECRET_KEYS: ReadonlySet<string> = new Set([GITHUB_TOKEN_KEY, SLACK_CLIENT_SECRET_KEY])

export type SecretReadDecision =
  | { allowed: true; key: string }
  | { allowed: false; reason: "invalid-key" | "not-readable" }

/**
 * Decide whether a key may be decrypted, without touching the vault.
 *
 * Callers must run this before `vaultOrError()` so a refused name cannot be
 * turned into a vault error that distinguishes "unavailable" from "exists".
 */
export function decideSecretRead(key: unknown): SecretReadDecision {
  const length = typeof key === "string" ? key.length : -1
  const decision = backend.decideSecretRead(key, length, [...READABLE_SECRET_KEYS])
  if (decision === 2 && typeof key === "string") return { allowed: true, key }
  if (decision === 1) return { allowed: false, reason: "not-readable" }
  return { allowed: false, reason: "invalid-key" }
}
