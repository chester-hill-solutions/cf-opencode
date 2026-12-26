import { callJson, wasm } from "./runtime.js"

interface Contract {
  invalidCursor: string
  cursorStatus: number
  registryUnavailable: string
  invalidRegistry: string
  readFailure: string
  invalidSchedule: string
  timeout: number
  legacyDiscoveryLimited: true
  cacheControl: string
}

const actions = ["unavailable", "item", "forget", "keep"] as const
let contract: Contract | undefined

export const agentAutomationsBackend = {
  agentAutomationsContract(): Contract {
    return contract ??= callJson<Contract>({}, (_, __, out, length) => wasm.agent_automations_contract(out, length))
  },
  agentAutomationsCursor(count: number, owned: boolean) {
    return Boolean(wasm.agent_automations_cursor(count, +owned))
  },
  agentAutomationsSize(sources: unknown, limit: number) {
    const array = Array.isArray(sources)
    return Boolean(wasm.agent_automations_size(+array, array ? sources.length : 0, limit))
  },
  agentAutomationsRegistry(owned: boolean, next: string | null, validNext: boolean, last?: string) {
    return Boolean(wasm.agent_automations_registry(+owned, +(next === null), +validNext, +(next === last)))
  },
  agentAutomationsSchedule(status: { rule?: unknown; runs?: unknown } | null) {
    return Boolean(wasm.agent_automations_schedule(+(status === null), +Boolean(status?.rule), +Array.isArray(status?.runs)))
  },
  agentAutomationsRow(fulfilled: boolean, empty: boolean, provisional: boolean) {
    return actions[wasm.agent_automations_row(+fulfilled, +empty, +provisional)]
  },
}
