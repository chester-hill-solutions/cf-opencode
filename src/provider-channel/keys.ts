import { z } from "zod"
import { AgentProviderStore } from "../agent-provider-store"
import type { AuthActor } from "../auth-session"
import { bytesToHex, constantTimeEqual, sha256Hex } from "../control-auth"
import type { Env } from "../env"
import { readBoundedJsonResponse } from "../http-json"
import { validAgentRef, type AgentRef } from "../tenancy"
import { agentSettingsName, settingsAgent } from "../vault"
import { providerError, type ProviderTarget } from "./types"

export const keyPath = "/api/agent/provider-keys"
const storageKey = "provider-channel.keys"
const base = "https://settings/provider-channel/"
const day = 86_400_000
const revision = z.string().min(1).max(64)
const create = z.strictObject({
  expectedRevision: revision, mode: z.enum(["model", "agent"]),
  name: z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  expiresDays: z.number().int().min(1).max(90), dailyRequests: z.number().int().min(1).max(100),
})
const remove = z.strictObject({ expectedRevision: revision, id: z.string().uuid() })
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "private, no-store" } })
const denied = () => json({ error: "Workspace owner required." }, 403)
const unauthorized = () => providerError(401, "invalid_api_key", "A current provider key is required.")

type Key = ProviderTarget & {
  id: string; name: string; createdAt: number; expiresAt: number; dailyRequests: number
  hash: string; owner: string; window: number; admissions: string[]
}
type Ring = { revision: string; keys: Key[] }
export type ProviderProof = { agent: AgentRef; hash: string }
export type ProviderGrant = ProviderProof & ProviderTarget & { id: string; createdAt: number }

export async function openAIKey(env: Env, agent: AgentRef) {
  const snapshot = await new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY).load()
  if (!snapshot.managed.includes("openai")) return
  const active = snapshot.credentials.filter(entry => entry.integrationID === "openai" && entry.active)
  const value = active.length === 1 && active[0]?.value
  return value && value.type === "key" && /^[!-~]{1,4096}$/.test(value.key) ? value.key : undefined
}

async function ownerIdentity(env: Env, agent: AgentRef) {
  if (!env.TENANCY) throw new Error("Workspace authority unavailable")
  const row = await env.TENANCY.prepare(`SELECT u.id AS userID, u.created_at AS userCreated,
      t.created_at AS tenantCreated, a.created_at AS agentCreated
    FROM agents a JOIN tenants t ON a.tenant_id=t.id JOIN "user" u ON t.owner_user_id=u.id
    WHERE t.id=?1 AND a.id=?2 AND u.email_verified=1`)
    .bind(agent.tenantID, agent.agentID).first<{ userID: string; userCreated: number; tenantCreated: number; agentCreated: number }>()
  if (!row?.userID || ![row.userCreated, row.tenantCreated, row.agentCreated].every(Number.isSafeInteger)) return
  const hash = await sha256Hex(JSON.stringify([agent.tenantID, agent.agentID, row.userID, row.userCreated, row.tenantCreated, row.agentCreated]))
  return { userID: row.userID, hash }
}

function aliases(owner: string) {
  return { agent: "aboiteau-agent-" + owner.slice(0, 16), model: "aboiteau-model-" + owner.slice(0, 16) }
}

function list(ring: Ring, owner: string, modelAvailable: boolean, secret?: string) {
  const keys = ring.keys.map(({ id, alias, mode, name, createdAt, expiresAt, dailyRequests, window, admissions }) => ({
    id, alias, mode, name, createdAt, expiresAt, dailyRequests,
    usedToday: window === Math.floor(Date.now() / day) ? admissions.length : 0,
  }))
  return json({ revision: ring.revision, keys, aliases: aliases(owner), modelAvailable, ...(secret ? { secret } : {}) })
}

type Management = { userID: string; modelAvailable: boolean; input?: unknown }

async function mutate(request: Request, ring: Ring, owner: string, agent: AgentRef, body: Management) {
  if (request.method === "DELETE") {
    const parsed = remove.safeParse(body.input)
    if (!parsed.success) return json({ error: "Choose the key to revoke." }, 400)
    const remaining = ring.keys.filter(item => item.id !== parsed.data.id)
    if (parsed.data.expectedRevision !== ring.revision || remaining.length === ring.keys.length) return stale()
    ring.keys = remaining
    return {}
  }
  const parsed = create.safeParse(body.input)
  if (request.method !== "POST" || !parsed.success) return json({ error: "Check key settings." }, 400)
  const { mode, dailyRequests, name, expectedRevision, expiresDays } = parsed.data
  if (expectedRevision !== ring.revision) return stale()
  if (mode === "model" && !body.modelAvailable) return json({ error: "Connect an OpenAI API key first." }, 400)
  if (ring.keys.length >= 10) return json({ error: "Revoke a key before creating another." }, 400)
  const secret = ["sk-aboiteau", agent.tenantID, agent.agentID, bytesToHex(crypto.getRandomValues(new Uint8Array(32)))].join(".")
  const createdAt = Date.now()
  ring.keys.push({ id: crypto.randomUUID(), alias: aliases(owner)[mode], owner, name, mode, createdAt, dailyRequests,
    hash: await sha256Hex(secret), expiresAt: createdAt + expiresDays * day, window: Math.floor(createdAt / day), admissions: [] })
  return { secret }
}

const stale = () => json({ error: "The key list changed. Refresh before trying again." }, 409)

/** Private, serialized by the agent Settings queue. No secret or hash in list responses. */
export async function providerKeyStore(request: Request, ctx: DurableObjectState, env: Env) {
  const agent = settingsAgent(ctx.id.name)
  if (!agent) return denied()
  const owner = await ownerIdentity(env, agent)
  const ring = await ctx.storage.get<Ring>(storageKey) ?? { revision: "initial", keys: [] }
  const active = ring.keys.filter(key => key.owner === owner?.hash && key.expiresAt > Date.now())
  if (active.length !== ring.keys.length) {
    ring.revision = crypto.randomUUID()
    ring.keys = active
    await ctx.storage.put(storageKey, ring)
  }
  if (request.url === base + "check") return authorize(request, ctx, ring)
  const body = await request.json<Management>()
  if (!owner || body.userID !== owner.userID) return denied()
  if (request.url === base + "list") return list(ring, owner.hash, body.modelAvailable)
  const result = await mutate(request, ring, owner.hash, agent, body)
  if (result instanceof Response) return result
  ring.revision = crypto.randomUUID()
  await ctx.storage.put(storageKey, ring)
  return list(ring, owner.hash, body.modelAvailable, result.secret)
}

async function authorize(request: Request, ctx: DurableObjectState, ring: Ring) {
  const { hash, admission } = await request.json<{ hash: string; admission?: string }>()
  const key = ring.keys.find(item => constantTimeEqual(item.hash, hash))
  if (!key) return unauthorized()
  if (admission) {
    const window = Math.floor(Date.now() / day)
    if (key.window < window) { key.window = window; key.admissions = [] }
    if (!key.admissions.includes(admission)) {
      if (key.admissions.length >= key.dailyRequests) return providerError(429, "rate_limit_exceeded", "Daily key limit reached.")
      key.admissions.push(admission)
      await ctx.storage.put(storageKey, ring)
    }
  }
  return json({ id: key.id, mode: key.mode, alias: key.alias, createdAt: key.createdAt })
}

export async function manageProviderKeys(request: Request, env: Env, actor: Extract<AuthActor, { kind: "session" }>, agent: AgentRef, scope: string) {
  if (request.headers.get("x-aboiteau-session-id") !== actor.sessionID || request.headers.get("x-aboiteau-agent-scope") !== scope) return denied()
  if (!["GET", "POST", "DELETE"].includes(request.method)) return denied()
  if ((await ownerIdentity(env, agent))?.userID !== actor.userID) return denied()
  const read = request.method === "GET"
  const input = read ? undefined : await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  const modelAvailable = Boolean(await openAIKey(env, agent).catch(() => undefined))
  return env.SETTINGS.getByName(agentSettingsName(agent)).fetch(base + (read ? "list" : "manage"), {
    method: read ? "POST" : request.method, body: JSON.stringify({ userID: actor.userID, modelAvailable, input }),
  })
}

export async function checkGrant(env: Env, { agent, hash }: ProviderProof, admission?: string): Promise<ProviderGrant | Response> {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch(base + "check", {
    method: "POST", body: JSON.stringify({ hash, admission }),
  })
  if (!response.ok) return response.status === 429 ? response : unauthorized()
  return { agent, hash, ...await response.json<Pick<ProviderGrant, "id" | "mode" | "alias" | "createdAt">>() }
}

export async function authenticateProvider(env: Env, request: Request) {
  const match = /^Bearer (sk-aboiteau\.([\w-]{1,64})\.([\w-]{1,64})\.[a-f0-9]{64})$/i.exec(request.headers.get("authorization") ?? "")
  if (!match?.[1] || !match[2] || !match[3]) return unauthorized()
  const agent = { tenantID: match[2], agentID: match[3] }
  return validAgentRef(agent) ? checkGrant(env, { agent, hash: await sha256Hex(match[1]) }) : unauthorized()
}
