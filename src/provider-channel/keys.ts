import { providerKeysBackend as backend } from "../blood/api-provider-keys"
import type { ProviderKeyPlan } from "../blood/api-provider-keys"
import { ownerIdentity } from "../workspace-owner-identity"
import { AgentProviderStore, providerRevision } from "../agent-provider-store"
import type { AuthActor } from "../auth-session"
import { hashOpaqueToken } from "@chester-hill-solutions/auth"
import { Buffer } from "node:buffer"
import { timingSafeEqual } from "node:crypto"
import type { Env } from "../env"
import { readBoundedJsonResponse } from "../http-json"
import { validAgentRef, type AgentRef } from "../tenancy"
import { agentSettingsName, settingsAgent } from "../vault"
import { providerError, type ProviderTarget } from "./types"

export const keyPath = "/api/agent/provider-keys"
const storageKey = "provider-channel.keys"
const base = "https://settings/provider-channel/"
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "private, no-store" } })
function refusal({ status, message, code }: ProviderKeyPlan) {
  return code ? providerError(status, code, message) : json({ error: message }, status)
}
const ownerGate = (matched: boolean) => backend.providerKeyPlan({ stage: "owner", matched })
const unauthorized = () => refusal(backend.providerKeyPlan({ stage: "bearer", valid: false }))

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
  const key = backend.providerOpenAIKey(snapshot, revision)
  return key ? { key, revision: snapshot.revision } : undefined
}

function aliases(owner: string) {
  return { agent: "aboiteau-agent-" + owner.slice(0, 16), model: "aboiteau-model-" + owner.slice(0, 16) }
}

export function enabledModes({ PROVIDER_CHANNEL_MODES: value }: Pick<Env, "PROVIDER_CHANNEL_MODES">) {
  const { model, agent } = backend.providerKeyModes(value ?? "")
  return { model, agent }
}

function list(ring: Ring, owner: string, body: Management, secret?: string) {
  const keys = ring.keys.map(({ id, alias, mode, name, createdAt, expiresAt, dailyRequests, window, admissions }) => ({
    id, alias, mode, name, createdAt, expiresAt, dailyRequests,
    usedToday: backend.providerKeyPlan({ stage: "list", now: Date.now(), window, count: admissions.length }).usedToday,
  }))
  return json({ revision: ring.revision, keys, aliases: aliases(owner), modelAvailable: body.modelAvailable, enabled: body.enabled, ...(secret ? { secret } : {}) })
}

type Management = { enabled: ReturnType<typeof enabledModes>; userID: string; modelAvailable: boolean; input?: unknown }

function revoke(ring: Ring, input: unknown) {
  const parsed = backend.providerKeyRemove(input)
  const remaining = parsed ? ring.keys.filter(item => item.id !== parsed.id) : ring.keys
  const plan = backend.providerKeyPlan({ stage: "mutate", method: "DELETE", valid: Boolean(parsed), revisionLength: parsed?.expectedRevision.length,
    matched: parsed?.expectedRevision === ring.revision, count: ring.keys.length - remaining.length })
  if (plan.action !== "revoke") return refusal(plan)
  ring.keys = remaining
  return { secret: undefined }
}

async function mutate(request: Request, ring: Ring, scope: { owner: string; agent: AgentRef; setting: string }, body: Management) {
  const method = request.method
  if (method === "DELETE") return revoke(ring, body.input)
  const { owner, agent, setting } = scope
  const parsed = backend.providerKeyCreate(body.input)
  if (!parsed) return refusal(backend.providerKeyPlan({ stage: "mutate", method, valid: false, matched: false, count: 0 }))
  const { mode, dailyRequests, name, expiresDays, expectedRevision } = parsed
  const plan = backend.providerKeyPlan({ stage: "mutate", method, valid: true, setting, mode,
    revisionLength: expectedRevision.length, nameLength: name.length, matched: expectedRevision === ring.revision,
    count: ring.keys.length, available: Boolean(body.modelAvailable), days: expiresDays, limit: dailyRequests })
  if (plan.action === "reject") return refusal(plan)
  const brokered = plan.action === "isolate"
  const secret = [brokered ? "sk-aboiteau-isolated" : "sk-aboiteau", agent.tenantID, agent.agentID, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")].join(".")
  const createdAt = Date.now()
  const { expiresAt, window } = backend.providerKeyPlan({ stage: "issue", now: createdAt, days: expiresDays })
  ring.keys.push({ brokered, id: crypto.randomUUID(), alias: aliases(owner)[mode], owner, name, mode, createdAt, dailyRequests,
    hash: hashOpaqueToken(secret), expiresAt, window, admissions: [] })
  return { secret }
}

/** Private, serialized by the agent Settings queue. No secret or hash in list responses. */
export async function providerKeyStore(request: Request, ctx: DurableObjectState, env: Env) {
  const agent = settingsAgent(ctx.id.name)
  if (!agent) return refusal(ownerGate(false))
  const [owner, saved] = await Promise.all([ownerIdentity(env, agent), ctx.storage.get<Ring>(storageKey)])
  const ring = saved ?? { revision: "initial", keys: [] }
  const active = ring.keys.filter(key => {
    const matched = key.owner === owner?.hash
    return backend.providerKeyPlan({ stage: "active", matched, expiresAt: key.expiresAt, now: matched ? Date.now() : 0 }).action === "keep"
  })
  if (active.length !== ring.keys.length) {
    ring.revision = crypto.randomUUID()
    ring.keys = active
    await ctx.storage.put(storageKey, ring)
  }
  if (request.url === base + "check") return authorize(request, ctx, ring, env)
  const body = await request.json<Management>()
  body.enabled = enabledModes(env)
  const gate = ownerGate(Boolean(owner && body.userID === owner.userID))
  if (!owner || gate.action === "reject") return refusal(gate)
  if (request.url === base + "list") return list(ring, owner.hash, body)
  const result = await mutate(request, ring, { owner: owner.hash, agent, setting: channelSetting(env) }, body)
  if (result instanceof Response) return result
  ring.revision = crypto.randomUUID()
  await ctx.storage.put(storageKey, ring)
  return list(ring, owner.hash, body, result.secret)
}

function channelSetting(env: Pick<Env, "PROVIDER_CHANNEL_MODES">) {
  return env.PROVIDER_CHANNEL_MODES ?? ""
}

export function brokerEnabled(env: Pick<Env, "PROVIDER_CHANNEL_MODES">) {
  return backend.providerKeyModes(channelSetting(env)).brokered
}

type PrivateChecks = { onceOn?: number; credentialRevision?: number }

async function authorize(request: Request, ctx: DurableObjectState, ring: Ring, env: Env) {
  const { hash, admission, onceOn, credentialRevision } = await request.json<PrivateChecks & { hash: string; admission?: string }>()
  const candidate = new TextEncoder().encode(hash)
  const key = ring.keys.find(item => {
    const stored = Buffer.from(item.hash)
    return stored.length === candidate.length && timingSafeEqual(stored, candidate)
  })
  if (!key) return unauthorized()
  const access = backend.providerKeyPlan({ stage: "access", setting: channelSetting(env),
    mode: key.mode, brokered: Boolean(key.brokered), available: Boolean(admission) })
  if (access.action === "reject") return refusal(access)
  if (credentialRevision !== undefined && await providerRevision(ctx.storage) !== credentialRevision) return unauthorized()
  if (access.action === "meter" && admission) {
    const denial = await admit(ctx, ring, key, { admission, onceOn })
    if (denial) return denial
  }
  return json({ id: key.id, mode: key.mode, alias: key.alias, createdAt: key.createdAt })
}

async function admit(ctx: DurableObjectState, ring: Ring, key: Key, { admission, onceOn }: { admission: string; onceOn: number | undefined }) {
  const now = Date.now()
  const plan = backend.providerKeyPlan({ stage: "meter", now, window: key.window,
    matched: key.admissions.includes(admission), count: key.admissions.length, limit: key.dailyRequests })
  if (plan.action === "reset") { key.window = plan.window; key.admissions = [] }
  // Private, non-replayable attempts are scoped to the same UTC day as the cap.
  // Once that window advances an old request cannot be accepted as fresh work.
  if (onceOn !== undefined && (onceOn !== Math.floor(now / 86_400_000) || key.window !== onceOn || key.admissions.includes(admission))) {
    return providerError(409, "attempt_unavailable", "Expired or previously attempted. No response is stored.")
  }
  if (plan.action === "reject") return refusal(plan)
  if (plan.action !== "grant") {
    key.admissions.push(admission)
    await ctx.storage.put(storageKey, ring)
  }
  return undefined
}

export async function manageProviderKeys(request: Request, env: Env, actor: Extract<AuthActor, { kind: "session" }>, { agent, scope }: { agent: AgentRef; scope: string }) {
  const gate = backend.providerKeyPlan({ stage: "manage", method: request.method,
    valid: request.headers.get("x-aboiteau-session-id") === actor.sessionID,
    matched: request.headers.get("x-aboiteau-agent-scope") === scope })
  if (gate.action === "reject") return refusal(gate)
  const owner = ownerGate((await ownerIdentity(env, agent))?.userID === actor.userID)
  if (owner.action === "reject") return refusal(owner)
  const read = gate.action === "list"
  const [input, credential] = await Promise.all([
    read ? undefined : readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null),
    enabledModes(env).model ? openAIKey(env, agent).catch(() => undefined) : undefined,
  ])
  const modelAvailable = Boolean(credential)
  return env.SETTINGS.getByName(agentSettingsName(agent)).fetch(base + gate.action, {
    method: read ? "POST" : request.method, body: JSON.stringify({ userID: actor.userID, modelAvailable, input }),
  })
}

export async function checkGrant(env: Env, { agent, hash }: ProviderProof, admission?: string, checks?: PrivateChecks): Promise<ProviderGrant | Response> {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch(base + "check", {
    method: "POST", body: JSON.stringify({ hash, admission, ...checks }),
  })
  if (checks?.onceOn !== undefined && response.status === 409) return response
  const plan = backend.providerKeyPlan({ stage: "grant", valid: response.ok, status: response.status })
  if (plan.action !== "grant") return plan.action === "forward" ? response : refusal(plan)
  return { agent, hash, ...await response.json<Pick<ProviderGrant, "id" | "mode" | "alias" | "createdAt">>() }
}

export async function authenticateProvider(env: Env, request: Request) {
  const match = /^Bearer (sk-aboiteau(?:-isolated)?\.([\w-]{1,64})\.([\w-]{1,64})\.[a-f0-9]{64})$/i.exec(request.headers.get("authorization") ?? "")
  if (!match?.[1] || !match[2] || !match[3]) return unauthorized()
  const agent = { tenantID: match[2], agentID: match[3] }
  const plan = backend.providerKeyPlan({ stage: "bearer", valid: validAgentRef(agent) })
  return plan.action === "check" ? checkGrant(env, { agent, hash: hashOpaqueToken(match[1]) }) : refusal(plan)
}
