import { sha256Hex } from "./control-auth"
import { allowsInternetHost, internetPolicy, type InternetPolicy } from "./internet-policy"
import type { HarnessSettings } from "./settings"
import { validAgentRef, type AgentRef } from "./tenancy"
import { agentSettingsName, type SettingsEnv, type SettingsHandle } from "./vault"

export interface WorkspaceEgressScope {
  agent: AgentRef
  policyHash: string
}

export function policyHash(policies: InternetPolicy[]) {
  return sha256Hex(JSON.stringify(["workspace-internet-v1", policies]))
}

export async function workspaceSettings(settings: SettingsHandle): Promise<HarnessSettings> {
  const response = await settings.fetch("https://settings/get")
  if (!response.ok) throw new Error("Workspace settings unavailable")
  const value = await response.json<HarnessSettings>()
  if (!Number.isSafeInteger(value?.version) || value.version < 1) throw new Error("Invalid workspace settings")
  return value
}

const blocked = () => new Response("Workspace Internet access denied", { status: 403, headers: { "cache-control": "no-store" } })
const routingHeader = /^(?:cf-|x-forwarded-|x-real-ip$|x-original-|x-rewrite-|forwarded$|host$|proxy-|via$|connection$|keep-alive$|te$|trailer$|transfer-encoding$|content-length$)/i

function destination(request: Request) {
  const url = new URL(request.url)
  if (url.protocol !== "http:" && url.protocol !== "https:") return
  if (url.username || url.password || url.port || request.headers.has("upgrade")) return
  if (/^(CONNECT|TRACE|TRACK)$/i.test(request.method)) return
  if (consistentHost(request.headers.get("host")?.toLowerCase(), url)) return url
  return undefined
}

function consistentHost(host: string | undefined, url: URL) {
  const port = url.protocol === "https:" ? "443" : "80"
  return host === undefined || host === url.hostname || host === url.hostname + ":" + port
}

/** Rebuild from the URL alone, without forwarding runtime routing metadata,
 * redirect behavior, a proxy override or any Worker credentials. */
function upstreamRequest(request: Request, url: URL) {
  const headers = new Headers()
  request.headers.forEach((value, name) => {
    if (!routingHeader.test(name)) headers.append(name, value)
  })
  return new Request(url.href, { method: request.method, headers, body: request.body, redirect: "manual", signal: request.signal })
}

export async function interceptWorkspaceRequest(request: Request, scope: WorkspaceEgressScope, env: SettingsEnv,
  upstream: (request: Request) => Promise<Response>) {
  try {
    const url = destination(request)
    if (!url || !validAgentRef(scope?.agent)) return blocked()
    const settings = await workspaceSettings(env.SETTINGS.getByName(agentSettingsName(scope.agent)))
    const policies = internetPolicy(settings)
    if (!policies.length || scope.policyHash !== await policyHash(policies)) return blocked()
    if (!allowsInternetHost(policies, url.hostname)) return blocked()
    return await upstream(upstreamRequest(request, url))
  } catch {
    return new Response("Workspace Internet unavailable", { status: 502, headers: { "cache-control": "no-store" } })
  }
}
