export interface VaultAccessWasmExports {
  vault_namespace(out: number, capacity: number): number
  vault_route(seed: number, bound: number, onboarding: number, strict: number): 0 | 1 | 2 | 3 | 4
  vault_configured(master: number, present: number, truthy: number): 0 | 1
  credential_read(ok: number): 0 | 1
  credential_read_failure(caught: number, detail: number, out: number, capacity: number): number
  credential_write(ok: number, out: number, capacity: number): number
  vault_access_open(present: number, out: number, capacity: number): number
  vault_access_failure(read: number, native: number, out: number, capacity: number): number
  vault_access_projection(list: number, out: number, capacity: number): number
}
