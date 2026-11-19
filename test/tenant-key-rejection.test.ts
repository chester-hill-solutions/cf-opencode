import { describe, expect, it } from "vitest"
import { env } from "cloudflare:test"
import worker from "../src/index"
import { mcpRoute } from "../src/mcp"
import type { Env } from "../src/env"

const token = "test-collector-capability-distinct-0123456789"
const collectorID = "22222222-2222-4222-8222-222222222222"
const imageID = `sha256:${"1".repeat(64)}`
const ctx = { waitUntil(promise: Promise<unknown>) { void promise }, passThroughOnException() {} } as unknown as ExecutionContext
const invalidTenantKey = { error: "invalid tenant conversation key", code: "INVALID_TENANT_KEY" }

function runtime(input: {
  conversationFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  settingsFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
} = {}) {
  const calls = { conversationGets: 0, conversationFetches: 0, settingsFetches: 0 }
  const bindings = {
    ...env,
    API_TOKEN: "test-token",
    MCP_ENABLED: "1",
    MCP_TOKEN: "test-token",
    CHECK_COLLECTOR_TOKEN: token,
    CHECK_COLLECTOR_ID: collectorID,
    CHECK_RUNNER_IMAGE_ID: imageID,
    CHECK_RUNNER_PLATFORM: "linux/amd64",
    CHECK_RUNNER_TIMEOUT_MS: "1000",
    CONVERSATION: {
      getByName() {
        calls.conversationGets++
        return {
          fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
            calls.conversationFetches++
            return input.conversationFetch?.(request, init) ?? Response.json({ forwarded: true })
          },
        }
      },
    },
    SETTINGS: {
      getByName() {
        return {
          fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
            calls.settingsFetches++
            return input.settingsFetch?.(request, init) ?? Response.json({ ok: true })
          },
        }
      },
    },
  } as unknown as Env
  return { bindings, calls }
}

function request(path: string, method = "GET", body?: unknown, authorization = "Bearer test-token") {
  return new Request(`https://harness.test${path}`, {
    method,
    headers: {
      authorization,
      accept: "application/json, text/event-stream",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function workerRequest(path: string, method = "GET", body?: unknown) {
  const setup = runtime()
  const response = await worker.fetch(request(path, method, body), setup.bindings, ctx)
  return { response, body: await response.json(), calls: setup.calls }
}

describe("tenant conversation key rejection", () => {
  it("rejects POST /questions without touching conversation work", async () => {
    const result = await workerRequest("/api/conversations/tenant:a/questions", "POST", {})
    expect(result.response.status).toBe(400)
    expect(result.body).toEqual(invalidTenantKey)
    expect(result.calls.conversationGets).toBe(0)
    expect(result.calls.conversationFetches).toBe(0)
    expect(result.calls.settingsFetches).toBe(0)
  })

  it("rejects GET /questions before forwarding", async () => {
    const result = await workerRequest("/api/conversations/tenant:a/questions")
    expect(result.response.status).toBe(400)
    expect(result.body).toEqual(invalidTenantKey)
    expect(result.calls.conversationGets).toBe(0)
    expect(result.calls.conversationFetches).toBe(0)
  })

  it("rejects the generic conversation route before recording or forwarding", async () => {
    const result = await workerRequest("/api/conversations/tenant:a")
    expect(result.response.status).toBe(400)
    expect(result.body).toEqual(invalidTenantKey)
    expect(result.calls.conversationGets).toBe(0)
    expect(result.calls.conversationFetches).toBe(0)
    expect(result.calls.settingsFetches).toBe(0)
  })

  it("rejects cancellation before forwarding", async () => {
    const result = await workerRequest("/api/conversations/tenant:a/turns/t1/cancel", "POST", {})
    expect(result.response.status).toBe(400)
    expect(result.body).toEqual(invalidTenantKey)
    expect(result.calls.conversationGets).toBe(0)
    expect(result.calls.conversationFetches).toBe(0)
  })

  it("rejects MCP tool calls before dispatch", async () => {
    const setup = runtime()
    const response = await mcpRoute(request("/mcp", "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "questions", arguments: { conversation: "tenant:a" } },
    }), setup.bindings, ctx) as Response
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("INVALID_TENANT_KEY")
    expect(setup.calls.conversationGets).toBe(0)
    expect(setup.calls.conversationFetches).toBe(0)
  }, 20_000)

  it("rejects malformed keys on the collector route before actor dispatch", async () => {
    const setup = runtime()
    const response = await worker.fetch(
      request("/api/check-collector/conversations/tenant%3Aa/claim", "POST", {
        collectorID, claimRequestID: crypto.randomUUID(), imageID,
      }, `Bearer ${token}`),
      setup.bindings,
      ctx,
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(invalidTenantKey)
    expect(setup.calls.conversationGets).toBe(0)
    expect(setup.calls.conversationFetches).toBe(0)
    expect(setup.calls.settingsFetches).toBe(0)
  })

  it("skips malformed keys discovered by the collector without failing discovery", async () => {
    const setup = runtime({
      settingsFetch: async () => Response.json({
        conversations: [{ key: "tenant:a" }],
        nextCursor: null,
      }),
    })
    const response = await worker.fetch(
      request("/api/check-collector/pending", "GET", undefined, `Bearer ${token}`),
      setup.bindings,
      ctx,
    )
    expect(response.status).toBe(200)
    // The corrupt registry row is not executed, and it does not take discovery down.
    expect(setup.calls.conversationGets).toBe(0)
    expect(setup.calls.conversationFetches).toBe(0)
  })

  it("still forwards a legacy free-form key", async () => {
    const setup = runtime()
    const response = await worker.fetch(request("/api/conversations/demo"), setup.bindings, ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ forwarded: true })
    expect(setup.calls.conversationGets).toBe(1)
    expect(setup.calls.conversationFetches).toBe(1)
  })
})
