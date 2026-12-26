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

type CredentialFailure = {
  event: "credential.read.failed"
  fields: { key: string | null; status?: number | null; reason?: string | null }
}
type WriteFailure = {
  event: "credential.write.failed"
  fields: { key: string | null; status: number | null }
  message: string
}

export const credential = {
  refused(ok: boolean): boolean {
    return wasm.credential_read(Number(Boolean(ok))) === 1
  },
  failure(caught: boolean, detail: boolean): CredentialFailure {
    return JSON.parse(callOut((p, n) =>
      wasm.credential_read_failure(Number(caught), Number(detail), p, n),
    )) as CredentialFailure
  },
  write(ok: boolean): WriteFailure | null {
    return JSON.parse(callOut((p, n) => wasm.credential_write(Number(Boolean(ok)), p, n))) as WriteFailure | null
  },
}
