export interface VaultAccessWasmExports {
  vault_access_open(present: number, out: number, capacity: number): number
  vault_access_failure(read: number, native: number, out: number, capacity: number): number
  vault_access_projection(list: number, out: number, capacity: number): number
}
