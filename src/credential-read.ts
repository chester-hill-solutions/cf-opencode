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
import { credential } from "./blood/api-vault-access"
import { logEvent } from "./log"
import type { SettingsHandle } from "./vault"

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
    if (credential.refused(res.ok)) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      const status = res.status
      const { event, fields } = credential.failure(false, Boolean(body.error))
      fields.key = key
      fields.status = status
      if (Object.hasOwn(fields, "reason")) fields.reason = body.error
      logEvent(event, fields)
      return undefined
    }
    const body = (await res.json()) as { value?: string | null }
    return body.value ?? undefined
  } catch (error) {
    const { event, fields } = credential.failure(true, error instanceof Error)
    fields.key = key
    fields.reason ??= (error as Error).message
    logEvent(event, fields)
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
  const failure = credential.write(response.ok)
  if (!failure) return
  failure.fields.key = key
  failure.fields.status = response.status
  logEvent(failure.event, failure.fields)
  throw new Error(failure.message)
}
