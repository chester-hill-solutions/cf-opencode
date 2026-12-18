import { registerAppConnectionTests } from "./agent-github-app"
import { registerGithubCodeTests } from "./agent-github-code"
import { runInDurableObject } from "cloudflare:test"
import { describe, expect, it, vi } from "vitest"
import { githubBrokerPrefix, githubCodePath, githubConnectionPath, type GithubConnection } from "../../src/agent-github"
import { revokeAuthBinding } from "../../src/auth-session"
import type { Env } from "../../src/env"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { browser } from "./agent-switch"

type Owner = Parameters<typeof browser>[1] & AgentRef
const repository = "https://github.com/Example/Project.git"
const path = githubConnectionPath
const initial = { expectedRevision: "initial" }
const token = "github_pat_" + "test".repeat(17)
const second = "github_pat_" + "next".repeat(17)
const target = "example/project"

function fakeGithub() {
  const state = { calls: [] as string[], login: "fixture", resource: target, failure: 0, beforeReply: async () => {} }
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init)
    const credential = request.headers.get("authorization")
    if (request.redirect !== "manual" && request.redirect !== "error") return new Response(null, { status: 400 })
    const key = credential === "Bearer " + token ? "first" : credential === "Bearer " + second ? "second" : "unknown"
    state.calls.push(key + " " + request.method + " " + request.url)
    await state.beforeReply()
    if (state.failure) return Response.json({ error: token }, { status: state.failure })
    const body = request.url === "https://api.github.com/user" ? { login: state.login }
      : { full_name: state.resource, permissions: { push: true }, private_url: token }
    return Response.json(body)
  })
  return state
}

async function client(env: Env, owner: Owner) {
  const { read, call } = browser(env, owner)
  const view = await read()
  const saved = async () => {
    const response = await call(view, path)
    expect(response.headers.get("cache-control")).toContain("no-store")
    return response.json<GithubConnection>()
  }
  const connect = (expectedRevision = "initial", key = token) => call(view, path, { expectedRevision, token: key, repository }, "PUT")
  return { owner, call, view, saved, connect, check: (revision: string) => call(view, path, { expectedRevision: revision }),
    remove: (revision: string) => call(view, path, { expectedRevision: revision }, "DELETE") }
}

type Client = Awaited<ReturnType<typeof client>>

async function noEscape(env: Env, owner: Owner) {
  const name = agentSettingsName(owner)
  const broker = env.SETTINGS.getByName(githubBrokerPrefix + name)
  const records = await runInDurableObject(broker, async (_, state) => [...await state.storage.list()])
  expect(JSON.stringify(records)).not.toContain("github_pat_")
  expect(JSON.stringify(records)).toContain("connection.github")
  for (const key of ["github.token", "connection.github"]) {
    const init = { method: "POST", body: JSON.stringify({ key }) }
    expect((await broker.fetch("https://settings/secrets/get", init)).status).toBe(403)
    const checkout = await env.SETTINGS.getByName(name).fetch("https://settings/secrets/get", init)
    expect(await checkout.text()).not.toContain("github_pat_")
  }
}

async function lifecycle(env: Env, app: Client, github: ReturnType<typeof fakeGithub>) {
  const result = await app.connect()
  expect(result.status).toBe(200)
  const saved = await app.saved()
  expect(await result.json()).toEqual(saved)
  expect(saved.connection).toEqual({ login: "fixture", resource: target })
  await noEscape(env, app.owner)
  const check = await app.check(saved.revision)
  expect(await check.json()).toEqual({ revision: saved.revision, accessible: true })
  expect(github.calls).toEqual(["first GET https://api.github.com/user",
    "first GET https://api.github.com/repos/example/project", "first GET https://api.github.com/repos/example/project"])

  github.failure = 401
  const refused = await app.connect(saved.revision, second)
  expect(refused.status).toBe(422)
  expect(await refused.text()).not.toContain(token)
  expect(await app.saved()).toEqual(saved)
  github.failure = 0
  github.login = "another"
  const changed = await (await app.connect(saved.revision, second)).json<GithubConnection>()
  expect(changed.connection?.login).toBe("another")
  expect((await app.remove(saved.revision)).status).toBe(409)
  expect((await app.check(saved.revision)).status).toBe(409)
  expect((await app.check(changed.revision)).ok).toBe(true)
  expect(github.calls.at(-1)).toBe("second GET https://api.github.com/repos/example/project")

  const calls = github.calls.length
  const removed = await app.remove(changed.revision)
  expect(removed.ok).toBe(true)
  expect((await app.saved()).connection).toBeNull()
  expect((await app.check(changed.revision)).status).toBe(409)
  expect((await app.connect()).status).toBe(409)
  expect(github.calls).toHaveLength(calls)
}

export function registerGithubTests(environment: () => Env, login: () => Promise<Owner>, signIn: Parameters<typeof registerAppConnectionTests>[2]) {
  const env = environment()
  registerAppConnectionTests(env, login, signIn)
  registerGithubCodeTests(environment, login)
  describe("agent GitHub broker", () => {
    it("checks only the selected repository, replaces atomically and revokes without revealing a secret", async () => {
      const app = await client(env, await login())
      const other = await client(env, await login())
      const github = fakeGithub()
      const logs = vi.spyOn(console, "log").mockImplementation(() => {})
      try {
        await lifecycle(env, app, github)
        expect(await other.saved()).toMatchObject({ revision: "initial", connection: null })
        expect(JSON.stringify(logs.mock.calls)).toContain("github.connection.use")
        expect(JSON.stringify(logs.mock.calls)).not.toMatch(/github_pat_|example\/project/)
      } finally {
        logs.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it("rejects CSRF, stale sessions, arbitrary secrets, hosts and target changes before dispatch", async () => {
      const { call, view } = await client(env, await login())
      const github = fakeGithub()
      try {
        const valid = { ...initial, token, repository }
        expect((await call({ ...view, csrfToken: "" }, path, valid, "PUT")).status).toBe(403)
        expect((await call({ ...view, agentScope: "stale" }, path)).status).toBe(409)
        for (const fields of [{ token: "ghp_" + "x".repeat(50) }, { agentID: "other" }, { repository: "https://github.com@else.invalid/owner/repo" }]) {
          expect((await call(view, path, { ...valid, ...fields }, "PUT")).status).toBe(400)
        }
        expect((await call(view, path, { ...initial, resource: "someone/else" })).status).toBe(400)
        expect(github.calls).toEqual([])
      } finally { vi.unstubAllGlobals() }
    })

    it("withholds identity and operations from invited administrators", async () => {
      const owner = await client(env, await login())
      const admin = await client(env, await login())
      const github = fakeGithub()
      try {
        const saved = await (await owner.connect()).json<GithubConnection>()
        const team = await (await owner.call(owner.view, "/api/workspace/members")).json<{ revision: string }>()
        const invite = await owner.call(owner.view, "/api/workspace/invitations", {
          expectedRevision: team.revision, email: admin.owner.email, role: "admin",
        })
        const { workspaceID, invitationID, token } = await invite.json<Record<string, string>>()
        expect((await admin.call(admin.view, "/api/workspace/accept", { workspaceID, invitationID, token })).status).toBe(200)
        const { tenantID, agentID } = owner.owner
        expect((await admin.call(admin.view, "/api/session/agent", { tenantID, agentID })).status).toBe(200)
        const view = await browser(env, admin.owner).read()
        expect((await admin.call(view, path + "/start", { expectedRevision: saved.revision, repository })).status).toBe(403)
        for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
          const body = method === "GET" ? undefined
            : method === "PATCH" ? { expectedRevision: saved.revision, reviewEvidence: true }
              : { expectedRevision: saved.revision }
          expect((await admin.call(view, path, body, method)).status).toBe(403)
          expect((await admin.call(view, githubCodePath, body, method)).status).toBe(403)
        }
        expect(github.calls).toHaveLength(2)
      } finally { vi.unstubAllGlobals() }
    })

    it("rejects a changed GitHub target and stale results after a revoke", async () => {
      const app = await client(env, await login())
      const github = fakeGithub()
      try {
        const saved = await (await app.connect()).json<GithubConnection>()
        github.resource = "different/repository"
        expect((await app.check(saved.revision)).status).toBe(503)
        github.resource = target
        github.beforeReply = async () => { await revokeAuthBinding(env, app.owner, app.owner.sessionID) }
        expect((await app.check(saved.revision)).status).toBe(409)
        expect((await app.check(saved.revision)).ok).toBe(false)
        expect(github.calls).toHaveLength(4)
      } finally { vi.unstubAllGlobals() }
    })

    it("admits one concurrent writer and discards an inspection racing disconnect", async () => {
      const app = await client(env, await login())
      const github = fakeGithub()
      try {
        const writes = await Promise.all([app.connect(), app.connect("initial", second)])
        expect(writes.map(response => response.status).sort()).toEqual([200, 409])
        const saved = await app.saved()
        let removed = false
        github.beforeReply = async () => { removed = (await app.remove(saved.revision)).ok }
        expect((await app.check(saved.revision)).status).toBe(409)
        expect(removed).toBe(true)
        expect((await app.saved()).connection).toBeNull()
        const calls = github.calls.length
        expect((await app.check(saved.revision)).status).toBe(409)
        expect(github.calls).toHaveLength(calls)
      } finally { vi.unstubAllGlobals() }
    })

    it("denies a replacement after session revocation during verification", async () => {
      const app = await client(env, await login())
      const github = fakeGithub()
      try {
        github.beforeReply = async () => { await revokeAuthBinding(env, app.owner, app.owner.sessionID) }
        expect((await app.connect()).status).toBe(409)
        expect(github.calls).toHaveLength(1)
      } finally { vi.unstubAllGlobals() }
    })
  })
}
