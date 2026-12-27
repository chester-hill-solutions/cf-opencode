import { agentInternetBackend as backend } from "./blood/api-agent-internet-route"
import { parseInternetPolicy } from "./internet-policy"
import { readBoundedJsonResponse } from "./http-json"
import { agentBelongsToTenant, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName, settingsAgent, type SettingsEnv } from "./vault"
import type { HarnessSettings } from "./settings"

function view({ version, internetBounds, internet }: HarnessSettings) {
  return Response.json({ version, internetBounds, internet }, { headers: { "cache-control": "no-store" } })
}

function reply({ status, body }: { status: number; body: unknown }) {
  return body === null ? new Response(null, { status }) : Response.json(body, { status })
}

/** Private operator route, serialized with every other settings mutation. */
export async function updateInternetBounds(request: Request, ctx: DurableObjectState, current: HarnessSettings) {
  const agent = Boolean(settingsAgent(ctx.id.name))
  const gate = backend.internetBoundsGate(agent, agent ? (request.method === "GET" ? "GET" : request.method) : undefined)
  if (gate.action === "reply") return reply(gate)
  if (gate.action === "view") return view(current)
  const body = await request.json<Record<string, unknown>>()
  const validation = backend.internetBoundsValidate(body)
  if (validation.action === "reply") return reply(validation)
  const comparison = backend.internetBoundsCompare(current.version, body.expectedVersion)
  if (comparison.action === "reply") return reply(comparison)
  const internetBounds = parseInternetPolicy(body.internetBounds)
  if ("error" in internetBounds) return reply(backend.internetBoundsInvalid(internetBounds.error))
  const same = JSON.stringify(current.internetBounds) === JSON.stringify(internetBounds)
  const finish = backend.internetBoundsFinish(same)
  if (finish.action === "view") return view(current)
  const next = { ...current, internetBounds, version: backend.internetBoundsIncrement(current.version).version, updatedAt: Date.now() }
  await ctx.storage.put("settings", next)
  return view(next)
}

export async function operatorInternetRoute(request: Request, env: Partial<SettingsEnv>, db: TenancyDatabase, agent: AgentRef) {
  const gate = backend.internetOperator(request.method)
  if (gate.action === "reply") return reply(gate)
  const member = await agentBelongsToTenant(db, agent)
  const access = backend.internetAccess(member, member && Boolean(env.SETTINGS))
  if (access.action === "reply") return reply(access)
  const binding = env.SETTINGS
  if (!binding) throw new TypeError("Missing settings binding")
  const settings = binding.getByName(agentSettingsName(agent))
  const path = "https://settings/agent-internet"
  const dispatch = backend.internetDispatch(request.method)
  if (dispatch.action === "get") return settings.fetch(path)
  const input = await readBoundedJsonResponse(new Response(request.body), dispatch.maxBytes, dispatch.timeoutMs).catch(() => null)
  const forward = backend.internetForward(Boolean(input))
  if (forward.action === "reply") return reply(forward)
  return settings.fetch(path, { method: "PUT", body: JSON.stringify(input) })
}
