export interface VaultRecordsWasmExports {
  vault_stale(tuplePrefix: number): number
  vault_identity(separator: number, length: number): number
  vault_read(identity: number, ciphertextLength: number): number
  vault_after_read(missing: number): 0 | 1
  vault_projection(created: number, updated: number, out: number, capacity: number): number
  vault_report(migrated: number, skipped: number): number
  vault_guard(count: number, out: number, capacity: number): number
}
