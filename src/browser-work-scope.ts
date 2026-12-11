import type { AuthActor } from "./auth-session"
import { KEY_PATTERN, safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { agentKeyPrefix, parseConversationKey, validAgentRef, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { settingsDo } from "./worker-routes"

type BrowserActor = Extract<AuthActor, { kind: "session" }>
const noStore = { "cache-control": "private, no-store" }
const browserPaths: Readonly<Record<string, readonly RegExp[]>> = {
  GET: [
    /^$/, /^(?:context|events|questions)$/, /^turns(?:\/[^/]+(?:\/reply)?)?$/,
    /^workspace\/(?:profile|discard|repository|preflight|sync|publish|automation)$/,
    /^workspace\/review(?:\/(?:changes|patch|summary|source-checkpoint\/patch))?$/,
  ],
  POST: [
    /^messages(?:\/replay)?$/, /^questions\/[^/]+$/, /^turns\/[^/]+\/cancel$/,
    /^workspace\/(?:discard|sync|publish|review\/(?:restore|github-ci))$/,
    /^workspace\/automation\/(?:preview|run|github\/preview|slack-destination\/verify)$/,
  ],
  PUT: [/^workspace\/(?:automation|profile|repository|sync)$/],
}

function denied(): Response { return Response.json({ error: "workspace access denied" }, { status: 403, headers: noStore }) }
function unavailable(): Response { return Response.json({ error: "workspace scope is unavailable" }, { status: 503, headers: noStore }) }

async function verifiedAgent(env: Env, actor: BrowserActor): Promise<AgentRef | undefined> {
  const agent = actor.binding ?? undefined
  if (!validAgentRef(agent) || !env.TENANCY) return undefined
  const row = await env.TENANCY.prepare(`SELECT a.id FROM agents a JOIN tenants t ON a.tenant_id = t.id
    JOIN "user" u ON t.owner_user_id = u.id
    WHERE t.id = ?1 AND a.id = ?2 AND u.id = ?3 AND u.email_verified = 1`)
    .bind(agent.tenantID, agent.agentID, actor.userID).first<{ id: string }>()
  return row ? { tenantID: agent.tenantID, agentID: agent.agentID } : undefined
}

function isAgentKey(key: string, agent: AgentRef): boolean {
  const parsed = parseConversationKey(key)
  return KEY_PATTERN.test(key) && parsed?.tenantID === agent.tenantID && parsed.agentID === agent.agentID && key.length > agentKeyPrefix(agent).length
}

function scopedConversation(request: Request, parts: string[], agent: AgentRef): boolean {
  if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) return false
  const key = safeDecode(parts[2])
  const allowed = browserPaths[request.method]
  return Boolean(key && isAgentKey(key, agent) && allowed?.some(pattern => pattern.test(parts.slice(3).join("/"))))
}

interface RegistryItem { key: string; lastSeenAt: number }

function isScopedRegistryItem(value: unknown, agent: AgentRef): value is RegistryItem {
  if (!value || typeof value !== "object") return false
  const { key, lastSeenAt } = value as Partial<RegistryItem>
  return typeof key === "string" && isAgentKey(key, agent) && Number.isFinite(lastSeenAt)
}

async function scopedRegistry(env: Env, agent: AgentRef): Promise<Response> {
  const response = await settingsDo(env, `/conversations?agentPrefix=${encodeURIComponent(agentKeyPrefix(agent))}`)
  if (!response.ok) return unavailable()
  const { conversations } = await response.json() as { conversations?: unknown }
  if (!Array.isArray(conversations)) return unavailable()
  return Response.json({ conversations: conversations.filter(item => isScopedRegistryItem(item, agent)).map(({ key, lastSeenAt }) => ({ key, lastSeenAt })) },
    { headers: noStore })
}

async function scopedUsage(env: Env, agent: AgentRef): Promise<Response> {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const [usage, config] = await Promise.all([settings.fetch("https://settings/usage/today"), settings.fetch("https://settings/get")])
  if (!usage.ok || !config.ok) return unavailable()
  const [totals, { dailyBudgetUSD }] = await Promise.all([usage.json<Record<string, unknown>>(), config.json<{ dailyBudgetUSD?: number }>()])
  return Response.json({ ...totals, budgetUSD: dailyBudgetUSD ?? 0 }, { headers: noStore })
}

/** Only an explicitly allowed browser operation may reach the existing Work table. */
export async function browserWorkBoundary(request: Request, env: Env, url: URL, actor: AuthActor): Promise<Response | undefined> {
  if (actor.kind === "bearer") return undefined
  const operation = `${request.method} ${url.pathname}`
  if (operation === "GET /api/models") return undefined
  try {
    const agent = await verifiedAgent(env, actor)
    if (!agent) return denied()
    if (operation === "GET /api/conversations") return scopedRegistry(env, agent).catch(unavailable)
    if (operation === "GET /api/usage") return scopedUsage(env, agent).catch(unavailable)
    return scopedConversation(request, url.pathname.split("/").filter(Boolean), agent) ? undefined : denied()
  } catch { return unavailable() }
}
