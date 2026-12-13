import { describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server"
import { mcpRoute } from "../src/mcp"
import type { Env } from "../src/env"
import { readWorkTurnLink } from "../src/work-turn-link"

/**
 * R1-4e: the MCP connector is opt-in, bearer-authenticated, and exposes the
 * caller contract as tools. It must not exist at all when disabled.
 */

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

function runtime(overrides: Partial<Env> = {}): Env {
  return {
    MCP_ENABLED: "1",
    API_TOKEN: "test-token",
    CONVERSATION: env.CONVERSATION,
    SETTINGS: env.SETTINGS,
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

async function submitResult(delivery: string, receipt: object) {
  const binding = { getByName: () => ({ fetch: async () => Response.json(receipt) }) }
  const auth = runtime({ CONVERSATION: binding as unknown as Env["CONVERSATION"] })
  const request = rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
    name: "submit", arguments: { conversation: "mcp:control", text: "synthetic work", delivery },
  } }, "test-token")
  return result(await mcpRoute(request, auth, ctx) as Response)
}

describe("MCP connector", () => {
  it("does not exist unless enabled", async () => {
    expect(await mcpRoute(rpc({}), runtime({ MCP_ENABLED: undefined }), ctx)).toBeUndefined()
  })

  it("requires the MCP token", async () => {
    const denied = await mcpRoute(rpc({}), runtime({ MCP_TOKEN: "mcp-token" }), ctx) as Response
    expect(denied.status).toBe(401)
  })

  it("lists the caller-contract tools", async () => {
    const response = await (mcpRoute(
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, "test-token"),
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
    for (const delivery of ["steer", "interrupt"]) {
      const receipt = { ok: true, status: 200, delivery, outcome: "acknowledged", turnID: "original",
        ...(delivery === "steer" ? { consumed: null } : { stopRequested: true, observedStop: null, settled: false }) }
      const reply = await submitResult(delivery, receipt)
      expect(reply.isError).not.toBe(true)
      expect(reply.structuredContent).toEqual(receipt)
      expect(JSON.parse(reply.content[0]?.text ?? "null")).toEqual(receipt)
    }
  }, 15_000)

  it("requires a turn for queued work and a matching acknowledgement for a control without a turn", async () => {
    const ack = { ok: true, status: 200, delivery: "interrupt", outcome: "acknowledged" }
    expect((await submitResult("queue", { ok: true, queued: true })).isError).toBe(true)
    expect((await submitResult("queue", ack)).isError).toBe(true)
    expect((await submitResult("steer", ack)).isError).toBe(true)
    expect((await submitResult("interrupt", { ...ack, outcome: "ambiguous" })).isError).toBe(true)
  }, 15_000)

  it("returns a credential-free Work URL for the exact submission and its replay", async () => {
    const conversation = "mcp:linked-work.1"
    const stub = env.CONVERSATION.getByName(conversation)
    await runInDurableObject(stub, async (_instance, state) => state.storage.put("state", {
      phase: "running", sessionID: "ses_mcp_link",
      budgetReservation: { reservationID: "mcp-link-hold", date: "2026-11-25", dispatched: true },
    }))
    const auth = runtime({ MCP_TOKEN: "fixture-mcp-bearer" })
    const body = { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "submit", arguments: {
        conversation, text: "synthetic work", idempotencyKey: "link-replay",
        workOrder: { context: " fixture source ", acceptanceCriteria: "tests pass" },
      },
    } }
    const first = await result((await mcpRoute(rpc(body, auth.MCP_TOKEN, {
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
      workURL: `https://harness.test/workspace/?conversation=mcp%3Alinked-work.1&turn=${id}`,
    })
    expect(JSON.parse(first.content[0]?.text ?? "null")).toEqual(first.structuredContent)

    const modern = "2026-07-28"
    const replayBody = { ...body, id: 3, params: { ...body.params, _meta: {
      [PROTOCOL_VERSION_META_KEY]: modern, [CLIENT_CAPABILITIES_META_KEY]: {},
    } } }
    const replay = await result((await mcpRoute(rpc(replayBody, auth.MCP_TOKEN, {
      url: "https://alternate.test/mcp",
      headers: { "mcp-protocol-version": modern, "mcp-method": "tools/call", "mcp-name": "submit" },
    }), auth, ctx)) as Response)
    expect(replay.structuredContent).toMatchObject({
      replayed: true, turn: { id, state: "queued" },
      workURL: `https://alternate.test/workspace/?conversation=mcp%3Alinked-work.1&turn=${id}`,
    })
    const state = await runInDurableObject(stub, async (_instance, context) =>
      context.storage.get<{ queue: { turnID: string }[] }>("state"))
    expect(state?.queue.map(entry => entry.turnID)).toEqual([id])

    const link = new URL(String(first.structuredContent.workURL))
    const selected = readWorkTurnLink(link.search)
    expect(selected).toEqual({ conversation, turnID: id })
    const status = new URL(`/api/conversations/${encodeURIComponent(conversation)}/turns/${id}`, link.origin)
    const denied = await SELF.fetch(status.href, { headers: { authorization: `Bearer ${auth.MCP_TOKEN}` } })
    expect(denied.status).toBe(401)
    const allowed = await SELF.fetch(status.href, { headers: { authorization: "Bearer test-token" } })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ turn: { id, state: "queued" } })
  }, 15_000)
})
