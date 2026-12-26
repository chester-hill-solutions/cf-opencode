import { jsonForBlood, wasm } from "./runtime.js"

const stages = { namespace: 0, team: 1, user: 2, owner: 3, connection: 4 }
const targetActions = ["stop", "team", "user", "hash-owner", "resolve", "hash-connection"] as const

export const workspaceCredentialVaultBackend = {
  workspaceCredentialTarget(stage: keyof typeof stages, observation: number | boolean) {
    return targetActions[wasm.workspace_credential_target(stages[stage], Number(observation))]
  },
  workspaceCredentialRead<T, V>(input: { target: T | undefined; vault: V | undefined }): input is { target: T; vault: V } {
    return wasm.workspace_credential_read(Number(Boolean(input.target)), Number(Boolean(input.vault)), -1) === 1
  },
  workspaceCredentialStatus(key: string | null): key is string {
    return wasm.workspace_credential_read(1, 1, Number(Boolean(key))) === 3
  },
  workspaceCredentialRemember(key: string, verifiedAt: number) {
    // Preserve JSON coercion/errors on malformed RPC arguments without sending
    // their contents to Wasm. Normal keys need only two scalar observations.
    const value: unknown = typeof key === "string" ? key : JSON.parse(jsonForBlood({ key })).key
    return wasm.workspace_credential_remember(
      typeof value === "string" ? value.length : 0,
      Number(typeof value === "string" && !/[^\x21-\x7e]/.test(value)),
      typeof verifiedAt === "number" ? verifiedAt : NaN,
    ) === 1
  },
  workspaceCredentialReadStamp<V>(vault: V | undefined): vault is V {
    return wasm.workspace_credential_transaction(Number(Boolean(vault)), 0, 0, 0) === 1
  },
  workspaceCredentialWrite(previous: number | undefined, verifiedAt: number) {
    // Undefined and NaN compare false. Retain native >= coercion (including
    // thrown exceptions) for malformed non-numeric stored stamps.
    const stamp = typeof previous === "number" ? previous :
      previous !== undefined && previous >= verifiedAt ? verifiedAt : NaN
    const action = wasm.workspace_credential_transaction(1, 1, stamp, verifiedAt)
    return action === 3 ? "secret-then-stamp" : action === 2 ? "replay" : "refuse"
  },
}
