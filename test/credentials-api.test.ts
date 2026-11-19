import { env as cloudflareEnv } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import worker from "../src/index"
import type { CredentialStorage } from "../src/credential-store"
import { credentialStoreRoute } from "../src/credential-store"
import type { Env } from "../src/env"
import type { AgentsDatabase } from "../src/tenancy"

const MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const secret = "never-return-this-secret"
const createBody = {
  name: "service.live",
  service: "service",
  baseUrl: "https://api.example.test",
  secret,
}

function fakeStorage(): CredentialStorage {
  const entries = new Map<string, unknown>()
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return entries.get(key) as T | undefined
    },
    async put(key: string, value: unknown): Promise<void> {
      entries.set(key, value)
    },
    async delete(key: string): Promise<boolean> {
      return entries.delete(key)
    },
    async list<T>({ prefix }: { prefix: string }): Promise<Map<string, T>> {
      return new Map([...entries].filter(([key]) => key.startsWith(prefix)) as Array<[string, T]>)
    },
  }
}

function fakeTenancy(ids: string[] = ["default", "worker"]): AgentsDatabase {
  return {
    prepare(_query: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async first<T>(): Promise<T | null> {
              const row = ids.includes(String(values[0])) ? { id: String(values[0]) } : null
              return row as T | null
            },
            async all<T>(): Promise<{ results?: T[] }> {
              return { results: ids.map((id) => ({ id }) as T) }
            },
            async run(): Promise<{ meta?: { changes?: number } }> {
              return { meta: { changes: 0 } }
            },
          }
        },
      }
    },
  }
}

function setup(options: { token?: string | null; tenancy?: AgentsDatabase | false } = {}) {
  const storage = fakeStorage()
  const settings = {
    getByName() {
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input, init)
          const response = await credentialStoreRoute(request, {
            storage,
            env: { VAULT_MASTER_KEY: MASTER_KEY, WORKSPACE_ID: "workspace" },
          })
          return response ?? new Response("not found", { status: 404 })
        },
      }
    },
  }
  const env = Object.assign(Object.create(cloudflareEnv) as Env, {
    API_TOKEN: options.token === undefined ? "operator-token" : options.token ?? undefined,
    SETTINGS: settings as unknown as Env["SETTINGS"],
    TENANCY: options.tenancy === false ? undefined : options.tenancy ?? fakeTenancy(),
    VAULT_MASTER_KEY: MASTER_KEY,
    WORKSPACE_ID: "workspace",
  })
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext
  return { env, ctx }
}

async function send(
  state: ReturnType<typeof setup>,
  path: string,
  method: string,
  options: { body?: unknown; authorization?: string } = {},
): Promise<Response> {
  const authorization = options.authorization ?? "Bearer operator-token"
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers: {
      ...(authorization ? { authorization } : {}),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }), state.env, state.ctx)
}

async function code(response: Response): Promise<unknown> {
  return (await response.json() as { code?: string }).code
}

describe("workspace credentials operator API", () => {
  it("creates without disclosing the secret, rejects duplicates, and supports get/list", async () => {
    const state = setup()
    const created = await send(state, "/api/credentials", "POST", { body: createBody })
    expect(created.status).toBe(201)
    expect(await created.clone().text()).not.toContain(secret)
    expect((await created.json() as { credential: { name: string } }).credential.name).toBe(createBody.name)
    expect((await send(state, "/api/credentials", "POST", { body: createBody })).status).toBe(409)
    const fetched = await send(state, `/api/credentials/${createBody.name}`, "GET")
    expect((await fetched.json() as { credential: { name: string } }).credential.name).toBe(createBody.name)
    const listed = await send(state, "/api/credentials", "GET")
    expect((await listed.json() as { credentials: Array<{ name: string }> }).credentials.map((item) => item.name)).toEqual([createBody.name])
    expect((await send(state, `/api/credentials/${createBody.name}/verify`, "POST")).status).toBe(200)
  })

  it("rotates secrets without returning them and deletes with explicit cascade", async () => {
    const state = setup()
    await send(state, "/api/credentials", "POST", { body: createBody })
    const policy = await send(state, "/api/policy", "PUT", { body: {
      version: 1,
      agents: { worker: { credentials: [createBody.name] } },
    } })
    expect(policy.status).toBe(200)
    const rotated = await send(state, `/api/credentials/${createBody.name}`, "PUT", { body: { secret: "rotated-secret" } })
    expect(rotated.status).toBe(200)
    expect(await rotated.text()).not.toContain("rotated-secret")
    expect(await code(await send(state, `/api/credentials/${createBody.name}`, "DELETE"))).toBe("CREDENTIAL_IN_USE")
    expect((await send(state, `/api/credentials/${createBody.name}?cascade=1`, "DELETE")).status).toBe(200)
  })

  it("validates policy agent and credential names and preserves compare-and-swap conflicts", async () => {
    const state = setup()
    expect(await (await send(state, "/api/policy", "GET")).json()).toEqual({ policy: { version: 1, agents: {} } })
    await send(state, "/api/credentials", "POST", { body: createBody })
    expect(await code(await send(state, "/api/policy", "PUT", { body: {
      version: 1, agents: { missing: { credentials: [] } },
    } }))).toBe("UNKNOWN_AGENT")
    expect(await code(await send(state, "/api/policy", "PUT", { body: {
      version: 1, agents: { worker: { credentials: ["missing.key"] } },
    } }))).toBe("UNKNOWN_CREDENTIAL")
    expect((await send(state, "/api/policy", "PUT", { body: {
      version: 1, agents: { worker: { credentials: [] } },
    } })).status).toBe(200)
    const conflict = await send(state, "/api/policy", "PUT", { body: { version: 1, agents: {} } })
    expect(conflict.status).toBe(409)
    expect(await code(conflict)).toBe("POLICY_CONFLICT")
  })

  it("projects granted access without secrets and marks delivery unavailable", async () => {
    const state = setup()
    await send(state, "/api/credentials", "POST", { body: createBody })
    await send(state, "/api/policy", "PUT", { body: {
      version: 1, agents: { worker: { credentials: [createBody.name] } },
    } })
    const access = await send(state, "/api/agents/worker/access", "GET")
    const text = await access.text()
    expect(access.status).toBe(200)
    expect(text).not.toContain(secret)
    expect(JSON.parse(text)).toMatchObject({
      agent: "worker", delivery: "unavailable", credentials: [{ name: createBody.name }],
    })
  })

  it("allows only the default agent when tenancy is absent", async () => {
    const state = setup({ tenancy: false })
    expect((await send(state, "/api/agents/default/access", "GET")).status).toBe(200)
    expect(await code(await send(state, "/api/agents/worker/access", "GET"))).toBe("UNKNOWN_AGENT")
  })

  it("authenticates every matched endpoint and rejects unsupported methods", async () => {
    expect((await send(setup({ token: null }), "/api/credentials", "GET")).status).toBe(503)
    expect((await send(setup(), "/api/credentials", "GET", { authorization: "Bearer wrong" })).status).toBe(401)
    const method = await send(setup(), "/api/credentials", "PATCH")
    expect(method.status).toBe(405)
    expect(method.headers.get("allow")).toBe("GET, POST")
  })
})
