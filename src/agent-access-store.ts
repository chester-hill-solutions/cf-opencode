import { teamStore } from "./workspace-team-store"
import type { Env } from "./env"
import { AUTH_BINDING_PREFIX, parseAuthBinding } from "./auth-session"
import { accessResponse, grantStoreRoute } from "./agent-access-grant"
import { agentSettingsName, DEFAULT_AGENT, settingsAgent } from "./vault"

export interface AgentChoice {
  userID: string | null
  agentScope: string
  grantRevision: string | null
}

const prefix = "/agent-access/"
const initial: AgentChoice = { userID: null, agentScope: "initial", grantRevision: null }
export const choiceURL = (sessionID: string) => "https://settings" + prefix + "session/" + encodeURIComponent(sessionID)

function validChoice(choice: AgentChoice) {
  return typeof choice?.userID === "string" && typeof choice.agentScope === "string" && choice.agentScope.length > 0 &&
    (choice.grantRevision === null || (typeof choice.grantRevision === "string" && choice.grantRevision.length > 0))
}

async function stillBound(ctx: DurableObjectState, sessionID: string, userID: string | null) {
  const binding = parseAuthBinding(await ctx.storage.get(AUTH_BINDING_PREFIX + sessionID))
  return binding && !binding.revokedAt && binding.sessionID === sessionID && binding.userID === userID && agentSettingsName(binding) === ctx.id.name
}

/** The Settings fetch queue serializes this compare-and-set with sign-out and other tabs. */
async function choiceRoute(request: Request, ctx: DurableObjectState, sessionID: string) {
  const key = "agent-choice:" + sessionID
  const stored = await ctx.storage.get<AgentChoice>(key)
  if (stored !== undefined && !validChoice(stored)) return accessResponse({ error: "Invalid selection" }, 503)
  const current = stored ?? initial
  if (request.method === "GET") return accessResponse(current)
  if (request.method !== "POST") return new Response(null, { status: 405 })
  const choice = await request.json<AgentChoice>()
  if (!validChoice(choice)) return accessResponse({ error: "Invalid selection" }, 400)
  if (choice.agentScope !== current.agentScope) {
    return accessResponse({ code: "agent_scope_changed", error: "Reload the active agent" }, 409)
  }
  if (!await stillBound(ctx, sessionID, choice.userID)) return accessResponse({ error: "Access denied" }, 403)
  const agentScope = crypto.randomUUID()
  await ctx.storage.put(key, { ...choice, agentScope })
  return accessResponse({ agentScope })
}

export async function agentAccessStore(request: Request, ctx: DurableObjectState, env: Env) {
  const db = env.TENANCY
  const path = new URL(request.url).pathname.slice(prefix.length)
  if (path.startsWith("team/")) return teamStore(request, ctx, env)
  if (path === "grant" && ctx.id.name === agentSettingsName(DEFAULT_AGENT) && db) {
    return grantStoreRoute(request, ctx.storage, db)
  }
  const sessionID = /^session\/([A-Za-z0-9_-]{1,128})$/.exec(path)?.[1]
  if (sessionID && settingsAgent(ctx.id.name)) return choiceRoute(request, ctx, sessionID)
  return new Response(null, { status: 403 })
}
