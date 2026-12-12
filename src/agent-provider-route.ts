import { safeDecode } from "./conversation-key"
import { providerAccountKey } from "./agent-provider-store"
import type { AgentModel } from "./agent-providers"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { AgentRef } from "./tenancy"
import { isTurnModel } from "./turn-model"
import type { SettingsHandle } from "./vault"

export const providerPath = "/agent-providers"
export const providerRevisionHeader = "x-aboiteau-provider-revision"
export const liveModelHeader = "x-aboiteau-live-model"
const headers = { "cache-control": "private, no-store" }
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,191}$/
type Connect = { integrationID: string; replace?: string }
type Attempt = { integrationID: string; attemptID: string; owner: string }

export type ProviderCommand =
  | { operation: "models" | "integrations"; owner?: string; refresh?: boolean }
  | { operation: "refresh" }
  | ({ operation: "key"; key: string } & Connect)
  | ({ operation: "oauth"; methodID: string; owner: string } & Connect)
  | ({ operation: "disconnect"; replace: string } & Connect)
  | ({ operation: "cancel" | "status" | "complete"; code?: string } & Attempt)

function safeValue(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,8192}$/.test(value)
}

function connect(integrationID: string, method: string, value: Record<string, unknown>, owner: string): ProviderCommand | undefined {
  const { replace, methodID, key } = value
  if (replace !== undefined && (typeof replace !== "string" || !id.test(replace))) return
  if (Object.keys(value).some(field => field !== "replace" && field !== (method === "key" ? "key" : "methodID"))) return
  if (method === "key" && safeValue(key)) return { operation: "key", integrationID, key, replace }
  if (method === "oauth" && methodID === "device" && integrationID === "opencode") return { operation: "oauth", integrationID, methodID, replace, owner }
  return undefined
}

function providerPathParts(parts: string[]) {
  const [, integrationID = "", kind = "", method = "", attemptID = "", action = ""] = parts
  return { integrationID, kind, method, attemptID, action }
}

async function submission(request: Request, parts: string[], owner: string): Promise<ProviderCommand | undefined> {
  const { integrationID, kind, method, attemptID, action } = providerPathParts(parts)
  if (kind !== "connect") return
  const body = await readBoundedJsonResponse(new Response(request.body), 12_288, 5000).catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body)) return
  if (parts.length === 4) return connect(integrationID, method, body as Record<string, unknown>, owner)
  if (method !== "oauth") return
  if (parts.length === 5 && !Object.keys(body).length) return { operation: "status", integrationID, attemptID, owner }
  if (parts.length !== 6) return
  return complete(body, { integrationID, attemptID, owner }, action)
}

function complete(body: object, attempt: Attempt, action: string): ProviderCommand | undefined {
  if (action === "complete" && Object.keys(body).length === 1 && "code" in body && safeValue(body.code)) {
    return { operation: "complete", ...attempt, code: body.code }
  }
  return undefined
}

function existing(method: string, parts: string[], owner: string): ProviderCommand | undefined {
  const { integrationID, kind, method: action, attemptID } = providerPathParts(parts)
  if (method === "DELETE" && parts.length === 4 && kind === "connections") {
    return { operation: "disconnect", integrationID, replace: action }
  }
  if (parts.length !== 5 || kind !== "connect" || action !== "oauth") return
  if (method === "DELETE") return { operation: "cancel", integrationID, attemptID, owner }
  return undefined
}

async function parse(request: Request, owner: string): Promise<ProviderCommand | undefined> {
  const path = new URL(request.url).pathname.slice("/api/agent/".length)
  if (request.method === "GET" && (path === "models" || path === "integrations")) return { operation: path, owner, refresh: new URL(request.url).searchParams.get("refresh") === "1" }
  const parts = path.split("/").map(segment => safeDecode(segment) ?? "")
  if (parts[0] !== "integrations" || parts.length < 4 || !parts.every(part => id.test(part))) return
  return request.method === "POST" ? submission(request, parts, owner) : existing(request.method, parts, owner)
}

function send(env: Env, agent: AgentRef, command: ProviderCommand) {
  const key = providerAccountKey(agent)
  return env.CONVERSATION.getByName(key).fetch("https://conversation" + providerPath, {
    method: "POST", headers: { "x-conversation-key": key }, body: JSON.stringify(command),
  })
}

export async function agentProviderRoute(request: Request, env: Env, agent: AgentRef, session: string) {
  const command = await parse(request, await sha256Hex(session))
  if (!command) return Response.json({ error: "Unsupported provider request." }, { status: 400, headers })
  const result = await send(env, agent, command)
  return new Response(result.body, { status: result.status, headers: { ...headers, "content-type": "application/json" } })
}

/** Never enter the serialized Settings queue with an outstanding runtime request.
 * The Settings DO independently checks the submitted version and approved model. */
export async function saveWithLiveModel(env: Env, agent: AgentRef, settings: SettingsHandle, update: object) {
  const target = "https://settings/preferences"
  const current = await settings.fetch(target)
  if (!current.ok) return current
  const before = await current.json<{ model: string; version: number }>()
  const { model, expectedVersion } = update as Record<string, unknown>
  const approval = new Headers()
  if (expectedVersion === before.version && isTurnModel(model) && model !== before.model) {
    const result = await send(env, agent, { operation: "models" })
    if (!result.ok) return Response.json({ error: "Refresh models and try again.", field: "model" }, { status: 503, headers })
    approval.set(providerRevisionHeader, result.headers.get(providerRevisionHeader) ?? "")
    const { models } = await result.json<{ models: AgentModel[] }>()
    if (models.some(item => item.enabled && item.ref === model)) approval.set(liveModelHeader, model)
  }
  return settings.fetch(target, { method: "PUT", headers: approval, body: JSON.stringify(update) })
}

/** Live model checks carry the provider revision through the Settings write. */
export async function liveAgentModels(env: Env, agent: AgentRef, revision: number) {
  const result = await send(env, agent, { operation: "models" })
  if (!result.ok || result.headers.get(providerRevisionHeader) !== String(revision)) return []
  const { models } = await result.json<{ models: AgentModel[] }>()
  return models.filter(item => item.enabled).map(item => item.ref)
}
