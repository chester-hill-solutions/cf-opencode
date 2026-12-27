import { secretFieldsBackend as backend } from "./blood/api-secret-fields.js"
import type { Form, FormAnswer } from "./slack-forms"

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

const encoder = new TextEncoder()

export class SecretFieldError extends Error {}

export function secretVaultKey(fieldKey: string): string | undefined {
  return backend.secretVaultKey(fieldKey)
}

export interface SealedSecretAnswers {
  answer: FormAnswer
  /** Vault keys written, in field order. */
  stored: string[]
}

function fieldAt<T>(fields: T[], index: number): T {
  const field = fields[index]
  if (field === undefined) throw new Error("Invalid secret field index from Blood")
  return field
}

export async function sealSecretAnswers(
  form: Form,
  answer: FormAnswer,
  write: (key: string, value: string) => Promise<void>,
): Promise<SealedSecretAnswers> {
  const selection = backend.selectSecretFields(form.fields)
  if (selection.error) throw new SecretFieldError(selection.error)
  if (!selection.indices.length) return { answer, stored: [] }

  const fields = selection.indices.map(index => {
    const { key, required, title } = fieldAt(form.fields, index)
    return { key, required, title }
  })
  const next: FormAnswer = { ...answer }
  const plan = backend.planSecretFields(fields.map(({ key, required }) => {
    const value = next[key]
    return {
      key,
      required: Boolean(required),
      missing: value === undefined,
      text: typeof value === "string",
      bytes: typeof value === "string" ? encoder.encode(value).byteLength : 0,
    }
  }))
  if (plan.error) {
    throw new SecretFieldError(plan.error.replace("{title}", () => fieldAt(fields, plan.index).title ?? "the credential"))
  }
  for (const index of plan.suppress) delete next[fieldAt(fields, index).key]
  await Promise.all(plan.writes.map(async ({ index, vaultKey, receipt }) => {
    const key = fieldAt(fields, index).key
    // Blood emits writes only for validated strings in this private snapshot.
    await write(vaultKey, next[key] as string)
    next[key] = receipt
  }))
  return { answer: next, stored: plan.writes.map(item => item.vaultKey) }
}
