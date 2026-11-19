import type { Env } from "./env"
import { parseObjectJson } from "./http-json"
import { parseAgentID } from "./agent-records"
import type { AgentsDatabase } from "./tenancy"
import { jsonError, methodNotAllowed } from "./api-json"
import { safeDecode } from "./worker-routes"

interface ChannelRow {
  slack_team_id: string
  channel_id: string
  agent_id: string
  created_at: number
}

interface ChannelBinding {
  team: string
  channel: string
  createdAt: number
}

const CHANNEL_ID_PATTERN = /^[A-Z][A-Z0-9]{5,31}$/

function invalidBody(error: string, code: string): Response {
  return jsonError(error, code, 400)
}

function binding(row: ChannelRow): ChannelBinding {
  return { team: row.slack_team_id, channel: row.channel_id, createdAt: row.created_at }
}

function parseChannelID(value: unknown, code: "INVALID_TEAM" | "INVALID_CHANNEL"): string | Response {
  return typeof value === "string" && CHANNEL_ID_PATTERN.test(value)
    ? value
    : invalidBody(code === "INVALID_TEAM" ? "invalid team" : "invalid channel", code)
}

async function parseBindingBody(request: Request): Promise<{ team: string; channel: string } | Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return invalidBody(parsed.error, "INVALID_BODY")
  if (!Object.keys(parsed.value).every(key => key === "team" || key === "channel")) {
    return invalidBody("unknown field", "UNKNOWN_FIELD")
  }
  const team = parseChannelID(parsed.value.team, "INVALID_TEAM")
  if (team instanceof Response) return team
  const channel = parseChannelID(parsed.value.channel, "INVALID_CHANNEL")
  return channel instanceof Response ? channel : { team, channel }
}

async function getBinding(
  tenancy: AgentsDatabase,
  team: string,
  channel: string,
): Promise<ChannelRow | null> {
  return tenancy.prepare(
    "SELECT slack_team_id, channel_id, agent_id, created_at FROM channel_bindings WHERE slack_team_id=?1 AND channel_id=?2",
  ).bind(team, channel).first<ChannelRow>()
}

function channelConflict(owner: string): Response {
  return Response.json({ error: "channel is already bound", code: "CHANNEL_BOUND", owner }, { status: 409 })
}

async function listChannels(agentID: string, tenancy: AgentsDatabase): Promise<Response> {
  const result = await tenancy.prepare(
    `SELECT slack_team_id, channel_id, created_at FROM channel_bindings
      WHERE agent_id=?1 ORDER BY slack_team_id ASC, channel_id ASC`,
  ).bind(agentID).all<ChannelRow>()
  return Response.json({ channels: (result.results ?? []).map(binding) })
}

async function bindChannel(
  request: Request,
  agentID: string,
  tenancy: AgentsDatabase,
): Promise<Response> {
  const agent = await tenancy.prepare("SELECT id FROM agents WHERE id=?1").bind(agentID).first<{ id: string }>()
  if (!agent) return jsonError("unknown agent", "UNKNOWN_AGENT", 404)
  const parsed = await parseBindingBody(request)
  if (parsed instanceof Response) return parsed
  const existing = await getBinding(tenancy, parsed.team, parsed.channel)
  if (existing?.agent_id === agentID) return Response.json({ binding: binding(existing), created: false })
  if (existing) return moveOrConflict({ request, existing, agentID, ids: parsed, tenancy })
  return insertOrResolve(tenancy, parsed, agentID)
}

async function moveOrConflict(input: {
  request: Request
  existing: ChannelRow
  agentID: string
  ids: { team: string; channel: string }
  tenancy: AgentsDatabase
}): Promise<Response> {
  const { request, existing, agentID, ids, tenancy } = input
  if (new URL(request.url).searchParams.get("move") !== "1") return channelConflict(existing.agent_id)
  const updated = await tenancy.prepare(
    `UPDATE channel_bindings SET agent_id=?1
      WHERE slack_team_id=?2 AND channel_id=?3 AND agent_id=?4`,
  ).bind(agentID, ids.team, ids.channel, existing.agent_id).run()
  if (updated.meta?.changes === 1) {
    return Response.json({ binding: binding(existing), created: false, movedFrom: existing.agent_id })
  }
  return bindingAfterWrite(tenancy, ids, agentID)
}

async function insertOrResolve(
  tenancy: AgentsDatabase,
  ids: { team: string; channel: string },
  agentID: string,
): Promise<Response> {
  const result = await tenancy.prepare(
    `INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at)
     VALUES (?1, ?2, ?3, ?4) ON CONFLICT(slack_team_id, channel_id) DO NOTHING`,
  ).bind(ids.team, ids.channel, agentID, Date.now()).run()
  if (result.meta?.changes === 1) {
    const row = await getBinding(tenancy, ids.team, ids.channel)
    return Response.json({ binding: row ? binding(row) : null, created: true }, { status: 201 })
  }
  return bindingAfterWrite(tenancy, ids, agentID)
}

/**
 * A write reported no change. Re-read once: a concurrent write may own the row,
 * or the store may be inconsistent. Never loop — a persistent no-op is a 409.
 */
async function bindingAfterWrite(
  tenancy: AgentsDatabase,
  ids: { team: string; channel: string },
  agentID: string,
): Promise<Response> {
  const row = await getBinding(tenancy, ids.team, ids.channel)
  if (!row) return jsonError("binding could not be resolved", "BINDING_CONFLICT", 409)
  if (row.agent_id !== agentID) return channelConflict(row.agent_id)
  return Response.json({ binding: binding(row), created: false })
}

async function deleteChannel(
  agentID: string,
  team: string,
  channel: string,
  tenancy: AgentsDatabase,
): Promise<Response> {
  const row = await getBinding(tenancy, team, channel)
  if (!row) return jsonError("unknown binding", "UNKNOWN_BINDING", 404)
  if (row.agent_id !== agentID) return channelConflict(row.agent_id)
  const result = await tenancy.prepare(
    "DELETE FROM channel_bindings WHERE slack_team_id=?1 AND channel_id=?2 AND agent_id=?3",
  ).bind(team, channel, agentID).run()
  if (result.meta?.changes === 1) return Response.json({ ok: true })
  const current = await getBinding(tenancy, team, channel)
  return current ? channelConflict(current.agent_id) : jsonError("unknown binding", "UNKNOWN_BINDING", 404)
}

export async function agentChannelsRoute(
  request: Request,
  env: Pick<Env, "TENANCY">,
  parts: string[],
): Promise<Response> {
  const tenancy = env.TENANCY
  if (!tenancy) return jsonError("tenancy is unavailable", "TENANCY_UNAVAILABLE", 503)
  const parsedAgent = parseAgentID(safeDecode(parts[3] ?? ""))
  if (!parsedAgent.ok) return invalidBody(parsedAgent.error, parsedAgent.code)
  if (parts.length === 5) return collectionChannels(request, parsedAgent.value, tenancy)
  if (parts.length === 7 && request.method === "DELETE") {
    return deleteFromPath(parts, parsedAgent.value, tenancy)
  }
  if (parts.length === 7) return methodNotAllowed("DELETE")
  return jsonError("not found", "NOT_FOUND", 404)
}

async function collectionChannels(
  request: Request,
  agentID: string,
  tenancy: AgentsDatabase,
): Promise<Response> {
  if (request.method === "GET") return listChannels(agentID, tenancy)
  if (request.method === "PUT") return bindChannel(request, agentID, tenancy)
  return methodNotAllowed("GET, PUT")
}

function deleteFromPath(parts: string[], agentID: string, tenancy: AgentsDatabase): Promise<Response> | Response {
  const team = parseChannelID(safeDecode(parts[5] ?? ""), "INVALID_TEAM")
  if (team instanceof Response) return team
  const channel = parseChannelID(safeDecode(parts[6] ?? ""), "INVALID_CHANNEL")
  return channel instanceof Response ? channel : deleteChannel(agentID, team, channel, tenancy)
}
