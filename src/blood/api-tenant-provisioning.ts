import { bool, callOut, wasm } from "./runtime.js"
import { AgentKey, TenantName, ProvisionStep } from "./wasm-tenant-provisioning.js"

export { AgentKey, TenantName, ProvisionStep } from "./wasm-tenant-provisioning.js"

interface Layout {
  legacy: string
  suffix: string
  fallback: string
  limit: number
  invalid: string
  missingTenant: string
  missingAgent: string
}

let cached: Layout | undefined
export function provisionLayout(): Layout {
  return cached ??= JSON.parse(callOut(wasm.provision_layout))
}

export const provisioning = {
  hasDatabase<T>(db: T | undefined): db is T {
    return wasm.provision_next(ProvisionStep.Database, +!!db) === ProvisionStep.User
  },
  hasUser<T extends { email: string }>(user: T | null): user is T {
    return wasm.provision_next(ProvisionStep.User, +!!user?.email) === ProvisionStep.InsertTenant
  },
  hasTenant<T>(row: T | null): row is T {
    return wasm.provision_next(ProvisionStep.LookupOwner, +!!row) === ProvisionStep.LookupAgent
  },
  hasAgent(step: ProvisionStep.LookupAgent | ProvisionStep.ReadBack, id: string | null): id is string {
    return wasm.provision_next(step, +!!id) === ProvisionStep.Done
  },
  next: (step: ProvisionStep, found: boolean) => wasm.provision_next(step, +found),
  created: (changes: number) => bool(wasm.provision_created(changes)),
  name: (present: boolean, local: boolean): TenantName => wasm.provision_name(+present, +local),
  id: (valid: boolean, legacy: boolean, fits: boolean): AgentKey => wasm.provision_id(+valid, +legacy, +fits),
}
