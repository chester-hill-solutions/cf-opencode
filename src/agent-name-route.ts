import { normalizeAgentName } from "./agent-name"
import { nameSuggestions, suggestionAvailable } from "./agent-name-suggestion"
import type { AuthActor } from "./auth-session"
import { nameRoute, NameStep, type NameBody } from "./blood/api-agent-name-route"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { changedRows, validAgentRef, type AgentRef, type TenancyDatabase } from "./tenancy"
import type { WorkspaceRequest } from "./workspace-request"
import { DEFAULT_AGENT } from "./vault"

type Actor = Extract<AuthActor, { kind: "session" }>
const headers = { "cache-control": "private, no-store" }
function error(code: NameStep) {
  const reply = nameRoute.error(code)
  return Response.json({ error: reply.error }, { status: reply.status, headers })
}

function same(a: AgentRef, b: AgentRef) {
  return a.tenantID === b.tenantID && a.agentID === b.agentID
}

function scopeFor(actor: Actor, agent: AgentRef) {
  const home = actor.binding
  return nameRoute.scope({
    active: home?.revokedAt === null,
    user: home?.userID === actor.userID,
    session: home?.sessionID === actor.sessionID,
    personal: !!home && same(home, agent),
    fallback: same(DEFAULT_AGENT, agent),
  })
}

async function readBody(request: Request, action: NameBody) {
  const value = await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  const object = !!value && typeof value === "object" && !Array.isArray(value)
  const body = object ? value : {}
  const expected = "expectedName" in body ? body.expectedName : undefined
  const step = nameRoute.body(action, {
    object, keys: Object.keys(body).length, name: "name" in body, expected: typeof expected === "string",
  })
  return { step, body, expected, input: "name" in body ? body.name : undefined }
}

async function nameView(env: Env, { agent, features }: Naming, name: string, canRename: boolean) {
  return Response.json({
    name, canRename, suggestionAvailable: canRename && features.nameSuggestions && await suggestionAvailable(env, agent),
  }, { headers })
}

async function rename(db: TenancyDatabase, actor: Actor, workspace: Naming, data: { env: Env; input: unknown; expected: unknown }) {
  const { agent } = workspace
  const { env, input, expected } = data
  const name = normalizeAgentName(input)
  if (!name) return error(NameStep.Invalid)
  // Check both the owner and the original label in the same write as the rename.
  const result = await db.prepare(`UPDATE agents SET name = ?1
    WHERE tenant_id = ?2 AND id = ?3 AND name = ?4
      AND EXISTS (SELECT 1 FROM tenants t JOIN "user" u ON t.owner_user_id = u.id
        WHERE t.id = ?2 AND u.id = ?5 AND u.email_verified = 1)`)
    .bind(name, agent.tenantID, agent.agentID, expected, actor.userID).run()
  const resultStep = nameRoute.written(changedRows(result))
  return resultStep === NameStep.View ? nameView(env, workspace, name, true) : error(resultStep)
}

async function dispatch(request: Request, env: Env, actor: Actor, workspace: Naming) {
  const { agent } = workspace
  const db = env.TENANCY
  if (!db) return error(NameStep.Denied)
  const operation = request.method + " " + new URL(request.url).pathname
  const scope = scopeFor(actor, agent)
  if (scope === NameStep.Denied) return error(scope)
  const row = await db.prepare(`SELECT a.name, t.owner_user_id FROM agents a
    JOIN tenants t ON a.tenant_id = t.id JOIN "user" u ON u.id = ?3
    WHERE t.id = ?1 AND a.id = ?2 AND u.email_verified = 1`)
    .bind(agent.tenantID, agent.agentID, actor.userID).first<{ name: string; owner_user_id: string | null }>()
  if (!row) return error(NameStep.Denied)
  const action = nameRoute.action(operation, scope, row.owner_user_id === actor.userID, row.owner_user_id === null)
  if (action === NameStep.Denied) return error(action)
  if (action === NameStep.View || action === NameStep.ReadOnly) return nameView(env, workspace, row.name, action === NameStep.View)
  if (action === NameStep.Settings) return nameSuggestions(env, agent, "GET", {})

  const { step, body, expected, input } = await readBody(request, action)
  if (step === NameStep.Submit) return nameSuggestions(env, agent, request.method, body)
  if (step !== NameStep.Rename) return error(step)
  return rename(db, actor, workspace, { env, input, expected })
}

type Naming = Pick<WorkspaceRequest, "agent" | "features">

/** Called only after workspace authorization verifies the session and selection epoch. */
export async function agentNameRoute(request: Request, env: Env, actor: Actor, workspace: Naming): Promise<Response> {
  if (!validAgentRef(workspace.agent)) return error(NameStep.Denied)
  if (!workspace.features.nameSuggestions && new URL(request.url).pathname.endsWith("/suggest")) return error(NameStep.Denied)
  try {
    return await dispatch(request, env, actor, workspace)
  } catch {
    return error(NameStep.Unavailable)
  }
}
