import { toRequest } from "./standalone-settings-authority"
import { memoryServices, type MemoryServices } from "../src/conversation/memory-port"
import { memoryRoute } from "../src/memory"
import type { AgentRef } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import type { StandaloneHostStorage } from "./standalone-host-storage"

/** Internal controller port only. The caller supplies an already authorized agent and audience. */
export function standaloneMemory(host: StandaloneHostStorage, agent: AgentRef): MemoryServices {
  const scope = host.conversation(agentSettingsName(agent))
  // Never pass scope.storage alone: its get and put are separate transactions.
  const storage = { ...scope.storage, transaction: scope.transaction }
  return memoryServices(() => ({
    fetch: (input, init) => memoryRoute(storage, toRequest(input, init)),
  }))
}
