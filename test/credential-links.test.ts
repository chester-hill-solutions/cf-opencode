import { env as cloudflareEnv } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import worker from "../src/index"
import type { CredentialStorage } from "../src/credential-store"
import { credentialStoreRoute } from "../src/credential-store"
import type { Env } from "../src/env"
import type { AgentsDatabase } from "../src/tenancy"

const MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const input = {
  name: "service.live",
  service: "service",
  baseUrl: "https://api.example.test",
  agent: "worker",
}

function fakeStorage(): CredentialStorage & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>()
  return {
    entries,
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
    prepare() {
      return {
        bind(...values: unknown[]) {
          return {
            async first<T>(): Promise<T | null> {
              const id = String(values[0])
              return ids.includes(id) ? { id } as T : null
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
          return await credentialStoreRoute(request, {
            storage,
            env: { VAULT_MASTER_KEY: MASTER_KEY, WORKSPACE_ID: "workspace" },
          }) ?? new Response("not found", { status: 404 })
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
  return { env, ctx, storage }
}

interface SendOptions {
  body?: unknown
  authorization?: string
}

async function send(
  state: ReturnType<typeof setup>,
  path: string,
  method: string,
  options: SendOptions = {},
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

async function createLink(state: ReturnType<typeof setup>, overrides: Record<string, unknown> = {}) {
  const response = await send(state, "/api/credentials/link", "POST", { body: { ...input, ...overrides } })
  return { response, body: await response.json() as { url?: string; expiresAt?: number } }
}

function tokenFrom(url: string | undefined): string {
  const token = url?.split("/connect/")[1]
  if (!token) throw new Error("link URL did not include a token")
  return token
}

async function settingsCall(
  state: ReturnType<typeof setup>,
  path: string,
  body?: unknown,
): Promise<Response> {
  const request = new Request(`https://settings.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  })
  const result = await credentialStoreRoute(request, {
    storage: state.storage,
    env: { VAULT_MASTER_KEY: MASTER_KEY, WORKSPACE_ID: "workspace" },
  })
  if (!result) throw new Error("expected a matched Settings route")
  return result
}

describe("one-time credential links", () => {
  it("creates a URL and consumes the token once", async () => {
    const state = setup()
    const created = await createLink(state)
    const token = tokenFrom(created.body.url)
    expect(created.response.status).toBe(200)
    expect(created.body.url).toMatch(/^https:\/\/worker\.test\/connect\/[A-Za-z0-9_-]{43}$/)
    expect(created.body.expiresAt).toBeGreaterThan(Date.now())
    expect(await (await settingsCall(state, "/credential-link/consume", { token })).json()).toMatchObject({
      name: input.name, service: input.service, baseUrl: input.baseUrl, agent: input.agent,
    })
    const again = await settingsCall(state, "/credential-link/consume", { token })
    expect(again.status).toBe(404)
    expect(await again.json()).toEqual({ code: "UNKNOWN_LINK" })
  })

  it("returns 410 for an expired link and deletes it on consume", async () => {
    const state = setup()
    const created = await createLink(state)
    const token = tokenFrom(created.body.url)
    const key = [...state.storage.entries.keys()].find((item) => item.startsWith("credential-link:"))
    if (!key) throw new Error("link was not stored")
    const record = state.storage.entries.get(key) as { expiresAt: number }
    state.storage.entries.set(key, { ...record, expiresAt: Date.now() - 1 })
    const expired = await settingsCall(state, "/credential-link/consume", { token })
    expect(expired.status).toBe(410)
    expect(await state.storage.get(key)).toBeUndefined()
  })

  it("renders the service form with security headers without echoing or consuming the token", async () => {
    const state = setup()
    const created = await createLink(state)
    const token = tokenFrom(created.body.url)
    const page = await send(state, `/connect/${token}`, "GET", { authorization: "" })
    const html = await page.text()
    expect(page.status).toBe(200)
    expect(html).toContain("Connect service")
    expect(html).toContain('name="secret"')
    expect(html).not.toContain(token)
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(page.headers.get("referrer-policy")).toBe("no-referrer")
    expect(page.headers.get("content-security-policy"))
      .toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
    expect(page.headers.get("x-frame-options")).toBe("DENY")
    const peeked = await settingsCall(state, "/credential-link/peek", { token })
    expect(peeked.status).toBe(200)
    expect(await peeked.json()).toMatchObject({
      name: input.name, service: input.service, expiresAt: created.body.expiresAt,
    })
  })

  it("stores the secret through Settings and grants the credential to the selected agent", async () => {
    const state = setup()
    const token = tokenFrom((await createLink(state)).body.url)
    const secret = "browser-only-secret"
    const response = await send(state, `/connect/${token}`, "POST", { authorization: "" })
    // The route accepts form encoding rather than the JSON helper used above.
    expect(response.status).toBe(400)
    const submitted = await worker.fetch(new Request(`https://worker.test/connect/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret }),
    }), state.env, state.ctx)
    const html = await submitted.text()
    expect(submitted.status).toBe(200)
    expect(html).toContain("Service connected")
    expect(html).not.toContain(secret)
    const credential = await settingsCall(state, "/credentials/get", { name: input.name })
    expect(await credential.json()).toMatchObject({
      credential: { name: input.name, grantedTo: ["worker"] },
    })
    expect(await (await settingsCall(state, "/policy")).json()).toMatchObject({
      policy: { agents: { worker: { credentials: [input.name] } } },
    })
  })

  it("shows a new-link error for duplicate credentials without storing the submitted value", async () => {
    const state = setup()
    await settingsCall(state, "/credentials/put", {
      credential: { name: input.name, service: input.service, baseUrl: input.baseUrl },
      secret: "original-value",
    })
    const token = tokenFrom((await createLink(state)).body.url)
    const submitted = await worker.fetch(new Request(`https://worker.test/connect/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: "duplicate-value" }),
    }), state.env, state.ctx)
    const html = await submitted.text()
    expect(submitted.status).toBe(409)
    expect(html).toContain("A new link is required")
    expect(html).not.toContain("duplicate-value")
    expect(await state.storage.get("credential:service.live")).toBeDefined()
  })

  it("rejects unknown browser tokens and protects link creation with the operator bearer", async () => {
    const state = setup()
    const unknown = await send(state, `/connect/${"a".repeat(43)}`, "GET", { authorization: "" })
    expect(unknown.status).toBe(404)
    expect((await send(state, "/api/credentials/link", "POST", { body: input, authorization: "" })).status).toBe(401)
    const invalidAgent = await createLink(state, { agent: "missing" })
    expect(invalidAgent.response.status).toBe(404)
    expect(invalidAgent.body).toMatchObject({ code: "UNKNOWN_AGENT" })
  })
})
