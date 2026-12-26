export interface VaultAccessWasmExports {
  credential_read(ok: number): 0 | 1
  credential_read_failure(caught: number, detail: number, out: number, capacity: number): number
  credential_write(ok: number, out: number, capacity: number): number
  vault_access_open(present: number, out: number, capacity: number): number
  vault_access_failure(read: number, native: number, out: number, capacity: number): number
  vault_access_projection(list: number, out: number, capacity: number): number
}
