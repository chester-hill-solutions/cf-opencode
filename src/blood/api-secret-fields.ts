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

// Keep the opaque suffix on the host. Blood checks the prefix, alphabet,
// length and privileged-token collisions using representative characters.
function branchHeader(authorization: string | null) {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return null
  const token = authorization.slice(7)
  const sample = token.startsWith("x") ? "y" : "x"
  return "Bearer " + token.replace(/[^A-Za-z0-9_-]/g, "!").replace(/[A-Za-z0-9_-]/g, sample)
}

export const secretFieldsBackend = {
  branchBearerToken(authorization: string | null): string | null {
    const { token } = callJson<{ token: string | null }>(branchHeader(authorization), wasm.branch_bearer_token)
    return token === null ? null : authorization?.slice(7) ?? null
  },
  branchTokenAllowed(authorization: string | null, apiToken: string | null, mcpToken: string | null): boolean {
    const header = branchHeader(authorization)
    const collision = (value: string | null) => header && authorization?.slice(7) === value ? header.slice(7) : null
    return callJson({ authorization: header, apiToken: collision(apiToken), mcpToken: collision(mcpToken) }, wasm.branch_token_allowed)
  },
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
