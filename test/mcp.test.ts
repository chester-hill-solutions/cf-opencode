import { describe, expect, it, beforeAll } from "vitest"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server"
import { mcpRoute } from "../src/mcp"
import type { Env } from "../src/env"
import { readWorkTurnLink } from "../src/work-turn-link"
import { createApiKey, revokeApiKey, type ApiKeyCapability, type ApiKeysDatabase } from "../src/api-keys"
import { applyMigration } from "./helpers/tenancy-schema"
// @ts-expect-error SQL text asset applied by the test harness
import apiKeysMigration from "../migrations/0004_api_keys.sql?raw"

/**
 * R1-4e + R1-6b: the MCP connector is opt-in, authenticated with per-tenant
 * hashed API keys, enforces the same scope/capabilities as the HTTP API and
 * never shares caller identity across concurrent requests.
 */

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
const TENANT = "tenant-mcp"
const AGENT = "agent-mcp"
const db = () => env.TENANCY as unknown as ApiKeysDatabase
const d1 = () => env.TENANCY as unknown as D1Database

beforeAll(async () => {
  await applyMigration(d1() as unknown as Parameters<typeof applyMigration>[0], apiKeysMigration)
  await d1().prepare("DELETE FROM channel_bindings").bind().run()
  await d1().prepare("DELETE FROM api_keys").bind().run()
  await d1().prepare("DELETE FROM agents").bind().run()
  await d1().prepare("DELETE FROM tenants").bind().run()
  const now = Date.now()
  await d1().prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(TENANT, "TMCP", "MCP Tenant", now).run()
  await d1().prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(AGENT, TENANT, "MCP Agent", now).run()
})

const tenantScope = { kind: "tenant" as const, tenantID: TENANT, agentID: null, slackTeamID: null, channelID: null }
const allCaps: ApiKeyCapability[] = [
  "conversations:read", "conversations:submit", "conversations:control", "settings:write", "usage:read", "keys:manage",
]

async function issueKeyRecord(capabilities: ApiKeyCapability[] = allCaps) {
  return createApiKey(db(), {
    actorID: "operator:test", scope: tenantScope, capabilities: allCaps,
  }, { name: "mcp key", scope: tenantScope, capabilities })
}
async function issueKey(capabilities: ApiKeyCapability[] = allCaps) {
  return (await issueKeyRecord(capabilities)).token
}

function conversation(name: string) {
  return `tenant:${TENANT}:agent:${AGENT}:${name}`
}

function runtime(overrides: Partial<Env> = {}): Env {
  return {
    MCP_ENABLED: "1",
    OPERATOR_TOKEN: "test-token",
    CONVERSATION: env.CONVERSATION,
    SETTINGS: env.SETTINGS,
    TENANCY: env.TENANCY,
    ...overrides,
  } as unknown as Env
}

function rpc(body: unknown, token?: string, options: { url?: string; headers?: Record<string, string> } = {}) {
  return new Request(options.url ?? "https://harness.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
    body: JSON.stringify(body),
  })
}

async function rpcResult(response: Response) {
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  return JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw).result
}

function result(response: Response): Promise<{ isError?: boolean; structuredContent: Record<string, unknown>; content: { text?: string }[] }> {
  return rpcResult(response)
}

describe("MCP connector", () => {
  it("does not exist unless enabled", async () => {
    expect(await mcpRoute(rpc({}), runtime({ MCP_ENABLED: undefined }), ctx)).toBeUndefined()
  })

  it("rejects missing, invalid and operator credentials and fails closed without D1", async () => {
    const missing = await mcpRoute(rpc({}), runtime(), ctx) as Response
    expect(missing.status).toBe(401)
    const invalid = await mcpRoute(rpc({}, "not-a-key"), runtime(), ctx) as Response
    expect(invalid.status).toBe(401)
    const operator = await mcpRoute(rpc({}, "test-token"), runtime(), ctx) as Response
    expect(operator.status).toBe(403)
    expect(await operator.json()).toMatchObject({ code: "operator_token_not_allowed" })
    const old = await mcpRoute(rpc({}, "mcp-token"), runtime({ OPERATOR_TOKEN: "mcp-token" } as Partial<Env>), ctx) as Response
    expect(old.status).toBe(403)
    const noD1 = await mcpRoute(rpc({}, await issueKey()), runtime({ TENANCY: undefined }), ctx) as Response
    expect(noD1.status).toBe(503)
  })

  it("lists the caller-contract tools", async () => {
    const token = await issueKey()
    const response = await (mcpRoute(
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, token),
      runtime(),
      ctx,
    ) as Promise<Response>)
    const { tools } = await rpcResult(response) as { tools: { name: string; outputSchema: unknown }[] }
    for (const name of ["submit", "status", "wait", "read", "cancel", "questions", "answer", "preview_github_review"]) {
      expect(tools.some(tool => tool.name === name)).toBe(true)
    }
    expect(tools.find(tool => tool.name === "submit")?.outputSchema).toMatchObject({
      type: "object",
      anyOf: [
        { required: ["turn"], properties: { workURL: { type: "string" } } },
        { required: ["ok", "status", "delivery", "outcome"], properties: {
          delivery: { enum: ["steer", "interrupt"] }, outcome: { const: "acknowledged" },
        } },
      ],
    })
  }, 15_000)

  it("returns acknowledged controls without inventing a turn or a Work link", async () => {
    const token = await issueKey()
    for (const delivery of ["steer", "interrupt"]) {
      const receipt = { ok: true, status: 200, delivery, outcome: "acknowledged", turnID: "original",
        ...(delivery === "steer" ? { consumed: null } : { stopRequested: true, observedStop: null, settled: false }) }
      const binding = { getByName: () => ({ fetch: async () => Response.json(receipt) }) }
      const auth = runtime({ CONVERSATION: binding as unknown as Env["CONVERSATION"] })
      const request = rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
        name: "submit", arguments: { conversation: conversation("control"), text: "synthetic work", delivery },
      } }, token)
      const reply = await result(await mcpRoute(request, auth, ctx) as Response)
      expect(reply.isError).not.toBe(true)
      expect(reply.structuredContent).toEqual(receipt)
      expect(JSON.parse(reply.content[0]?.text ?? "null")).toEqual(receipt)
    }
  }, 15_000)

  it("requires a turn for queued work and a matching acknowledgement for a control without a turn", async () => {
    const token = await issueKey()
    const binding = { getByName: () => ({ fetch: async () => Response.json({ ok: true, queued: true }) }) }
    const auth = runtime({ CONVERSATION: binding as unknown as Env["CONVERSATION"] })
    const submitResult = async (delivery: string, receipt: object) => {
      const box = { getByName: () => ({ fetch: async () => Response.json(receipt) }) }
      const request = rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
        name: "submit", arguments: { conversation: conversation("control"), text: "synthetic work", delivery },
      } }, token)
      return result(await mcpRoute(request, runtime({ CONVERSATION: box as unknown as Env["CONVERSATION"] }), ctx) as Response)
    }
    const ack = { ok: true, status: 200, delivery: "interrupt", outcome: "acknowledged" }
    expect((await submitResult("queue", { ok: true, queued: true })).isError).toBe(true)
    expect((await submitResult("queue", ack)).isError).toBe(true)
    expect((await submitResult("steer", ack)).isError).toBe(true)
    expect((await submitResult("interrupt", { ...ack, outcome: "ambiguous" })).isError).toBe(true)
    // Unused auth binding reference keeps the helper shape explicit.
    expect(auth.CONVERSATION).toBeDefined()
  }, 15_000)

  it("enforces conversation scope and capabilities per tool", async () => {
    const readOnly = await issueKey(["conversations:read"])
    const submitted = await mcpRoute(rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {
      name: "submit", arguments: { conversation: conversation("scoped"), text: "should not submit" },
    } }, readOnly), runtime(), ctx) as Response
    const submitResult = await result(submitted)
    expect(submitResult.isError).toBe(true)
    expect(JSON.stringify(submitResult)).toContain("insufficient_capability")

    const all = await issueKey()
    const legacy = await mcpRoute(rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: {
      name: "status", arguments: { conversation: "legacy-key", turn: "turn_1" },
    } }, all), runtime(), ctx) as Response
    const legacyResult = await result(legacy)
    expect(legacyResult.isError).toBe(true)
    expect(JSON.stringify(legacyResult)).toContain("conversation_key_not_tenant_scoped")

    const foreign = await mcpRoute(rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {
      name: "status", arguments: { conversation: "tenant:other:agent:other:CA:1", turn: "turn_1" },
    } }, all), runtime(), ctx) as Response
    const foreignResult = await result(foreign)
    expect(foreignResult.isError).toBe(true)
    expect(JSON.stringify(foreignResult)).toContain("conversation_scope_denied")
  }, 15_000)

  it("keeps concurrent requests on their own principals and revocations apply on the next call", async () => {
    const tenantB = "tenant-mcp-b"
    await d1().prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(tenantB, "TMCPB", "MCP Tenant B", Date.now()).run()
    await d1().prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind("agent-mcp-b", tenantB, "MCP Agent B", Date.now()).run()
    const scopeB = { kind: "tenant" as const, tenantID: tenantB, agentID: null, slackTeamID: null, channelID: null }
    const createdB = await createApiKey(db(), { actorID: "operator:test", scope: scopeB, capabilities: allCaps },
      { name: "b key", scope: scopeB, capabilities: ["conversations:read", "keys:manage"] })
    const keyA = await issueKeyRecord(["conversations:read"])
    const tokenA = keyA.token
    const received: string[] = []
    const binding = { getByName: (key: string) => ({ fetch: async () => { received.push(key); return Response.json({ turn: { id: "turn_1", state: "running" } }) } }) }
    const auth = runtime({ CONVERSATION: binding as unknown as Env["CONVERSATION"] })
    const call = (token: string, conv: string) => mcpRoute(rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: {
      name: "status", arguments: { conversation: conv, turn: "turn_1" },
    } }, token), auth, ctx) as Promise<Response>
    const [a, b] = await Promise.all([
      call(tokenA, `tenant:${TENANT}:agent:${AGENT}:CA:1`),
      call(createdB.token, `tenant:${tenantB}:agent:agent-mcp-b:CB:1`),
    ])
    expect((await result(a)).isError).not.toBe(true)
    expect((await result(b)).isError).not.toBe(true)
    expect(received.sort()).toEqual([
      `tenant:${TENANT}:agent:${AGENT}:CA:1`,
      `tenant:${tenantB}:agent:agent-mcp-b:CB:1`,
    ].sort())
    await revokeApiKey(db(), { actorID: "operator:test", scope: tenantScope, capabilities: allCaps }, { tenantID: TENANT, id: keyA.apiKey.id })
    const afterRevoke = await call(tokenA, `tenant:${TENANT}:agent:${AGENT}:CA:1`)
    expect(afterRevoke.status).toBe(401)
    expect(await afterRevoke.json()).toMatchObject({ code: "revoked" })
  }, 15_000)

  it("returns a credential-free Work URL for the exact submission and its replay", async () => {
    const token = await issueKey()
    const conv = conversation("mcp:linked-work.1")
    await seedBusyConversation(conv)
    const auth = runtime()
    const body = { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "submit", arguments: {
        conversation: conv, text: "synthetic work", idempotencyKey: "link-replay",
        workOrder: { context: " fixture source ", acceptanceCriteria: "tests pass" },
      },
    } }
    const first = await result((await mcpRoute(rpc(body, token, {
      url: "https://harness.test/mcp?fixture=ignored",
      headers: { "x-forwarded-host": "untrusted.invalid" },
    }), auth, ctx)) as Response)
    expect(first.isError).not.toBe(true)
    const { id } = first.structuredContent.turn as { id: string }
    expect(id).toMatch(/^turn_/)
    expect(first.structuredContent).toMatchObject({
      replayed: false, turn: {
        state: "queued", workOrder: { goal: "synthetic work", context: "fixture source", acceptanceCriteria: "tests pass" },
      },
      workURL: `https://harness.test/workspace/?conversation=${encodeURIComponent(conv)}&turn=${id}`,
    })
    expect(JSON.parse(first.content[0]?.text ?? "null")).toEqual(first.structuredContent)

    const changedBody = structuredClone(body)
    changedBody.params.arguments.workOrder.acceptanceCriteria = "changed after initial dispatch"
    changedBody.id = 4
    const changed = await result((await mcpRoute(rpc(changedBody, token, {
      url: "https://harness.test/mcp",
    }), auth, ctx)) as Response)
    expect(changed).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "409 idempotency_conflict" }],
    })

    const modern = "2026-07-28"
    const replayBody = { ...body, id: 3, params: { ...body.params, _meta: {
      [PROTOCOL_VERSION_META_KEY]: modern, [CLIENT_CAPABILITIES_META_KEY]: {},
    } } }
    const replay = await result((await mcpRoute(rpc(replayBody, token, {
      url: "https://alternate.test/mcp",
      headers: { "mcp-protocol-version": modern, "mcp-method": "tools/call", "mcp-name": "submit" },
    }), auth, ctx)) as Response)
    expect(replay.structuredContent).toMatchObject({
      replayed: true, turn: { id, state: "queued" },
      workURL: `https://alternate.test/workspace/?conversation=${encodeURIComponent(conv)}&turn=${id}`,
    })
    expect((await retainedIDs(conv)).queue).toEqual([id])

    const link = new URL(String(first.structuredContent.workURL))
    const selected = readWorkTurnLink(link.search)
    expect(selected).toEqual({ conversation: conv, turnID: id })
    const status = new URL(`/api/conversations/${encodeURIComponent(conv)}/turns/${id}`, link.origin)
    const allowed = await SELF.fetch(status.href, { headers: { authorization: `Bearer ${token}` } })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ turn: { id, state: "queued" } })
    const operatorDenied = await SELF.fetch(status.href, { headers: { authorization: "Bearer test-token" } })
    expect(operatorDenied.status).toBe(403)
    expect(await operatorDenied.json()).toMatchObject({ code: "operator_token_not_allowed" })
  }, 15_000)

  it("recovers a lost MCP acknowledgement over read-only HTTP after eviction and reauthorizes the same turn", async () => {
    const conv = conversation("mcp:lost-ack")
    await seedBusyConversation(conv)
    const original = await issueKeyRecord(["conversations:submit", "conversations:read"])
    const input = { text: "synthetic work", idempotencyKey: "lost-ack", workOrder: { acceptanceCriteria: "tests pass" } }
    const tool = (token: string, name: string, args: object) => mcpRoute(rpc({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { conversation: conv, ...args } },
    }, token), runtime(), ctx) as Promise<Response>
    const replay = (token: string) => SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(conv)}/messages/replay`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    })

    // Lose the acknowledgement. Only the test oracle sees the durable ID before lookup.
    await (await tool(original.token, "submit", input)).arrayBuffer()
    const before = await retainedIDs(conv)
    expect(before.queue).toEqual([expect.stringMatching(/^turn_/)])
    expect(before.turns).toEqual(before.queue)
    await evictDurableObject(env.CONVERSATION.getByName(conv))

    const reader = await issueKey(["conversations:read"])
    const recovered = await replay(reader)
    expect(recovered.status).toBe(200)
    const receipt = await recovered.json<{ turn: { id: string } }>()
    expect(receipt).toMatchObject({ replayed: true, turn: { id: before.queue?.[0], state: "queued" } })
    const turn = receipt.turn.id
    const status = await result(await tool(reader, "status", { turn }))
    expect(status.structuredContent).toMatchObject({ turn: { id: turn, state: "queued" } })
    const retry = await result(await tool(original.token, "submit", input))
    expect(retry.structuredContent).toMatchObject({ replayed: true, turn: { id: turn } })

    await revokeApiKey(db(), { actorID: "operator:test", scope: tenantScope, capabilities: allCaps },
      { tenantID: TENANT, id: original.apiKey.id })
    for (const denied of [await replay(original.token), await tool(original.token, "status", { turn }),
      await tool(original.token, "submit", input)]) {
      expect(denied.status).toBe(401)
      const refusal = await denied.json()
      expect(refusal).toMatchObject({ code: "revoked" })
      expect(JSON.stringify(refusal)).not.toContain(turn)
    }
    expect(await retainedIDs(conv)).toEqual(before)
  }, 15_000)
})

async function seedBusyConversation(conv: string) {
  await runInDurableObject(env.CONVERSATION.getByName(conv), (_instance, context) => context.storage.put("state", {
    phase: "running", sessionID: "ses_busy",
    budgetReservation: { reservationID: "busy-hold", date: "2026-12-17", dispatched: true },
  }))
}

function retainedIDs(conv: string) {
  return runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, context) => {
    const state = await context.storage.get<{ queue: { turnID: string }[]; turns: { id: string }[] }>("state")
    return { queue: state?.queue.map(item => item.turnID), turns: state?.turns.map(turn => turn.id) }
  })
}
