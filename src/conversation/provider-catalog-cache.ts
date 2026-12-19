import { EXPECTED_OPENCODE_VERSION } from "../accounting-policy"
import type { AgentIntegration, AgentModel } from "../agent-providers"
import type { ProviderSnapshot } from "../agent-provider-store"
import type { ProviderCommand } from "../agent-provider-route"

type Browse = Extract<ProviderCommand, { operation: "models" | "integrations" }>
type Metadata = { models: AgentModel[] } | { data: (Omit<AgentIntegration, "connections"> & { needsAuth?: boolean })[] }
interface Entry {
  owner: string
  revision: number
  asOf: number
  expires: number
  metadata: Metadata
}

export function attachConnections(metadata: Metadata, { credentials }: ProviderSnapshot) {
  if ("models" in metadata) return metadata
  const data = metadata.data.map(({ needsAuth, ...info }): AgentIntegration => {
    const connections: AgentIntegration["connections"] = []
    const entry = credentials.find(item => item.integrationID === info.id)
    if (entry && entry.value.type !== "external") {
      const expired = entry.value.type === "oauth" && entry.value.expires <= Date.now()
      connections.push({ id: entry.id, type: entry.value.type, ...(needsAuth || expired ? { needsAuth: true } : {}) })
    }
    return { ...info, connections }
  }).filter(item => item.methods.length || item.connections.length)
  for (const { id, integrationID, value } of credentials) {
    if (value.type === "external" || data.some(provider => provider.id === integrationID)) continue
    data.push({ id: integrationID, name: integrationID, methods: [], unavailable: true, connections: [{ id, type: value.type }] })
  }
  return { data }
}

/** Only two bounded slots on the reserved agent account. Durable storage contains
 * the public catalogue, never account IDs, credentials, SDK options or raw errors.
 * Changes to the credential inventory (including renewal) bump its revision. */
export class ProviderCatalogCache {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly storage?: DurableObjectStorage, private readonly now = Date.now) {}

  private slot(command: Browse) { return `catalog:${EXPECTED_OPENCODE_VERSION}:v1:${command.operation}` }

  async read(command: Browse, snapshot: ProviderSnapshot) {
    if (!command.owner || command.refresh) return
    const key = this.slot(command)
    const entry = this.entries.get(key) ?? await this.storage?.get<Entry>(key)
    if (!entry || entry.owner !== command.owner || entry.revision !== snapshot.revision) return
    const now = this.now()
    if (now < entry.asOf || now >= entry.expires) return
    this.entries.set(key, entry)
    const payload = attachConnections(entry.metadata, snapshot)
    return { ...payload, cache: { status: "cached", asOf: entry.asOf } }
  }

  async live(command: Browse, snapshot: ProviderSnapshot, metadata: Metadata) {
    const asOf = this.now()
    const payload = attachConnections(metadata, snapshot)
    if (!command.owner) return payload
    const bytes = new TextEncoder().encode(JSON.stringify(metadata)).length
    const key = this.slot(command)
    const expires = Math.min(asOf + 300_000, ...snapshot.credentials.map(entry =>
      entry.value.type === "oauth" && entry.value.expires > asOf ? entry.value.expires : Infinity))
    const entry = { owner: command.owner, revision: snapshot.revision, asOf, expires, metadata }
    if (bytes <= 1_000_000) this.entries.set(key, entry)
    else this.entries.delete(key)
    if (this.storage) {
      if (bytes <= 96_000) await this.storage.put(key, entry)
      else await this.storage.delete(key)
    }
    return { ...payload, cache: { status: "live", asOf } }
  }
}
