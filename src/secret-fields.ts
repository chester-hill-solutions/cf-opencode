import { isSecretField, visibleFields, type Form, type FormAnswer } from "./slack-forms"

/**
 * Sealing a credential request.
 *
 * A form field whose key starts `secret:` carries a value the agent must never
 * see. The control plane writes it to the vault, then replies to the form with
 * `vault:<key>` so the agent receives a reference. Non-secret fields (a
 * username, an account id) pass through unchanged.
 *
 * Only namespaced vault keys are accepted. A form cannot overwrite the legacy
 * `github.token` or an unnamespaced record by choosing its own key.
 */

const VAULT_KEY = /^(?:provider|connection|credential):[a-z0-9][a-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/
const MAX_VAULT_KEY_LENGTH = 200
const MAX_SECRET_BYTES = 16 * 1024

export class SecretFieldError extends Error {}

export function secretVaultKey(fieldKey: string): string | undefined {
  if (!isSecretField({ key: fieldKey })) return undefined
  const key = fieldKey.slice("secret:".length)
  return key.length <= MAX_VAULT_KEY_LENGTH && VAULT_KEY.test(key) ? key : undefined
}

interface PlannedSecret {
  fieldKey: string
  vaultKey: string
  value: string
}

function planSecret(field: { key: string; title?: string; required?: boolean }, answer: FormAnswer, seen: Set<string>): PlannedSecret | undefined {
  const vaultKey = secretVaultKey(field.key)
  if (!vaultKey) throw new SecretFieldError("This credential request has an invalid vault key.")
  if (seen.has(vaultKey)) throw new SecretFieldError("This credential request reuses a vault key.")
  seen.add(vaultKey)
  const raw = answer[field.key]
  if (raw === undefined || raw === "") {
    if (field.required) throw new SecretFieldError(`Enter a value for ${field.title ?? "the credential"}.`)
    return undefined
  }
  if (typeof raw !== "string") throw new SecretFieldError("Credentials must be entered as text.")
  if (new TextEncoder().encode(raw).byteLength > MAX_SECRET_BYTES) {
    throw new SecretFieldError("That credential is too large.")
  }
  return { fieldKey: field.key, vaultKey, value: raw }
}

function planSecrets(fields: ReturnType<typeof visibleFields>, answer: FormAnswer): PlannedSecret[] {
  const seen = new Set<string>()
  const planned: PlannedSecret[] = []
  for (const field of fields) {
    const item = planSecret(field, answer, seen)
    if (item) planned.push(item)
  }
  return planned
}

export interface SealedSecretAnswers {
  answer: FormAnswer
  /** Vault keys written, in field order. */
  stored: string[]
}

export async function sealSecretAnswers(
  form: Form,
  answer: FormAnswer,
  write: (key: string, value: string) => Promise<void>,
): Promise<SealedSecretAnswers> {
  if (form.fields.some((field) => field.hidden && isSecretField(field))) {
    throw new SecretFieldError("A credential request cannot hide a secret field.")
  }
  const secretFields = visibleFields(form).filter(isSecretField)
  if (secretFields.length === 0) return { answer, stored: [] }
  const next: FormAnswer = { ...answer }
  for (const field of secretFields) {
    if (next[field.key] === "" && !field.required) delete next[field.key]
  }
  const planned = planSecrets(secretFields, next)
  await Promise.all(planned.map(async (item) => {
    await write(item.vaultKey, item.value)
    next[item.fieldKey] = `vault:${item.vaultKey}`
  }))
  return { answer: next, stored: planned.map((item) => item.vaultKey) }
}
