/** A field whose answer is written to the vault and never shown to the agent. */
export const SECRET_FIELD_PREFIX = "secret:"

export function isSecretField(field: { key: string }): boolean {
  return field.key.startsWith(SECRET_FIELD_PREFIX)
}
