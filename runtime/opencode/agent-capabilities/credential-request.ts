/**
 * Builds the form spec for a hosted credential request.
 *
 * The agent asks for a credential by describing the target and its fields.
 * Secret fields get a `secret:<namespace>:<target>:<field>` key so the control
 * plane seals them into the vault and replies with `vault:<key>`. The tool
 * returns the title, description and fields for the agent's form tool; it does
 * not create the form itself, so the native form's blocking and turn semantics
 * stay in charge.
 */

export type CredentialNamespace = "provider" | "connection" | "credential"

export interface CredentialFieldInput {
  key: string
  label: string
  secret?: boolean
  required?: boolean
  placeholder?: string
  description?: string
}

export interface CredentialRequestInput {
  target: string
  displayName?: string
  namespace?: CredentialNamespace
  fields: readonly CredentialFieldInput[]
  instructions?: string
}

export interface CredentialFormField {
  key: string
  title: string
  description?: string
  type: "string"
  required: boolean
  placeholder?: string
}

export interface CredentialFormSpec {
  title: string
  description: string
  fields: CredentialFormField[]
  /** Vault keys the secret fields will be stored under. */
  vaultKeys: string[]
  message: string
}

const TARGET = /^[a-z0-9][a-z0-9._-]{0,63}$/
const FIELD = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
const NAMESPACES = new Set<CredentialNamespace>(["provider", "connection", "credential"])

function text(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  if (trimmed.length > max) throw new Error(`Text is longer than ${max} characters.`)
  return trimmed
}

function buildField(
  field: CredentialFieldInput,
  namespace: CredentialNamespace,
  target: string,
  seen: Set<string>,
): { form: CredentialFormField; vaultKey?: string } {
  if (!FIELD.test(field.key)) throw new Error("Credential field keys must be identifier-like.")
  if (seen.has(field.key)) throw new Error("Credential field keys must be unique.")
  seen.add(field.key)
  const label = text(field.label, 100)
  if (!label) throw new Error("Each credential field needs a label.")
  const description = text(field.description, 300)
  const placeholder = text(field.placeholder, 100)
  const vaultKey = `${namespace}:${target}:${field.key}`
  return {
    form: {
      key: field.secret ? `secret:${vaultKey}` : field.key,
      title: label,
      type: "string",
      required: field.required ?? true,
      ...(description ? { description } : {}),
      ...(placeholder ? { placeholder } : {}),
    },
    ...(field.secret ? { vaultKey } : {}),
  }
}

function buildFields(
  fields: readonly CredentialFieldInput[],
  namespace: CredentialNamespace,
  target: string,
): { fields: CredentialFormField[]; vaultKeys: string[] } {
  const seen = new Set<string>()
  const formFields: CredentialFormField[] = []
  const vaultKeys: string[] = []
  for (const field of fields) {
    const built = buildField(field, namespace, target, seen)
    formFields.push(built.form)
    if (built.vaultKey) vaultKeys.push(built.vaultKey)
  }
  if (vaultKeys.length === 0) throw new Error("A credential request needs at least one secret field.")
  return { fields: formFields, vaultKeys }
}

export function buildCredentialForm(input: CredentialRequestInput): CredentialFormSpec {
  if (!TARGET.test(input.target)) throw new Error("Credential target must be a lowercase slug.")
  const namespace = input.namespace ?? "credential"
  if (!NAMESPACES.has(namespace)) throw new Error("Credential namespace must be provider, connection or credential.")
  if (input.fields.length === 0 || input.fields.length > 20) throw new Error("A credential request needs 1–20 fields.")
  const built = buildFields(input.fields, namespace, input.target)
  const displayName = text(input.displayName, 120) ?? input.target
  const instructions = text(input.instructions, 1_000)
  const title = `Connect ${displayName}`.slice(0, 140)
  return {
    title,
    description: [
      instructions ?? `Enter the ${displayName} credential.`,
      "Secret fields are stored in the encrypted vault; the agent receives a vault reference, not the value.",
    ].join(" "),
    fields: built.fields,
    vaultKeys: built.vaultKeys,
    message:
      `Create a form titled "${title}" with these fields. ` +
      "Secret fields are answered in Work and returned as vault:<key>; never ask for a secret in chat. " +
      `Vault references: ${built.vaultKeys.map((key) => `vault:${key}`).join(", ")}.`,
  }
}
