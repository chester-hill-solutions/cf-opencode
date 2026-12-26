import { runInDurableObject } from "cloudflare:test"
import { describe, expect, it, vi } from "vitest"
import { githubCodePath, type GithubCodeConnection } from "../../src/agent-github-contract"
import { githubBrokerPrefix } from "../../src/agent-github"
import { revokeAuthBinding } from "../../src/auth-session"
import { readGitHubCredential } from "../../src/credential-read"
import type { Env } from "../../src/env"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { browser } from "./agent-switch"
import { putGithubCodeCredential } from "./github-code-credential"

type Owner = Parameters<typeof browser>[1] & AgentRef
const path = githubCodePath
const repository = "https://github.com/Example/Project.git"
const repositoryURL = "https://github.com/example/project"
const otherRepository = "https://github.com/example/other"
const initial = { expectedRevision: "initial" }
const token = "github_pat_" + "test".repeat(17)
const second = "github_pat_" + "next".repeat(17)

function fakeGithub() {
  const state = {
    calls: [] as string[], login: "fixture", resource: "example/project", push: true, failure: 0,
    beforeReply: async () => {},
  }
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init)
    const credential = request.headers.get("authorization")
    if (request.redirect !== "manual" && request.redirect !== "error") return new Response(null, { status: 400 })
    const key = credential === "Bearer " + token ? "first" : credential === "Bearer " + second ? "second" : "unknown"
    state.calls.push(key + " " + request.method + " " + request.url)
    await state.beforeReply()
    if (state.failure) return Response.json({ error: token }, { status: state.failure })
    const body = request.url === "https://api.github.com/user" ? { login: state.login }
      : { full_name: state.resource, permissions: { push: state.push }, private_url: token }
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
    return response.json<GithubCodeConnection>()
  }
  const connect = (expectedRevision = "initial", key = token) =>
    call(view, path, { expectedRevision, token: key, repository }, "PUT")
  return {
    owner, call, view, saved, connect,
    check: (revision: string) => call(view, path, { expectedRevision: revision }),
    toggle: (revision: string, reviewEvidence: boolean) => call(view, path, { expectedRevision: revision, reviewEvidence }, "PATCH"),
    remove: (revision: string) => call(view, path, { expectedRevision: revision }, "DELETE"),
    settings: env.SETTINGS.getByName(agentSettingsName(owner)),
  }
}

async function assertEncrypted(env: Env, owner: Owner, credential: string) {
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  const records = await runInDurableObject(settings, async (_, state) => [...await state.storage.list()])
  const stored = JSON.stringify(records)
  expect(stored).not.toContain(credential)
  expect(stored).toContain("github.token")
  const broker = env.SETTINGS.getByName(githubBrokerPrefix + agentSettingsName(owner))
  const brokerRecords = await runInDurableObject(broker, async (_, state) => [...await state.storage.list()])
  expect(JSON.stringify(brokerRecords)).not.toContain(credential)
}

export function registerGithubCodeTests(environment: () => Env, login: () => Promise<Owner>) {
  const env = environment()
  describe("agent GitHub code connection", () => {
    it("verifies write access, stores the token encrypted for use by this exact repository and revokes predictably", async () => {
      const app = await client(env, await login())
      const github = fakeGithub()
      const logs = vi.spyOn(console, "log").mockImplementation(() => {})
      try {
        const connected = await app.connect()
        expect(connected.status).toBe(200)
        const saved = await app.saved()
        expect(await connected.json()).toEqual(saved)
        expect(saved.connection).toEqual({ login: "fixture", resource: "example/project", verifiedAt: expect.any(Number) })
        expect(JSON.stringify(saved)).not.toContain(token)
        await assertEncrypted(env, app.owner, token)
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(token)
        expect(await readGitHubCredential(app.settings, otherRepository)).toBeUndefined()
        const check = await app.check(saved.revision)
        expect(check.status).toBe(200)
        expect(await check.json()).toEqual({ revision: saved.revision, accessible: true, write: true })
        expect(github.calls.every(call => call.includes("https://api.github.com/"))).toBe(true)

        github.push = false
        const metadataOnly = await app.connect(saved.revision, second)
        expect(metadataOnly.status).toBe(424)
        expect(await metadataOnly.text()).not.toContain(token)
        expect(await app.saved()).toEqual(saved)
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(token)
        github.push = true
        github.login = "another"
        const changed = await (await app.connect(saved.revision, second)).json<GithubCodeConnection>()
        expect(changed.connection?.login).toBe("another")
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(second)
        await assertEncrypted(env, app.owner, second)
        expect((await app.remove(saved.revision)).status).toBe(409)
        expect((await app.check(saved.revision)).status).toBe(409)
        expect((await app.check(changed.revision)).status).toBe(200)

        github.failure = 401
        expect((await app.check(changed.revision)).status).toBe(422)
        github.failure = 0
        github.beforeReply = async () => { await revokeAuthBinding(env, app.owner, app.owner.sessionID) }
        expect((await app.check(changed.revision)).status).toBe(409)
        github.beforeReply = async () => {}
        expect(JSON.stringify(logs.mock.calls)).not.toMatch(/github_pat_|example\/project/)
      } finally {
        logs.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it("toggles review evidence comments only for the owner and resets them on replacement", async () => {
      const app = await client(env, await login())
      fakeGithub()
      try {
        const connected = await (await app.connect()).json<GithubCodeConnection>()
        expect(connected.reviewEvidence).toBe(false)
        const enabledResponse = await app.toggle(connected.revision, true)
        expect(enabledResponse.status).toBe(200)
        const enabled = await enabledResponse.json<GithubCodeConnection>()
        expect(enabled.reviewEvidence).toBe(true)
        expect(enabled.revision).not.toBe(connected.revision)
        expect(enabled.connection).toEqual(connected.connection)
        expect((await app.toggle(connected.revision, false)).status).toBe(409)
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(token)
        const replacedResponse = await app.connect(enabled.revision, second)
        expect(replacedResponse.status).toBe(200)
        const replaced = await replacedResponse.json<GithubCodeConnection>()
        expect(replaced.reviewEvidence).toBe(false)
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(second)
        const disabledResponse = await app.toggle(replaced.revision, true)
        expect(disabledResponse.status).toBe(200)
        const disabled = await disabledResponse.json<GithubCodeConnection>()
        const removed = await app.remove(disabled.revision)
        expect(removed.status).toBe(200)
        expect(await removed.json()).toMatchObject({ connection: null, reviewEvidence: false })
      } finally { vi.unstubAllGlobals() }
    })

    it("rejects invalid review evidence policy mutations without changing the connection", async () => {
      const app = await client(env, await login())
      fakeGithub()
      try {
        const connected = await (await app.connect()).json<GithubCodeConnection>()
        for (const body of [
          { expectedRevision: connected.revision },
          { expectedRevision: connected.revision, reviewEvidence: "yes" },
          { expectedRevision: connected.revision, reviewEvidence: true, extra: true },
          { expectedRevision: "invalid", reviewEvidence: true },
        ]) {
          expect((await app.call(app.view, path, body, "PATCH")).status).toBe(400)
        }
        expect((await app.saved()).reviewEvidence).toBe(false)
      } finally { vi.unstubAllGlobals() }
    })

    it("disconnects atomically and refuses stale or replayed operations", async () => {
      const app = await client(env, await login())
      fakeGithub()
      try {
        const connected = await (await app.connect()).json<GithubCodeConnection>()
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(token)
        const removed = await app.remove(connected.revision)
        expect(removed.status).toBe(200)
        expect(await removed.json()).toMatchObject({ connection: null })
        expect((await app.saved()).connection).toBeNull()
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBeUndefined()
        expect((await app.check(connected.revision)).status).toBe(409)
        expect((await app.remove(connected.revision)).status).toBe(409)
        expect((await app.connect()).status).toBe(409)
        expect((await app.connect(initial.expectedRevision, second)).status).toBe(409)
        const fresh = await app.connect((await app.saved()).revision, second)
        expect(fresh.status).toBe(200)
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(second)
      } finally { vi.unstubAllGlobals() }
    })

    it("isolates agents in one workspace and never falls back to global metadata or other-agent credentials", async () => {
      const app = await client(env, await login())
      const sibling: AgentRef = { tenantID: app.owner.tenantID, agentID: "sibling_" + crypto.randomUUID().slice(0, 8) }
      fakeGithub()
      try {
        await putGithubCodeCredential(env, sibling, repositoryURL, second)
        const connected = await (await app.connect()).json<GithubCodeConnection>()
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(token)
        const siblingSettings = env.SETTINGS.getByName(agentSettingsName(sibling))
        expect(await readGitHubCredential(siblingSettings, repositoryURL)).toBe(second)
        expect(await readGitHubCredential(siblingSettings, otherRepository)).toBeUndefined()
        expect(await readGitHubCredential(env.SETTINGS.getByName("global"), repositoryURL)).toBeUndefined()

        const siblingRecord = await runInDurableObject(siblingSettings, (_, state) => state.storage.get("github:code")) as { revision: string }
        expect((await siblingSettings.fetch("https://settings/github/code", {
          method: "POST", body: JSON.stringify({ expectedRevision: siblingRecord.revision, action: "delete" }),
        })).status).toBe(200)
        expect(await readGitHubCredential(siblingSettings, repositoryURL)).toBeUndefined()
        expect(await readGitHubCredential(app.settings, repositoryURL)).toBe(token)
        expect((await app.saved()).revision).toBe(connected.revision)
        expect((await app.check(connected.revision)).status).toBe(200)

        expect((await app.call({ ...app.view, csrfToken: "" }, path, { ...initial, repository, token }, "PUT")).status).toBe(403)
        for (const fields of [{ token: "ghp_" + "x".repeat(50) }, { agentID: "other" }, { repository: "https://github.com@else.invalid/owner/repo" }]) {
          expect((await app.call(app.view, path, { ...initial, repository, token, ...fields }, "PUT")).status).toBe(400)
        }
      } finally { vi.unstubAllGlobals() }
    })
  })
}
