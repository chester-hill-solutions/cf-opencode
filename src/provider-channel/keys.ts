import { ownerIdentity } from "../workspace-owner-identity"
import { z } from "zod"
import { AgentProviderStore, providerRevision } from "../agent-provider-store"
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
  brokered?: boolean; id: string; name: string; createdAt: number; expiresAt: number; dailyRequests: number
  hash: string; owner: string; window: number; admissions: string[]
}
type Ring = { revision: string; keys: Key[] }
export type ProviderProof = { agent: AgentRef; hash: string }
export type ProviderGrant = ProviderProof & ProviderTarget & { id: string; createdAt: number }

export async function openAIKey(env: Env, agent: AgentRef, revision?: number) {
  return (await modelCredential(env, agent, revision))?.key
}

export async function modelCredential(env: Env, agent: AgentRef, revision?: number) {
  const snapshot = await new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY).load()
  if (revision !== undefined && snapshot.revision !== revision) return
  if (!snapshot.managed.includes("openai")) return
  const active = snapshot.credentials.filter(entry => entry.integrationID === "openai" && entry.active)
  const value = active.length === 1 && active[0]?.value
  return value && value.type === "key" && /^[!-~]{1,4096}$/.test(value.key) ? { key: value.key, revision: snapshot.revision } : undefined
}

function aliases(owner: string) {
  return { agent: "aboiteau-agent-" + owner.slice(0, 16), model: "aboiteau-model-" + owner.slice(0, 16) }
}

export function enabledModes({ PROVIDER_CHANNEL_MODES: value }: Pick<Env, "PROVIDER_CHANNEL_MODES">) {
  const both = value === "both" || value === "brokered-both"
  return { model: both || value === "model", agent: both || value === "agent" || value === "brokered-agent" }
}

function list(ring: Ring, owner: string, body: Management, secret?: string) {
  const keys = ring.keys.map(({ id, alias, mode, name, createdAt, expiresAt, dailyRequests, window, admissions }) => ({
    id, alias, mode, name, createdAt, expiresAt, dailyRequests,
    usedToday: window === Math.floor(Date.now() / day) ? admissions.length : 0,
  }))
  return json({ revision: ring.revision, keys, aliases: aliases(owner), modelAvailable: body.modelAvailable, enabled: body.enabled, ...(secret ? { secret } : {}) })
}

type Management = { brokered?: boolean; enabled: ReturnType<typeof enabledModes>; userID: string; modelAvailable: boolean; input?: unknown }

async function mutate(request: Request, ring: Ring, scope: { owner: string; agent: AgentRef }, body: Management) {
  if (request.method === "DELETE") {
    const parsed = remove.safeParse(body.input)
    if (!parsed.success) return json({ error: "Choose the key to revoke." }, 400)
    const remaining = ring.keys.filter(item => item.id !== parsed.data.id)
    if (parsed.data.expectedRevision !== ring.revision || remaining.length === ring.keys.length) return stale()
    ring.keys = remaining
    return { secret: undefined }
  }
  return issue(request, ring, scope, body)
}

async function issue(request: Request, ring: Ring, {owner, agent}: {owner: string; agent: AgentRef}, body: Management) {
  const parsed = create.safeParse(body.input)
  if (request.method !== "POST" || !parsed.success) return json({ error: "Check key settings." }, 400)
  const { mode, dailyRequests, name, expectedRevision, expiresDays } = parsed.data
  if (expectedRevision !== ring.revision) return stale()
  if (!body.enabled[mode]) return json({ error: "This capability is disabled." }, 403)
  if (mode === "model" && !body.modelAvailable) return json({ error: "Connect an OpenAI API key first." }, 400)
  if (ring.keys.length >= 10) return json({ error: "Revoke a key before creating another." }, 400)
  const brokered = isolatedKey(mode, body.brokered)
  const secret = [brokered ? "sk-aboiteau-isolated" : "sk-aboiteau", agent.tenantID, agent.agentID, bytesToHex(crypto.getRandomValues(new Uint8Array(32)))].join(".")
  const createdAt = Date.now()
  ring.keys.push({ brokered, id: crypto.randomUUID(), alias: aliases(owner)[mode], owner, name, mode, createdAt, dailyRequests,
    hash: await sha256Hex(secret), expiresAt: createdAt + expiresDays * day, window: Math.floor(createdAt / day), admissions: [] })
  return { secret }
}

const stale = () => json({ error: "The key list changed. Refresh before trying again." }, 409)

/** Private, serialized by the agent Settings queue. No secret or hash in list responses. */
export async function providerKeyStore(request: Request, ctx: DurableObjectState, env: Env) {
  const agent = settingsAgent(ctx.id.name)
  if (!agent) return denied()
  const [owner, saved] = await Promise.all([ownerIdentity(env, agent), ctx.storage.get<Ring>(storageKey)])
  const ring = saved ?? { revision: "initial", keys: [] }
  const active = ring.keys.filter(key => key.owner === owner?.hash && key.expiresAt > Date.now())
  if (active.length !== ring.keys.length) {
    ring.revision = crypto.randomUUID()
    ring.keys = active
    await ctx.storage.put(storageKey, ring)
  }
  if (request.url === base + "check") return authorize(request, ctx, ring, env)
  const body = await request.json<Management>()
  body.enabled = enabledModes(env)
  body.brokered = brokerEnabled(env)
  if (!owner || body.userID !== owner.userID) return denied()
  if (request.url === base + "list") return list(ring, owner.hash, body)
  const result = await mutate(request, ring, { owner: owner.hash, agent }, body)
  if (result instanceof Response) return result
  ring.revision = crypto.randomUUID()
  await ctx.storage.put(storageKey, ring)
  return list(ring, owner.hash, body, result.secret)
}

export function brokerEnabled(env: Pick<Env, "PROVIDER_CHANNEL_MODES">) {
  return env.PROVIDER_CHANNEL_MODES === "brokered-agent" || env.PROVIDER_CHANNEL_MODES === "brokered-both"
}

function isolatedKey(mode: string, enabled?: boolean) {
  return mode === "agent" && Boolean(enabled)
}

function usable(env: Env, key?: Key): key is Key {
  return Boolean(key && enabledModes(env)[key.mode] && Boolean(key.brokered) === isolatedKey(key.mode, brokerEnabled(env)))
}

type PrivateChecks = { onceOn?: number; credentialRevision?: number }

async function authorize(request: Request, ctx: DurableObjectState, ring: Ring, env: Env) {
  const { hash, admission, onceOn, credentialRevision } = await request.json<PrivateChecks & { hash: string; admission?: string }>()
  const key = ring.keys.find(item => constantTimeEqual(item.hash, hash))
  if (!usable(env, key)) return unauthorized()
  if (credentialRevision !== undefined && await providerRevision(ctx.storage) !== credentialRevision) return unauthorized()
  if (admission) {
    const denial = await admit(ctx, ring, key, { admission, onceOn })
    if (denial) return denial
  }
  return json({ id: key.id, mode: key.mode, alias: key.alias, createdAt: key.createdAt })
}

async function admit(ctx: DurableObjectState, ring: Ring, key: Key, { admission, onceOn }: { admission: string; onceOn: number | undefined }) {
  const window = Math.floor(Date.now() / day)
  if (key.window < window) { key.window = window; key.admissions = [] }
  // Private, non-replayable attempts are scoped to the same UTC day as the cap.
  // Once that window advances an old request cannot be accepted as fresh work.
  if (onceOn !== undefined && (onceOn !== window || key.window !== window || key.admissions.includes(admission))) {
    return providerError(409, "attempt_unavailable", "Expired or previously attempted. No response is stored.")
  }
  if (!key.admissions.includes(admission)) {
    if (key.admissions.length >= key.dailyRequests) return providerError(429, "rate_limit_exceeded", "Daily key limit reached.")
    key.admissions.push(admission)
    await ctx.storage.put(storageKey, ring)
  }
  return undefined
}

export async function manageProviderKeys(request: Request, env: Env, actor: Extract<AuthActor, { kind: "session" }>, { agent, scope }: { agent: AgentRef; scope: string }) {
  if (request.headers.get("x-aboiteau-session-id") !== actor.sessionID || request.headers.get("x-aboiteau-agent-scope") !== scope) return denied()
  if (!["GET", "POST", "DELETE"].includes(request.method)) return denied()
  if ((await ownerIdentity(env, agent))?.userID !== actor.userID) return denied()
  const read = request.method === "GET"
  const [input, credential] = await Promise.all([
    read ? undefined : readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null),
    enabledModes(env).model ? openAIKey(env, agent).catch(() => undefined) : undefined,
  ])
  const modelAvailable = Boolean(credential)
  return env.SETTINGS.getByName(agentSettingsName(agent)).fetch(base + (read ? "list" : "manage"), {
    method: read ? "POST" : request.method, body: JSON.stringify({ userID: actor.userID, modelAvailable, input }),
  })
}

export async function checkGrant(env: Env, { agent, hash }: ProviderProof, admission?: string, checks?: PrivateChecks): Promise<ProviderGrant | Response> {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch(base + "check", {
    method: "POST", body: JSON.stringify({ hash, admission, ...checks }),
  })
  if (!response.ok) return response.status === 429 || (checks?.onceOn !== undefined && response.status === 409) ? response : unauthorized()
  return { agent, hash, ...await response.json<Pick<ProviderGrant, "id" | "mode" | "alias" | "createdAt">>() }
}

export async function authenticateProvider(env: Env, request: Request) {
  const match = /^Bearer (sk-aboiteau(?:-isolated)?\.([\w-]{1,64})\.([\w-]{1,64})\.[a-f0-9]{64})$/i.exec(request.headers.get("authorization") ?? "")
  if (!match?.[1] || !match[2] || !match[3]) return unauthorized()
  const agent = { tenantID: match[2], agentID: match[3] }
  return validAgentRef(agent) ? checkGrant(env, { agent, hash: await sha256Hex(match[1]) }) : unauthorized()
}
