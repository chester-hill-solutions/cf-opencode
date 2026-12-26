import { callOut, wasm } from "./runtime.js"

type Refusal = { status: 503; body: { error: string } }
type Failure = { status: 500; message: string | null; fields: { code?: "VAULT_UNREADABLE" } }

// Projection names are constant for the isolate. No credential crosses the ABI.
export const vaultAccess = {
  listField: callOut((p, n) => wasm.vault_access_projection(1, p, n)),
  secretField: callOut((p, n) => wasm.vault_access_projection(0, p, n)),
  open(present: boolean): Refusal | null {
    return JSON.parse(callOut((p, n) => wasm.vault_access_open(Number(present), p, n))) as Refusal | null
  },
  failure(read: boolean, native: boolean): Failure {
    return JSON.parse(callOut((p, n) => wasm.vault_access_failure(Number(read), Number(native), p, n))) as Failure
  },
}
