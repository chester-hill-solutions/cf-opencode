import { describe, expect, it } from "vitest"
import { env } from "cloudflare:test"
import type { Env } from "../src/env"
import { agentsRoute } from "../src/agents-api"
import type { AgentsDatabase } from "../src/tenancy"

interface ForwardedCall {
  name: string
  path: string
  method: string
  body?: string
}

function setup(options: {
  token?: string | null
  rows?: Record<string, string>
  tenancyFailure?: boolean
} = {}) {
  const calls: ForwardedCall[] = []
  const hasTenancy = options.rows !== undefined || options.tenancyFailure === true
  const rows = options.rows ?? {}
  const tenancy: AgentsDatabase = {
    prepare() {
      return {
        bind(...values: unknown[]) {
          const agentID = values[0]
          return {
            first<T = unknown>(): Promise<T | null> {
              if (options.tenancyFailure) return Promise.reject(new Error("D1 unavailable"))
              const tenantID = typeof agentID === "string" ? rows[agentID] : undefined
              return Promise.resolve(tenantID ? { tenant_id: tenantID } as T : null)
            },
            all: async () => ({ results: [] }),
            run: async () => ({ meta: { changes: 0 } }),
          }
        },
      }
    },
  }
  const namespace = {
    getByName(name: string) {
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const forwarded = input instanceof Request ? input : new Request(input, init)
          const url = new URL(forwarded.url)
          calls.push({
            name,
            path: url.pathname,
            method: forwarded.method,
            ...(typeof init?.body === "string" ? { body: init.body } : {}),
          })
          return Response.json({ ok: true, name, path: url.pathname })
        },
      }
    },
  }
  const bindings = Object.assign(Object.create(env) as Env, {
    API_TOKEN: options.token === undefined ? "operator-token" : options.token ?? undefined,
    SETTINGS: namespace as unknown as Env["SETTINGS"],
    TENANCY: hasTenancy ? tenancy : undefined,
  })
  return { bindings, calls }
}

async function send(
  state: ReturnType<typeof setup>,
  agentID: string,
  method: string,
  options: { body?: Record<string, unknown>; authorization?: string | null } = {},
): Promise<Response> {
  const url = `https://worker/api/agents/${agentID}/settings`
  const request = new Request(url, {
    method,
    headers: options.authorization === null ? {} : {
      authorization: options.authorization ?? "Bearer operator-token",
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  const response = await agentsRoute(request, state.bindings, new URL(url).pathname.split("/"))
  if (!response) throw new Error("agent settings route did not match")
  return response
}

describe("per-agent settings routes", () => {
  it("uses the global migration alias for default without tenancy on GET and PUT", async () => {
    const state = setup()
    expect((await send(state, "default", "GET")).ok).toBe(true)
    expect((await send(state, "default", "PUT", { body: { streaming: false } })).ok).toBe(true)
    expect((await send(state, "default", "POST", { body: { streaming: true } })).ok).toBe(true)
    expect(state.calls.map(({ name, path, method }) => [name, path, method])).toEqual([
      ["global", "/get", "GET"],
      ["global", "/put", "POST"],
      ["global", "/put", "POST"],
    ])
  })

  it("does not fall back to global settings for another agent without tenancy", async () => {
    const state = setup()
    const response = await send(state, "research", "GET")
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: "tenancy is not configured",
      code: "TENANCY_UNAVAILABLE",
    })
    expect(state.calls).toEqual([])
  })

  it("resolves a bound agent to its tenant-scoped Settings DO", async () => {
    const state = setup({ rows: { research: "acme" } })
    expect((await send(state, "research", "GET")).ok).toBe(true)
    expect(state.calls.map(({ name }) => name)).toEqual(["tenant:acme:agent:research"])
  })

  it("keeps same-tenant agents distinct and only writes the selected agent", async () => {
    const state = setup({ rows: { research: "acme", drafting: "acme" } })
    await send(state, "research", "GET")
    await send(state, "drafting", "GET")
    await send(state, "research", "PUT", { body: { streaming: false } })
    expect(state.calls.map(({ name, method }) => [name, method])).toEqual([
      ["tenant:acme:agent:research", "GET"],
      ["tenant:acme:agent:drafting", "GET"],
      ["tenant:acme:agent:research", "POST"],
    ])
    expect(JSON.parse(state.calls.at(2)?.body ?? "null")).toEqual({ streaming: false })
  })

  it("keeps the default/default binding on the global migration alias", async () => {
    const state = setup({ rows: { default: "default" } })
    await send(state, "default", "GET")
    expect(state.calls.map(({ name }) => name)).toEqual(["global"])
  })

  it("rejects unknown and invalid agents, and fails closed on D1 errors", async () => {
    const unknown = setup({ rows: {} })
    expect((await send(unknown, "missing", "GET")).status).toBe(404)
    expect(unknown.calls).toEqual([])

    const invalid = setup({ rows: { Research: "acme" } })
    const invalidResponse = await send(invalid, "Research", "GET")
    expect(invalidResponse.status).toBe(400)
    expect(await invalidResponse.json()).toEqual({ error: "invalid agent id", code: "INVALID_AGENT_ID" })
    expect(invalid.calls).toEqual([])

    const failed = setup({ tenancyFailure: true })
    const failureResponse = await send(failed, "research", "GET")
    expect(failureResponse.status).toBe(503)
    expect(await failureResponse.json()).toEqual({
      error: "tenancy is unavailable",
      code: "TENANCY_UNAVAILABLE",
    })
    expect(failed.calls).toEqual([])
  })

  it("requires the operator bearer and advertises supported methods", async () => {
    const missingToken = setup({ token: null })
    expect((await send(missingToken, "default", "GET")).status).toBe(503)
    expect(missingToken.calls).toEqual([])

    const wrongBearer = setup()
    expect((await send(wrongBearer, "default", "GET", { authorization: "Bearer wrong" })).status).toBe(401)
    expect(wrongBearer.calls).toEqual([])

    const unsupported = setup()
    const response = await send(unsupported, "default", "DELETE")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET, PUT, POST")
    expect(unsupported.calls).toEqual([])
  })
})
