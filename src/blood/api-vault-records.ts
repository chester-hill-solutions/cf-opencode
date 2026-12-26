import { bool, callOut, wasm } from "./runtime.js"

interface VaultProjection {
  createdAt: boolean
  updatedAt: boolean
  lastUsedAt: null
  expiresAt: null
}

function stringLength(value: unknown): number {
  return typeof value === "string" ? value.length : -1
}

// Only nine possible timestamp shapes. Cache the plan, never the values.
const projections: VaultProjection[] = []

function projection(created: number, updated: number): VaultProjection {
  const index = (created + 1) * 3 + updated + 1
  return projections[index] ??= JSON.parse(callOut((out, capacity) =>
    wasm.vault_projection(created, updated, out, capacity)))
}

export const vaultRecordsBackend = {
  vaultStale(tuplePrefix: boolean): boolean {
    return bool(wasm.vault_stale(Number(tuplePrefix)))
  },
  vaultIdentity(separator: number, length: number): boolean {
    return bool(wasm.vault_identity(separator, length))
  },
  vaultRead(identity: boolean, ciphertext: unknown): ciphertext is string {
    return bool(wasm.vault_read(Number(identity), stringLength(ciphertext)))
  },
  vaultAfterRead(missing: boolean): "put-delete" | "delete" {
    return wasm.vault_after_read(Number(missing)) === 1 ? "put-delete" : "delete"
  },
  vaultProjection(created: unknown, updated: unknown, now: string) {
    const plan = projection(Math.sign(stringLength(created)), Math.sign(stringLength(updated)))
    return {
      createdAt: plan.createdAt ? created : now,
      updatedAt: plan.updatedAt ? updated : now,
      lastUsedAt: plan.lastUsedAt,
      expiresAt: plan.expiresAt,
    }
  },
  vaultReport(migrated: number, skipped: number): boolean {
    return bool(wasm.vault_report(migrated, skipped))
  },
  vaultGuard(stale: string[]): string {
    const template = callOut((out, capacity) => wasm.vault_guard(stale.length, out, capacity))
    return template.replace("\0", () => `${stale[0]}`)
  },
}
