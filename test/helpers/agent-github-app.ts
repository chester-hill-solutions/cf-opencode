import { createExecutionContext, runInDurableObject } from "cloudflare:test"
import { describe, it, expect, vi } from "vitest"
import { githubBrokerPrefix, githubConnectionPath as path, type GithubConnection } from "../../src/agent-github"
import { githubCallbackPath, githubStartPath } from "../../src/agent-github-contract"
import { ensureSessionBinding, revokeAuthBinding } from "../../src/auth-session"
import type { Env } from "../../src/env"
import worker from "../../src/index"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { browser } from "./agent-switch"

type Owner = Parameters<typeof browser>[1] & AgentRef
const repository = "https://github.com/example/project"
const key = "ghu_" + "x".repeat(40)
const code = "one-use-test-code"
const refreshed = "discard-test-refresh"

function provider() {
  const fake = {
    exchanges: 0, verifier: "", selected: true, repoID: 33, before: async () => {}, calls: 0,
  }
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init)
    fake.calls++
    if (request.url === "https://github.com/login/oauth/access_token") {
      const fields = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()))
      if (fields.get("code") !== code || fields.get("client_secret") !== "test-only-github-client") return new Response(null, { status: 403 })
      fake.verifier = fields.get("code_verifier") ?? ""
      fake.exchanges++
      await fake.before()
      return Response.json({ access_token: key, refresh_token: refreshed, expires_in: 28800, token_type: "bearer", scope: "" })
    }
    if (request.headers.get("authorization") !== "Bearer " + key) return new Response(null, { status: 403 })
    const params = "?per_page=100&page=1"
    switch (request.url) {
      case "https://api.github.com/user": return Response.json({ login: "fixture" })
      case "https://api.github.com/user/installations" + params:
        return Response.json({ total_count: 1, installations: [{ id: 24, app_id: 12345, app_slug: "fixture-app",
          account: { login: "Example" }, permissions: { metadata: "read" }, suspended_at: null,
          repository_selection: fake.selected ? "selected" : "all" }] })
      case "https://api.github.com/user/installations/24/repositories" + params:
        return Response.json({ total_count: 1, repositories: [{ id: fake.repoID, full_name: "Example/Project" }] })
      default: return new Response(null, { status: 404 })
    }
  })
  return fake
}

async function setup(env: Env, owner: Owner) {
  const { call, read } = browser(env, owner)
  const view = await read()
  const broker = env.SETTINGS.getByName(githubBrokerPrefix + agentSettingsName(owner))
  const start = async (expectedRevision = "initial") => {
    const response = await call(view, githubStartPath, { expectedRevision, repository })
    expect(response.status).toBe(200)
    const url = new URL((await response.json<{ url: string }>()).url)
    const state = url.searchParams.get("state") ?? ""
    expect(state).toMatch(/^[0-9a-f]{64}$/)
    expect(url.searchParams.get("redirect_uri")).toBe(env.APP_ORIGIN + githubCallbackPath)
    expect(url.href).not.toContain("example")
    return { state, challenge: url.searchParams.get("code_challenge") }
  }
  async function finish(state: string, args = "code=" + code) {
    const request = new Request(env.APP_ORIGIN + githubCallbackPath + "?state=" + state + "&" + args, { headers: { cookie: owner.cookie } })
    const response = await worker.fetch(request, env, createExecutionContext())
    expect(response.status).toBe(303)
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    expect(response.headers.get("cache-control")).toContain("no-store")
    expect(await response.text()).toBe("")
    return response.headers.get("location")
  }
  return { call, view, start, finish, broker, owner, saved: async () => (await call(view, path)).json<GithubConnection>(),
    inspect: (expectedRevision: string) => call(view, path, { expectedRevision }),
    remove: (expectedRevision: string) => call(view, path, { expectedRevision }, "DELETE") }
}

type Client = Awaited<ReturnType<typeof setup>>
const outcome = (name: string) => "/settings/?github=" + name + "#github"

async function verifyConnection(app: Client, fake: ReturnType<typeof provider>) {
  expect((await app.saved()).app).toEqual({ installURL: "https://github.com/apps/fixture-app/installations/new" })
  const { state, challenge } = await app.start()
  const responses = await Promise.all([app.finish(state), app.finish(state)])
  expect(responses.sort()).toEqual([outcome("connected"), outcome("stale")])
  expect(fake.exchanges).toBe(1)
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fake.verifier))
  expect(Buffer.from(hash).toString("base64url")).toBe(challenge)
  const saved = await app.saved()
  expect(saved.connection).toEqual({ login: "fixture", resource: "example/project", expiresAt: expect.any(Number) })
  const stored = await runInDurableObject(app.broker, async (_, ctx) => [...await ctx.storage.list()])
  for (const secret of [state, fake.verifier, key, code, refreshed, "test-only-github-client"]) {
    expect(JSON.stringify([stored, saved, responses])).not.toContain(secret)
  }
  expect(JSON.stringify(saved)).not.toContain("installationID")
  expect((await app.inspect(saved.revision)).ok).toBe(true)
  fake.selected = false
  expect((await app.inspect(saved.revision)).status).toBe(424)
  fake.selected = true
  fake.repoID++
  expect((await app.inspect(saved.revision)).status).toBe(424)
  const pending = await app.start(saved.revision)
  expect((await app.remove(saved.revision)).ok).toBe(true)
  expect(await app.finish(pending.state)).toBe(outcome("stale"))
  expect(fake.exchanges).toBe(1)
  expect((await app.inspect(saved.revision)).status).toBe(409)
  expect((await app.saved()).connection).toBeNull()
}

async function rejectStale(app: Client, other: Client) {
  const draft = { expectedRevision: "initial", repository }
  expect((await app.call({ ...app.view, csrfToken: "" }, githubStartPath, draft)).status).toBe(403)
  expect((await app.call(app.view, githubStartPath, { ...draft, redirect_uri: "https://else.invalid" })).status).toBe(400)
  const original = await app.start()
  expect(await other.finish(original.state)).toBe(outcome("stale"))
  expect(await app.finish(original.state, "code=one&code=two")).toBe(outcome("failed"))
  const newest = await app.start()
  expect(await app.finish(original.state)).toBe(outcome("stale"))
  expect(await app.finish(newest.state, "error=access_denied")).toBe(outcome("cancelled"))
  expect(await app.finish(newest.state)).toBe(outcome("stale"))
  const old = await app.start()
  await runInDurableObject(app.broker, async (_, ctx) => {
    const record = await ctx.storage.get<object>("github:pending")
    await ctx.storage.put("github:pending", { ...record, expiresAt: Date.now() - 1 })
  })
  expect(await app.finish(old.state)).toBe(outcome("stale"))
  expect((await app.saved()).connection).toBeNull()
}

type SignIn = (email: string) => Promise<Parameters<typeof browser>[1]>

export function registerAppConnectionTests(env: Env, login: () => Promise<Owner>, signIn: SignIn) {
  describe("agent GitHub App", () => {
    it("consumes an exact challenge once, pins repository identity and invalidates grants after disconnect", async () => {
      const app = await setup(env, await login())
      const fake = provider()
      const logs = vi.spyOn(console, "log").mockImplementation(() => {})
      try {
        await verifyConnection(app, fake)
        expect(JSON.stringify(logs.mock.calls)).not.toMatch(/ghu_|example\/project|one-use-test-code|discard-test-refresh|test-only-github-client/)
      } finally { vi.unstubAllGlobals(); logs.mockRestore() }
    })
    it("denies missing CSRF, target injection, another account, duplicate, expired, cancelled and stale callbacks", async () => {
      const app = await setup(env, await login())
      const other = await setup(env, await login())
      const fake = provider()
      try {
        await rejectStale(app, other)
        expect(fake.calls).toBe(0)
      } finally { vi.unstubAllGlobals() }
    })
    it("denies another session of the same owner and a newer authorization supersedes an in-flight exchange", async () => {
      const owner = await login()
      const first = await setup(env, owner)
      const session = await signIn(owner.email)
      await ensureSessionBinding(env, { id: session.sessionID, userId: session.userID })
      const other = await setup(env, { ...owner, ...session })
      const fake = provider()
      try {
        const { state } = await first.start()
        expect(await other.finish(state)).toBe(outcome("stale"))
        expect(fake.calls).toBe(0)
        fake.before = async () => { await other.start() }
        expect(await first.finish(state)).toBe(outcome("stale"))
        expect(fake.calls).toBe(1)
        expect((await first.saved()).connection).toBeNull()
      } finally { vi.unstubAllGlobals() }
    })
    it("refuses broad installation and drops an exchange when access is revoked", async () => {
      const app = await setup(env, await login())
      const fake = provider()
      try {
        fake.selected = false
        expect(await app.finish((await app.start()).state)).toBe(outcome("failed"))
        expect((await app.saved()).connection).toBeNull()
        fake.before = async () => { await revokeAuthBinding(env, app.owner, app.owner.sessionID) }
        expect(await app.finish((await app.start()).state)).toBe(outcome("stale"))
        expect(fake.calls).toBe(4)
      } finally { vi.unstubAllGlobals() }
    })
  })
}
