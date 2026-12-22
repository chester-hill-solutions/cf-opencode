import { toRequest } from "./standalone-settings-authority"
import { memoryServices, type MemoryServices } from "../src/conversation/memory-port"
import { importSerializedLegacyMemory, memoryRoute, type LegacyMemoryImportResult } from "../src/memory"
import type { AgentRef } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import type { StandaloneHostStorage } from "./standalone-host-storage"

/** Internal controller port only. The caller supplies an already authorized agent and audience. */
export function standaloneMemory(host: StandaloneHostStorage, agent: AgentRef): MemoryServices {
  const storage = settingsMemoryStorage(host, agent)
  return memoryServices(() => ({
    fetch: (input, init) => memoryRoute(storage, toRequest(input, init)),
  }))
}

/** Trusted, operator-supplied legacy key import into one explicit Settings scope. */
export function importLegacySettingsMemory(
  host: StandaloneHostStorage,
  agent: AgentRef,
  serializedLegacyKey: string,
): Promise<LegacyMemoryImportResult> {
  return importSerializedLegacyMemory(settingsMemoryStorage(host, agent), serializedLegacyKey, agent)
}

function settingsMemoryStorage(host: StandaloneHostStorage, agent: AgentRef) {
  const scope = host.conversation(agentSettingsName(agent))
  // Preserve the SQLite transaction when adapting the Settings scope.
  return { ...scope.storage, transaction: scope.transaction }
}
