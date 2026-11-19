import { env as cloudflareEnv } from "cloudflare:test"
import { agentsRoute } from "../../src/agents-api"
import type { Env } from "../../src/env"
import type { AgentsDatabase } from "../../src/tenancy"

export interface AgentRow {
  id: string
  tenant_id: string
  name: string
  description: string | null
  enabled: number
  is_default: number
  created_at: number
  updated_at: number
}

interface ChannelRow {
  slack_team_id: string
  channel_id: string
  agent_id: string
  created_at: number
}

interface DatabaseState {
  tenants: Map<string, { slack_team_id: string; name: string; created_at: number }>
  agents: Map<string, AgentRow>
  channels: Map<string, ChannelRow>
}

export interface SendOptions {
  body?: unknown
  authorization?: string | null
}

export function makeDatabase() {
  const tenants = new Map<string, { slack_team_id: string; name: string; created_at: number }>()
  const agents = new Map<string, AgentRow>()
  const channels = new Map<string, ChannelRow>()
  const state: DatabaseState = { tenants, agents, channels }
  const database: AgentsDatabase = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async first<T = unknown>(): Promise<T | null> {
              if (query.includes("FROM agents WHERE id")) {
                const row = typeof values[0] === "string" ? agents.get(values[0]) : undefined
                return (row ?? null) as T | null
              }
              if (query.includes("FROM channel_bindings WHERE slack_team_id")) {
                const row = channels.get(channelKey(values[0], values[1]))
                return (row ? { ...row } : null) as T | null
              }
              return null
            },
            async all<T = unknown>(): Promise<{ results?: T[] }> {
              if (query.includes("FROM channel_bindings") && query.includes("WHERE agent_id")) {
                const rows = [...channels.values()]
                  .filter(row => row.agent_id === values[0])
                  .sort((left, right) => left.slack_team_id.localeCompare(right.slack_team_id)
                    || left.channel_id.localeCompare(right.channel_id))
                return { results: rows as T[] }
              }
              const tenant = query.includes("WHERE tenant_id=?") ? values[0] : undefined
              const rows = [...agents.values()]
                .filter(row => tenant === undefined || row.tenant_id === tenant)
                .sort((left, right) => right.created_at - left.created_at || left.id.localeCompare(right.id))
              return { results: rows as T[] }
            },
            async run(): Promise<{ meta?: { changes?: number } }> {
              return runQuery(query, values, state)
            },
          }
        },
      }
    },
  }
  return { database, tenants, agents, channels }
}

function channelKey(team: unknown, channel: unknown): string {
  return JSON.stringify([team, channel])
}

function runQuery(query: string, values: unknown[], state: DatabaseState): { meta: { changes: number } } {
  return query.includes("channel_bindings")
    ? runChannelQuery(query, values, state.channels)
    : runAgentQuery(query, values, state)
}

function runAgentQuery(query: string, values: unknown[], state: DatabaseState): { meta: { changes: number } } {
  const { tenants, agents } = state
  if (query.startsWith("INSERT OR IGNORE INTO tenants")) return insertTenant(tenants, values)
  if (query.startsWith("UPDATE agents SET is_default=0 WHERE tenant_id=")) return demoteDefaults(agents, values)
  if (query.startsWith("INSERT INTO agents")) return insertAgent(agents, values)
  if (query.startsWith("UPDATE agents SET") && query.includes("WHERE id=")) return updateAgent(agents, query, values)
  if (query.startsWith("DELETE FROM agents")) return deleteAgent(agents, values)
  return { meta: { changes: 0 } }
}

function runChannelQuery(
  query: string,
  values: unknown[],
  channels: Map<string, ChannelRow>,
): { meta: { changes: number } } {
  if (query.startsWith("DELETE FROM channel_bindings") && query.includes("WHERE agent_id=")) {
    return deleteAgentChannels(channels, values)
  }
  if (query.startsWith("INSERT INTO channel_bindings")) return insertChannel(channels, values)
  if (query.startsWith("UPDATE channel_bindings")) return updateChannel(channels, values)
  if (query.startsWith("DELETE FROM channel_bindings")) return deleteChannel(channels, values)
  return { meta: { changes: 0 } }
}

function insertTenant(
  tenants: Map<string, { slack_team_id: string; name: string; created_at: number }>,
  values: unknown[],
): { meta: { changes: number } } {
  const id = String(values[0])
  if (!tenants.has(id)) tenants.set(id, {
    slack_team_id: `local:${String(values[1])}`,
    name: String(values[2]),
    created_at: Number(values[3]),
  })
  return { meta: { changes: 1 } }
}

function demoteDefaults(agents: Map<string, AgentRow>, values: unknown[]): { meta: { changes: number } } {
  let changes = 0
  for (const row of agents.values()) {
    if (row.tenant_id === values[0] && row.is_default === 1) {
      row.is_default = 0
      changes += 1
    }
  }
  return { meta: { changes } }
}

function insertAgent(agents: Map<string, AgentRow>, values: unknown[]): { meta: { changes: number } } {
  const id = String(values[0])
  if (agents.has(id)) return { meta: { changes: 0 } }
  agents.set(id, {
    id,
    tenant_id: String(values[1]),
    name: String(values[2]),
    description: typeof values[3] === "string" ? values[3] : null,
    enabled: 1,
    is_default: Number(values[4]),
    created_at: Number(values[5]),
    updated_at: Number(values[6]),
  })
  return { meta: { changes: 1 } }
}

function deleteAgent(agents: Map<string, AgentRow>, values: unknown[]): { meta: { changes: number } } {
  return { meta: { changes: agents.delete(String(values[0])) ? 1 : 0 } }
}

function updateAgent(
  agents: Map<string, AgentRow>,
  query: string,
  values: unknown[],
): { meta: { changes: number } } {
  const id = String(values.at(-1))
  const row = agents.get(id)
  if (!row) return { meta: { changes: 0 } }
  const fields = query.slice("UPDATE agents SET ".length).split(" WHERE")[0]?.split(", ") ?? []
  fields.forEach((field, index) => {
    const key = field.split("=")[0]
    if (key === "updated_at") row.updated_at = Number(values[index])
    if (key === "name") row.name = String(values[index])
    if (key === "description") row.description = String(values[index])
    if (key === "enabled") row.enabled = Number(values[index])
    if (key === "is_default") row.is_default = Number(values[index])
  })
  return { meta: { changes: 1 } }
}

function insertChannel(channels: Map<string, ChannelRow>, values: unknown[]): { meta: { changes: number } } {
  const key = channelKey(values[0], values[1])
  if (channels.has(key)) return { meta: { changes: 0 } }
  channels.set(key, {
    slack_team_id: String(values[0]),
    channel_id: String(values[1]),
    agent_id: String(values[2]),
    created_at: Number(values[3]),
  })
  return { meta: { changes: 1 } }
}

function updateChannel(channels: Map<string, ChannelRow>, values: unknown[]): { meta: { changes: number } } {
  const row = channels.get(channelKey(values[1], values[2]))
  if (!row || row.agent_id !== values[3]) return { meta: { changes: 0 } }
  row.agent_id = String(values[0])
  return { meta: { changes: 1 } }
}

function deleteChannel(channels: Map<string, ChannelRow>, values: unknown[]): { meta: { changes: number } } {
  const key = channelKey(values[0], values[1])
  const row = channels.get(key)
  if (!row || (values.length > 2 && row.agent_id !== values[2])) return { meta: { changes: 0 } }
  return { meta: { changes: channels.delete(key) ? 1 : 0 } }
}

function deleteAgentChannels(channels: Map<string, ChannelRow>, values: unknown[]): { meta: { changes: number } } {
  let changes = 0
  for (const [key, row] of channels) {
    if (row.agent_id === values[0]) {
      channels.delete(key)
      changes += 1
    }
  }
  return { meta: { changes } }
}

export function setup(options: { tenancy?: boolean; token?: string | null } = {}) {
  const state = makeDatabase()
  const env = Object.assign(Object.create(cloudflareEnv) as Env, {
    API_TOKEN: options.token === undefined ? "operator-token" : options.token ?? undefined,
    TENANCY: options.tenancy === false ? undefined : state.database,
    SETTINGS: {
      getByName: (name: string) => ({
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = input instanceof Request ? input : new Request(input, init)
          return Response.json({ ok: true, name, path: new URL(request.url).pathname })
        },
      }),
    } as unknown as Env["SETTINGS"],
    WORKSPACE_ID: "workspace",
  })
  return { ...state, env }
}

export async function send(
  state: ReturnType<typeof setup>,
  path: string,
  method: string,
  options: SendOptions = {},
): Promise<Response> {
  const request = new Request(`https://worker${path}`, {
    method,
    headers: {
      ...(options.authorization === null ? {} : {
        authorization: options.authorization ?? "Bearer operator-token",
      }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  const response = await agentsRoute(request, state.env, new URL(request.url).pathname.split("/"))
  if (!response) throw new Error("agents route did not match")
  return response
}

export async function create(state: ReturnType<typeof setup>, body: unknown): Promise<Response> {
  return send(state, "/api/agents", "POST", { body })
}

export async function code(response: Response): Promise<unknown> {
  return (await response.json() as { code?: string }).code
}
