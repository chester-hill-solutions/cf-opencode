import { callOut, wasm } from "./blood/runtime.js"
import { sha256Hex } from "./control-auth"
import { allowsInternetHost, internetPolicy, type InternetPolicy } from "./internet-policy"
import type { HarnessSettings } from "./settings"
import { validAgentRef, type AgentRef } from "./tenancy"
import { agentSettingsName, type SettingsEnv, type SettingsHandle } from "./vault"

type Refusal = { message: string; status: number }
interface EgressPolicy {
  version: number
  minimumPolicies: number
  domain: string
  settings: string
  unavailable: string
  invalid: string
  ports: Record<string, string>
  upgrade: string
  methods: string[]
  prefixes: string[]
  headers: string[]
  redirect: "manual"
  blocked: Refusal
  failure: Refusal
  responseHeaders: Record<string, string>
}

const policy: EgressPolicy = JSON.parse(callOut(wasm.workspace_egress_plan))
const routingHeaders = new Set(policy.headers)
const ports = new Map(Object.entries(policy.ports))
function refuse({ message, status }: Refusal) {
  return new Response(message, { status, headers: policy.responseHeaders })
}

export interface WorkspaceEgressScope {
  agent: AgentRef
  policyHash: string
}

export function policyHash(policies: InternetPolicy[]) {
  return sha256Hex(JSON.stringify([policy.domain, policies]))
}

export async function workspaceSettings(settings: SettingsHandle): Promise<HarnessSettings> {
  const response = await settings.fetch(policy.settings)
  if (!response.ok) throw new Error(policy.unavailable)
  const value = await response.json<HarnessSettings>()
  if (!Number.isSafeInteger(value?.version) || value.version < policy.version) throw new Error(policy.invalid)
  return value
}

function destination(request: Request) {
  const url = new URL(request.url)
  const port = ports.get(url.protocol)
  if (!port) return
  if (url.username || url.password || url.port || request.headers.has(policy.upgrade)) return
  if (policy.methods.includes(String(request.method).replace(/[A-Z]/g, letter => letter.toLowerCase()))) return
  if (consistentHost(request.headers.get("host")?.toLowerCase(), url, port)) return url
  return undefined
}

function consistentHost(host: string | undefined, url: URL, port: string) {
  return host === undefined || host === url.hostname || host === url.hostname + ":" + port
}

/** Rebuild from the URL alone, without forwarding runtime routing metadata,
 * redirect behavior, a proxy override or any Worker credentials. */
function upstreamRequest(request: Request, url: URL) {
  const headers = new Headers()
  request.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (!routingHeaders.has(lower) && !policy.prefixes.some(prefix => lower.startsWith(prefix))) headers.append(name, value)
  })
  return new Request(url.href, { method: request.method, headers, body: request.body, redirect: policy.redirect, signal: request.signal })
}

export async function interceptWorkspaceRequest(request: Request, scope: WorkspaceEgressScope, env: SettingsEnv,
  upstream: (request: Request) => Promise<Response>) {
  try {
    const url = destination(request)
    if (!url || !validAgentRef(scope?.agent)) return refuse(policy.blocked)
    const settings = await workspaceSettings(env.SETTINGS.getByName(agentSettingsName(scope.agent)))
    const policies = internetPolicy(settings)
    if (policies.length < policy.minimumPolicies || scope.policyHash !== await policyHash(policies)) return refuse(policy.blocked)
    if (!allowsInternetHost(policies, url.hostname)) return refuse(policy.blocked)
    return await upstream(upstreamRequest(request, url))
  } catch {
    return refuse(policy.failure)
  }
}
