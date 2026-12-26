import { callJson, callText, wasm } from "./runtime.js"

interface SecretFact {
  key: string
  required: boolean
  missing: boolean
  text: boolean
  bytes: number
}

interface SecretPlan {
  error: string
  index: number
  suppress: number[]
  writes: { index: number; vaultKey: string; receipt: string }[]
}

export const secretFieldsBackend = {
  secretVaultKey(key: string): string | undefined {
    return callText(wasm.secret_vault_key, key) || undefined
  },
  selectSecretFields(fields: { key: string; hidden?: boolean }[]): { error: string; indices: number[] } {
    // Do not serialize the form: options and defaults may contain credentials.
    return callJson(fields.map(({ key, hidden }) => ({ key, hidden: Boolean(hidden) })), wasm.select_secret_fields)
  },
  planSecretFields(facts: SecretFact[]): SecretPlan {
    return callJson(facts, wasm.plan_secret_fields)
  },
}
