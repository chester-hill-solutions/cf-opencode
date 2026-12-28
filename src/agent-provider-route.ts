import type { ProviderRoutePlan, ProviderSubmission } from "./blood/api-agent-provider-route"
import { agentProviderRouteBackend as backend } from "./blood/api-agent-provider-route"
import { providerAccountKey } from "./agent-provider-store"
import type { AgentModel } from "./agent-providers"
// Keep digest bytes in the host, including the hex conversion.
import { sha256Hex } from "./settings-usage-ledger"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { AgentRef } from "./tenancy"
import { isTurnModel } from "./turn-model"
import type { SettingsHandle } from "./vault"

const policy = backend.agentProviderConstants()
export const providerPath = policy.path
export const providerRevisionHeader = policy.revision
export const liveModelHeader = policy.live
const headers = { "cache-control": "private, no-store" }
type Connect = { integrationID: string; replace?: string }
type Attempt = { integrationID: string; attemptID: string; owner: string }

export type ProviderCommand =
  | { operation: "models" | "integrations"; owner?: string; refresh?: boolean }
  | { operation: "refresh" }
  | ({ operation: "key"; key: string } & Connect)
  | ({ operation: "oauth"; methodID: string; owner: string } & Connect)
  | ({ operation: "disconnect"; replace: string } & Connect)
  | ({ operation: "cancel" | "status" | "complete"; code?: string } & Attempt)

// Zero represents a missing, non-string or non-printable secret.
function printableLength(value: unknown) {
  return typeof value === "string" && !/[^!-~]/.test(value) ? value.length : 0
}

async function parse(request: Request, owner: string): Promise<ProviderCommand | undefined> {
  const url = new URL(request.url)
  const path = url.pathname.slice("/api/agent/".length)
  const plan = backend.agentProviderPlan(request.method, path, url.searchParams.get("refresh") === "1")
  const { operation, integrationID, attemptID, refresh } = plan
  switch (operation) {
    case "reject": return
    case "models":
    case "integrations": return { operation, owner, refresh }
    case "disconnect": return { operation, integrationID, replace: plan.replace }
    case "cancel": return { operation, integrationID, attemptID, owner }
  }
  return submission(request, operation, plan, owner)
}

function replacementFact(value: unknown) {
  return typeof value === "string" && !/[\uD800-\uDFFF]/.test(value) ? value : ""
}

async function submission(request: Request, operation: ProviderSubmission, { integrationID, attemptID }: ProviderRoutePlan, owner: string): Promise<ProviderCommand | undefined> {
  const body = await readBoundedJsonResponse(new Response(request.body), policy.limit, policy.timeout).catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body)) return
  const { replace, methodID, key, code } = body as Record<string, unknown>
  if (!backend.agentProviderAccept({
    operation, fields: Object.keys(body).length, hasReplace: replace !== undefined,
    replace: replacementFact(replace),
    device: methodID === "device", keyLength: printableLength(key), codeLength: printableLength(code),
  })) return
  const replacement = replace as string | undefined
  switch (operation) {
    case "key": return { operation, integrationID, key: key as string, replace: replacement }
    case "oauth": return { operation, integrationID, methodID: "device", replace: replacement, owner }
    case "status": return { operation, integrationID, attemptID, owner }
    case "complete": return { operation, integrationID, attemptID, owner, code: code as string }
    case "discard": return
  }
}

function send(env: Env, agent: AgentRef, command: ProviderCommand) {
  const key = providerAccountKey(agent)
  return env.CONVERSATION.getByName(key).fetch("https://conversation" + providerPath, {
    method: "POST", headers: { "x-conversation-key": key }, body: JSON.stringify(command),
  })
}

export async function agentProviderRoute(request: Request, env: Env, agent: AgentRef, session: string) {
  const command = await parse(request, await sha256Hex(session))
  if (!command) return Response.json(policy.unsupported.body, { status: policy.unsupported.status, headers })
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
  const currentVersion = expectedVersion === before.version
  const valid = currentVersion && isTurnModel(model)
  if (backend.agentProviderModel({ stage: "save", current: currentVersion, valid, changed: valid && model !== before.model }) === "probe") {
    const result = await send(env, agent, { operation: "models" })
    if (backend.agentProviderModel({ stage: "approval", ok: result.ok }) === "unavailable") {
      return Response.json(policy.unavailable.body, { status: policy.unavailable.status, headers })
    }
    approval.set(providerRevisionHeader, result.headers.get(providerRevisionHeader) ?? "")
    const { models } = await result.json<{ models: AgentModel[] }>()
    const approved = models.some(item => {
      const enabled = Boolean(item.enabled)
      return backend.agentProviderSelect(enabled, enabled && item.ref === model)
    })
    if (approved) approval.set(liveModelHeader, model as string)
  }
  return settings.fetch(target, { method: "PUT", headers: approval, body: JSON.stringify(update) })
}

/** Live model checks carry the provider revision through the Settings write. */
export async function liveAgentModels(env: Env, agent: AgentRef, revision: number) {
  const result = await send(env, agent, { operation: "models" })
  const ok = result.ok
  const matches = ok && result.headers.get(providerRevisionHeader) === String(revision)
  if (backend.agentProviderModel({ stage: "list", ok, matches }) === "empty") return []
  const { models } = await result.json<{ models: AgentModel[] }>()
  return models.filter(item => backend.agentProviderSelect(Boolean(item.enabled))).map(item => item.ref)
}
