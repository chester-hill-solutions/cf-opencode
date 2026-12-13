import { normalizeAgentName } from "./agent-name"
import { nameSuggestions, suggestionAvailable } from "./agent-name-suggestion"
import type { AuthActor } from "./auth-session"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { changedRows, validAgentRef, type AgentRef, type TenancyDatabase } from "./tenancy"
import type { WorkspaceRequest } from "./workspace-request"
import { DEFAULT_AGENT } from "./vault"

type Actor = Extract<AuthActor, { kind: "session" }>
const headers = { "cache-control": "private, no-store" }
const error = (status: number, message: string) => Response.json({ error: message }, { status, headers })
const denied = () => error(403, "Agent name access denied.")

async function readBody(request: Request) {
  const value = await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value
}

function same(a: AgentRef, b: AgentRef) {
  return a.tenantID === b.tenantID && a.agentID === b.agentID
}

async function currentName(db: TenancyDatabase, actor: Actor, agent: AgentRef) {
  const home = actor.binding
  if (!home || home.revokedAt !== null || home.userID !== actor.userID || home.sessionID !== actor.sessionID) return
  // The caller has verified the selected grant. It never confers ownership.
  const personal = same(home, agent)
  if (!personal && !same(DEFAULT_AGENT, agent)) return
  const row = await db.prepare(`SELECT a.name, t.owner_user_id FROM agents a
    JOIN tenants t ON a.tenant_id = t.id JOIN "user" u ON u.id = ?3
    WHERE t.id = ?1 AND a.id = ?2 AND u.email_verified = 1`)
    .bind(agent.tenantID, agent.agentID, actor.userID).first<{ name: string; owner_user_id: string | null }>()
  if (!row || (personal ? row.owner_user_id !== actor.userID : row.owner_user_id !== null)) return
  return { name: row.name, canRename: personal }
}

async function rename(db: TenancyDatabase, actor: Actor, agent: AgentRef, body: object) {
  if (Object.keys(body).length !== 2 || !("name" in body) || !("expectedName" in body) || typeof body.expectedName !== "string") {
    return error(400, "Send the name and the previous name.")
  }
  const name = normalizeAgentName(body.name)
  if (!name) return error(400, "Enter a valid agent name.")
  // Check both the owner and the original label in the same write as the rename.
  const result = await db.prepare(`UPDATE agents SET name = ?1
    WHERE tenant_id = ?2 AND id = ?3 AND name = ?4
      AND EXISTS (SELECT 1 FROM tenants t JOIN "user" u ON t.owner_user_id = u.id
        WHERE t.id = ?2 AND u.id = ?5 AND u.email_verified = 1)`)
    .bind(name, agent.tenantID, agent.agentID, body.expectedName, actor.userID).run()
  if (changedRows(result) !== 1) return error(409, "Agent name changed. Reload it before saving.")
  return { name, canRename: true }
}

async function dispatch(request: Request, env: Env, actor: Actor, { agent, features }: Naming) {
  const db = env.TENANCY
  if (!db) return denied()
  const operation = request.method + " " + new URL(request.url).pathname
  const suggestions = features.nameSuggestions
  const current = await currentName(db, actor, agent)
  if (!current) return denied()
  const view = async (info: typeof current) => Response.json({
    ...info, suggestionAvailable: info.canRename && suggestions && await suggestionAvailable(env, agent),
  }, { headers })
  if (operation === "GET /api/agent/name") return view(current)
  if (!current.canRename) return denied()
  if (operation === "GET /api/agent/name/suggest") return nameSuggestions(env, agent, "GET", {})
  const body = await readBody(request)
  if (!body) return error(400, "Send a JSON object.")
  if (["POST /api/agent/name/suggest", "PUT /api/agent/name/suggest"].includes(operation)) return nameSuggestions(env, agent, request.method, body)
  if (operation !== "PUT /api/agent/name") return error(400, "Unsupported name request.")
  const result = await rename(db, actor, agent, body)
  return result instanceof Response ? result : view(result)
}

type Naming = Pick<WorkspaceRequest, "agent" | "features">

/** Called only after workspace authorization verifies the session and selection epoch. */
export async function agentNameRoute(request: Request, env: Env, actor: Actor, workspace: Naming): Promise<Response> {
  if (!validAgentRef(workspace.agent)) return denied()
  if (!workspace.features.nameSuggestions && new URL(request.url).pathname.endsWith("/suggest")) return denied()
  try {
    return await dispatch(request, env, actor, workspace)
  } catch {
    return error(503, "Agent names are temporarily unavailable.")
  }
}
