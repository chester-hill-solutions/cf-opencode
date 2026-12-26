import type { BranchReference } from "../workspace-repository"
import { project } from "./api-agent-access-grant.js"
import { callOut, wasm } from "./runtime.js"
import { RegistryStep } from "./wasm-conversation-registry.js"

export { RegistryStep }
export interface RegistryItem { key: string; lastSeenAt: number; branch?: BranchReference }

interface Layout {
  list: string
  delete: string
  scope: string
  prefix: string
  missing: { error: string }
  success: { ok: true }
}

let cached: Layout | undefined
const fields = new Map<boolean, (keyof RegistryItem)[]>()

function projection(label: boolean) {
  const known = fields.get(label)
  if (known) return known
  const keys: (keyof RegistryItem)[] = JSON.parse(callOut((p, n) => wasm.registry_fields(+label, p, n)))
  fields.set(label, keys)
  return keys
}

export const registry = {
  layout(): Layout {
    return cached ??= JSON.parse(callOut(wasm.registry_layout))
  },
  route(method: string, path: string, scope: string | null) {
    return wasm.registry_route(+(method === "GET"), +(method === "POST"), +(path === this.layout().list), +!!scope)
  },
  write(key: unknown, path: string, branch: unknown) {
    return wasm.registry_write(+!!key, +(path === this.layout().delete), +(branch !== undefined))
  },
  conversations(rows: Iterable<RegistryItem>, step: RegistryStep.Summary | RegistryStep.Full) {
    const entries = [...rows].sort((a, b) => wasm.registry_order(a.lastSeenAt - b.lastSeenAt))
    if (step === RegistryStep.Full) return entries
    const keys = projection(false)
    return entries.map(({ key, lastSeenAt }) => project<RegistryItem, keyof RegistryItem>({ key, lastSeenAt }, keys))
  },
  item(key: string, lastSeenAt: number, branch?: BranchReference) {
    return project({ key, lastSeenAt, branch }, projection(!!branch))
  },
}
