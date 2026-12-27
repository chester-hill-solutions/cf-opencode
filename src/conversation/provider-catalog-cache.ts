import type { AgentIntegration, AgentModel } from "../agent-providers"
import type { ProviderSnapshot } from "../agent-provider-store"
import type { ProviderCommand } from "../agent-provider-route"
import { turnsBackend as backend } from "../blood/api-turns"

type Browse = Extract<ProviderCommand, { operation: "models" | "integrations" }>
type Metadata = { models: AgentModel[] } | { data: (Omit<AgentIntegration, "connections"> & { needsAuth?: boolean })[] }
type AttachedMetadata = { models: AgentModel[] } | { data: AgentIntegration[] }
interface Entry {
  owner: string
  revision: number
  asOf: number
  expires: number
  metadata: Metadata
}

export function attachConnections(metadata: Metadata, { credentials }: ProviderSnapshot): AttachedMetadata {
  return backend.attachConnections(metadata, credentials, Date.now()) as AttachedMetadata
}

/** Only two bounded slots on the reserved agent account. Durable storage contains
 * the public catalogue, never account IDs, credentials, SDK options or raw errors.
 * Changes to the credential inventory (including renewal) bump its revision.
 * Cache decisions and connection attachment run in blood/backend/provider_catalog_cache.blood. */
export class ProviderCatalogCache {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly storage?: DurableObjectStorage, private readonly now = Date.now) {}

  private slot(command: Browse) { return backend.catalogSlot(command.operation) }

  async read(command: Browse, snapshot: ProviderSnapshot) {
    if (!command.owner || command.refresh) return
    const key = this.slot(command)
    const entry = this.entries.get(key) ?? await this.storage?.get<Entry>(key)
    if (!entry) return
    const result = backend.cacheRead({
      command,
      snapshot,
      entry,
      now: this.now(),
      attachNow: Date.now(),
    })
    if (!result.hit) return
    this.entries.set(key, entry)
    return result.payload as AttachedMetadata & { cache: { status: string; asOf: number } }
  }

  async live(command: Browse, snapshot: ProviderSnapshot, metadata: Metadata) {
    const asOf = this.now()
    const result = backend.liveCacheEntry({
      command,
      snapshot,
      metadata,
      now: asOf,
      attachNow: Date.now(),
    })
    const payload = result.payload as AttachedMetadata
    if (!command.owner || !result.cacheable) return payload
    if (result.key === null || result.expires === null) return payload
    const key = result.key
    const entry: Entry = {
      owner: command.owner,
      revision: snapshot.revision,
      asOf,
      expires: result.expires,
      metadata,
    }
    if (result.storeMemory) this.entries.set(key, entry)
    else this.entries.delete(key)
    if (this.storage) {
      if (result.storeStorage) await this.storage.put(key, entry)
      else await this.storage.delete(key)
    }
    return result.payload as AttachedMetadata & { cache: { status: "live"; asOf: number } }
  }
}
