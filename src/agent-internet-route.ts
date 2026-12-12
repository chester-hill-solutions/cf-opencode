import { parseInternetPolicy } from "./internet-policy"
import { readBoundedJsonResponse } from "./http-json"
import { agentBelongsToTenant, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName, settingsAgent, type SettingsEnv } from "./vault"
import type { HarnessSettings } from "./settings"

function view({ version, internetBounds, internet }: HarnessSettings) {
  return Response.json({ version, internetBounds, internet }, { headers: { "cache-control": "no-store" } })
}

/** Private operator route, serialized with every other settings mutation. */
export async function updateInternetBounds(request: Request, ctx: DurableObjectState, current: HarnessSettings) {
  if (!settingsAgent(ctx.id.name)) return new Response(null, { status: 403 })
  if (request.method === "GET") return view(current)
  if (request.method !== "PUT") return new Response(null, { status: 405 })
  const body = await request.json<Record<string, unknown>>()
  if (!body || Object.keys(body).length !== 2 || !Number.isSafeInteger(body.expectedVersion)) {
    return Response.json({ error: "Send internetBounds and expectedVersion." }, { status: 400 })
  }
  if (current.version !== body.expectedVersion) return Response.json({ error: "Settings changed." }, { status: 409 })
  const internetBounds = parseInternetPolicy(body.internetBounds)
  if ("error" in internetBounds) return Response.json(internetBounds, { status: 400 })
  if (JSON.stringify(current.internetBounds) === JSON.stringify(internetBounds)) return view(current)
  const next = { ...current, internetBounds, version: current.version + 1, updatedAt: Date.now() }
  await ctx.storage.put("settings", next)
  return view(next)
}

export async function operatorInternetRoute(request: Request, env: Partial<SettingsEnv>, db: TenancyDatabase, agent: AgentRef) {
  if (!["GET", "PUT"].includes(request.method)) return new Response(null, { status: 405 })
  if (!await agentBelongsToTenant(db, agent)) return new Response(null, { status: 404 })
  if (!env.SETTINGS) return new Response(null, { status: 503 })
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const path = "https://settings/agent-internet"
  if (request.method === "GET") return settings.fetch(path)
  const input = await readBoundedJsonResponse(new Response(request.body), 16_384, 5000).catch(() => null)
  if (!input) return Response.json({ error: "Expected a bounded JSON object." }, { status: 400 })
  return settings.fetch(path, { method: "PUT", body: JSON.stringify(input) })
}
