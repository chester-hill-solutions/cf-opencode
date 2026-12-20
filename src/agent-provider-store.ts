import { decrypt, deriveWorkspaceKey, encryptForWrite, keyFingerprint, parseCiphertext } from "@chester-hill-solutions/vault/core"
import type { CredentialEntry } from "@opencode/client"
import type { HarnessSettings } from "./settings"
import { agentVaultWorkspace, settingsAgent, vaultWriteMode, type SettingsHandle } from "./vault"
import { conversationKey, parseConversationKey, type AgentRef } from "./tenancy"
import type { makeClient } from "./opencode"

export type ProviderClient = ReturnType<typeof makeClient>

// '/' cannot occur in a public conversation key. This runtime never accepts a turn.
export function providerAccountKey(agent: AgentRef) { return conversationKey(agent, "/provider-account") }
export function isProviderAccount(key: string | undefined) {
  const agent = parseConversationKey(key)
  return Boolean(agent && key === providerAccountKey(agent))
}

interface SealedProviders { revision: number; ciphertext: string; expires?: number }
export interface ProviderSnapshot {
  revision: number
  credentials: CredentialEntry[]
  // Keep tombstones so a restored checkpoint cannot reactivate a disconnected account.
  managed: string[]
}
const path = "https://settings/agent-providers"
const record = "agent-provider-snapshot"

/** Compare the live credential revision inside the serialized key authorization. */
export async function providerRevision(storage: DurableObjectStorage) {
  return (await storage.get<SealedProviders>(record))?.revision
}

// Reject old writers at the authority too, even if they have the next revision.
function compatibleSnapshot(saved: SealedProviders | undefined, next: SealedProviders) {
  if (typeof next.ciphertext !== "string" || next.ciphertext.length > 100_000) return false
  try {
    const version = parseCiphertext(next.ciphertext).version
    return !saved || parseCiphertext(saved.ciphertext).version !== "v3" || version === "v3"
  } catch {
    return false
  }
}

/** Settings serializes these writes with other edits. Only ciphertext crosses the binding. */
export async function providerStoreRoute(request: Request, ctx: DurableObjectState, current: HarnessSettings) {
  if (!settingsAgent(ctx.id.name)) return new Response(null, { status: 403 })
  const saved = await ctx.storage.get<SealedProviders>(record)
  if (request.method === "GET") return Response.json(saved ?? null)
  if (request.method !== "PUT") return new Response(null, { status: 405 })
  const next = await request.json<SealedProviders>()
  if (next.revision !== (saved?.revision ?? 0) + 1 ||
    !compatibleSnapshot(saved, next)) return new Response(null, { status: 409 })
  // One atomic put. A credential edit must not invalidate a pending preferences draft.
  const onboarding = { ...current.onboarding, providerRevision: next.revision, providerExpiresAt: next.expires }
  await ctx.storage.put({ [record]: next, settings: { ...current, onboarding } })
  return Response.json({ ok: true })
}

export class AgentProviderStore {
  constructor(private readonly settings: SettingsHandle, private readonly agent: AgentRef, private readonly master?: string) {}

  async checkEncryption() { await this.key() }

  private key() {
    if (!this.master) throw new Error("provider storage unavailable")
    return deriveWorkspaceKey(this.master, "agent-providers/" + agentVaultWorkspace(this.agent))
  }

  private async sealed() {
    const response = await this.settings.fetch(path)
    if (!response.ok) throw new Error("provider storage unavailable")
    return response.json<SealedProviders | null>()
  }

  async load(): Promise<ProviderSnapshot> {
    const data = await this.sealed()
    if (data === null) return { revision: 0, credentials: [], managed: [] }
    const current = JSON.parse(await decrypt(data.ciphertext, await this.key())) as ProviderSnapshot
    if (current.revision !== data.revision) throw new Error("provider revision mismatch")
    return current
  }

  async save(current: ProviderSnapshot, id: string, entry?: CredentialEntry) {
    const credentials = current.credentials.filter(item => item.integrationID !== id)
    if (entry) credentials.push(entry)
    const managed = [...new Set([...current.managed, id])]
    const revision = current.revision + 1
    if (!this.master) throw new Error("provider storage unavailable")
    const previous = (await this.sealed())?.ciphertext ?? null
    const ciphertext = await encryptForWrite(
      JSON.stringify({ revision, credentials, managed }), await this.key(), await keyFingerprint(this.master),
      { mode: vaultWriteMode, previous },
    )
    const oauth = credentials.find(item => item.value.type === "oauth")?.value
    const expires = oauth?.type === "oauth" ? oauth.expires : undefined
    const saved = await this.settings.fetch(path, { method: "PUT", body: JSON.stringify({ revision, ciphertext, expires }) })
    if (!saved.ok) throw new Error("provider storage write refused")
  }
}

export const refreshMargin = 5 * 60_000

/** Only the isolated account can rotate an OAuth credential. A workspace gets
 * a copy of its current access token and never gets the refresh token. The
 * pinned SDK uses zero expiration to disable its own refresh timer. */
function workspaceCredential(entry: CredentialEntry): CredentialEntry {
  if (entry.value.type !== "oauth") return entry
  const { access, methodID, metadata } = entry.value
  const org = typeof metadata?.orgID === "string" ? { orgID: metadata.orgID } : undefined
  return { ...entry, value: { type: "oauth", access, methodID, metadata: org, refresh: "", expires: 0 } }
}

function sameCredential(existing: CredentialEntry, desired: CredentialEntry) {
  if (existing.id !== desired.id || existing.integrationID !== desired.integrationID) return false
  if (desired.value.type !== "oauth") return existing.value.type === "key" && desired.value.type === "key" && existing.value.key === desired.value.key
  if (existing.value.type !== "oauth") return false
  return existing.value.access === desired.value.access && !existing.value.refresh
}

export async function reconcileProviders(client: ProviderClient, snapshot: ProviderSnapshot, account?: { pendingLabel?: string }) {
  const local = await client.credential.list()
  const desired = snapshot.credentials.filter(entry => entry.value.type !== "oauth" || entry.value.expires > Date.now())
  const obsolete = local.filter(entry => {
    if (account ? entry.label === account.pendingLabel : !snapshot.managed.includes(entry.integrationID)) return false
    return !desired.some(value => sameCredential(entry, value))
  })
  await Promise.all(obsolete.map(entry => client.credential.remove({ credentialID: entry.id })))
  await Promise.all(desired.map(async item => {
    const entry = workspaceCredential(item)
    const existing = local.find(value => sameCredential(value, entry))
    if (!existing) {
      await client.credential.create({ id: entry.id, integrationID: entry.integrationID, value: entry.value, label: entry.label, activate: true })
    } else if (!existing.active) await client.credential.activate({ credentialID: entry.id })
  }))
}
