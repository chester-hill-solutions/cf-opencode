import type { ProviderSnapshot } from "./blood/api-provider-keys"
import { decrypt, deriveWorkspaceKey, encryptForWrite, keyFingerprint, parseCiphertext } from "@chester-hill-solutions/vault/core"
import type { CredentialEntry } from "@opencode/client"
import { agentProviderStoreBackend as backend } from "./blood/api-agent-provider-store"
import type { HarnessSettings } from "./settings"
import { agentVaultWorkspace, settingsAgent, vaultWriteMode, type SettingsHandle } from "./vault"
import { conversationKey, parseConversationKey, type AgentRef } from "./tenancy"
import type { makeClient } from "./opencode"

export type ProviderClient = ReturnType<typeof makeClient>

const config = backend.providerStoreConfig()

// '/' cannot occur in a public conversation key. This runtime never accepts a turn.
export function providerAccountKey(agent: AgentRef) { return conversationKey(agent, config.account) }
export function isProviderAccount(key: string | undefined) {
  const agent = parseConversationKey(key)
  return Boolean(agent && key === providerAccountKey(agent))
}

interface SealedProviders { revision: number; ciphertext: string; expires?: number }
export type { ProviderSnapshot } from "./blood/api-provider-keys"
const { path, record } = config

/** Compare the live credential revision inside the serialized key authorization. */
export async function providerRevision(storage: DurableObjectStorage) {
  return (await storage.get<SealedProviders>(record))?.revision
}

// Reader-first Settings must preserve the stored format, even for a different writer.
function compatibleSnapshot(saved: SealedProviders | undefined, next: SealedProviders) {
  const revision = next.revision
  const length = typeof next.ciphertext === "string" ? next.ciphertext.length : -1
  if (!backend.providerStoreAccept(saved?.revision ?? 0, revision, length)) return false
  try {
    const version = parseCiphertext(next.ciphertext).version
    return version === (saved ? parseCiphertext(saved.ciphertext).version : "v2")
  } catch {
    return false
  }
}

/** Settings serializes these writes with other edits. Only ciphertext crosses the binding. */
export async function providerStoreRoute(request: Request, ctx: DurableObjectState, current: HarnessSettings) {
  const scoped = Boolean(settingsAgent(ctx.id.name))
  if (!scoped) return new Response(null, { status: backend.providerStoreRoute(scoped) })
  const saved = await ctx.storage.get<SealedProviders>(record)
  const get = request.method === "GET"
  const status = backend.providerStoreRoute(scoped, get, !get && request.method === "PUT")
  if (status === 200) return Response.json(saved ?? null)
  if (status === 405) return new Response(null, { status })
  const next = await request.json<SealedProviders>()
  if (!compatibleSnapshot(saved, next)) return new Response(null, { status: 409 })
  // One atomic put. A credential edit must not invalidate a pending preferences draft.
  const onboarding = { ...current.onboarding, providerRevision: next.revision, providerExpiresAt: next.expires }
  await ctx.storage.put({ [record]: next, settings: { ...current, onboarding } })
  return Response.json({ ok: true })
}

function selectSlots<T>(items: readonly T[], slots: number[]): T[] {
  return slots.map(i => {
    const item = items[i]
    if (item === undefined) throw new Error(config.unavailable)
    return item
  })
}

export class AgentProviderStore {
  constructor(private readonly settings: SettingsHandle, private readonly agent: AgentRef, private readonly master?: string) {}

  async checkEncryption() { await this.key() }

  private key() {
    if (!this.master) throw new Error(config.unavailable)
    return deriveWorkspaceKey(this.master, "agent-providers/" + agentVaultWorkspace(this.agent))
  }

  private async sealed() {
    const response = await this.settings.fetch(path)
    if (!response.ok) throw new Error(config.unavailable)
    return response.json<SealedProviders | null>()
  }

  async load(): Promise<ProviderSnapshot> {
    const data = await this.sealed()
    if (data === null) return structuredClone(config.empty)
    const current = JSON.parse(await decrypt(data.ciphertext, await this.key())) as ProviderSnapshot
    if (current.revision !== data.revision) throw new Error(config.mismatch)
    return current
  }

  async save(current: ProviderSnapshot, id: string, entry?: CredentialEntry) {
    const ids = [...current.managed, id]
    // Intern identifiers locally; even integration names stay outside Wasm.
    const tags = new Map(ids.map((value, i) => [value, i]))
    const slots = backend.providerStoreEdit(current.credentials.map(item => item.integrationID === id),
      Boolean(entry), ids.map((value, i) => tags.get(value) ?? i))
    const candidates = entry ? [...current.credentials, entry] : current.credentials
    const credentials = selectSlots(candidates, slots.credentials)
    const managed = selectSlots(ids, slots.managed)
    const revision = backend.providerStoreNext(current.revision)
    if (!this.master) throw new Error(config.unavailable)
    const previous = (await this.sealed())?.ciphertext ?? null
    const ciphertext = await encryptForWrite(
      JSON.stringify({ revision, credentials, managed }), await this.key(), await keyFingerprint(this.master),
      { mode: vaultWriteMode, previous },
    )
    const oauth = credentials[backend.providerStoreExpiry(credentials.map(item => item.value.type === "oauth"))]?.value
    const expires = oauth?.type === "oauth" ? oauth.expires : undefined
    const saved = await this.settings.fetch(path, { method: "PUT", body: JSON.stringify({ revision, ciphertext, expires }) })
    if (!saved.ok) throw new Error(config.refused)
  }
}

export const refreshMargin = config.margin

/** Only the isolated account can rotate an OAuth credential. A workspace gets
 * a copy of its current access token and never gets the refresh token. The
 * pinned SDK uses zero expiration to disable its own refresh timer. */
function workspaceCredential(entry: CredentialEntry): CredentialEntry {
  const value = entry.value
  const orgID = value.type === "oauth" ? value.metadata?.orgID : undefined
  const plan = backend.providerStoreProjection(value.type === "oauth", typeof orgID === "string")
  if (!plan || value.type !== "oauth") return entry
  const { access, methodID } = value
  const metadata = plan.org && typeof orgID === "string" ? { orgID } : undefined
  return { ...entry, value: { type: plan.type, access, methodID, metadata, refresh: plan.refresh, expires: plan.expires } }
}

function sameCredential(existing: CredentialEntry, desired: CredentialEntry) {
  if (existing.id !== desired.id || existing.integrationID !== desired.integrationID) return false
  if (desired.value.type !== "oauth") return existing.value.type === "key" && desired.value.type === "key" && existing.value.key === desired.value.key
  if (existing.value.type !== "oauth") return false
  return existing.value.access === desired.value.access && !existing.value.refresh
}

export async function reconcileProviders(client: ProviderClient, snapshot: ProviderSnapshot, account?: { pendingLabel?: string }) {
  const local = await client.credential.list()
  const desired = snapshot.credentials.map(({ value }) => value.type === "oauth"
    ? backend.providerStoreDesired(true, value.expires, Date.now())
    : backend.providerStoreDesired(false, 0, 0))
  const order = backend.providerStoreOrder({
    account: Boolean(account), desired,
    local: local.map(entry => ({
      pending: Boolean(account && entry.label === account.pendingLabel),
      managed: !account && snapshot.managed.includes(entry.integrationID),
    })),
  })
  const install = selectSlots(snapshot.credentials, order.install)
  const obsolete = selectSlots(local, order.inspect).filter(entry =>
    backend.providerStoreAction("inspect", install.some(value => sameCredential(entry, value))) === "remove")
  await Promise.all(obsolete.map(entry => client.credential.remove({ credentialID: entry.id })))
  await Promise.all(install.map(async item => {
    const entry = workspaceCredential(item)
    const existing = local.find(value => sameCredential(value, entry))
    const action = backend.providerStoreAction("install", Boolean(existing), Boolean(existing?.active))
    if (action === "create") {
      await client.credential.create({ id: entry.id, integrationID: entry.integrationID, value: entry.value, label: entry.label, activate: true })
    } else if (action === "activate") await client.credential.activate({ credentialID: entry.id })
  }))
}
