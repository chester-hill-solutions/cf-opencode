import { registerBoundStops } from "./helpers/repository-stop"
import { registerPortabilityTest } from "./helpers/objective-portability"
import { registerDispatchRecovery } from "./helpers/dispatch-recovery"
import { registerRecentRequests } from "./helpers/my-recent-requests"
import { registerObjectiveTests } from "./helpers/objective-record"
import { applyMigration } from "./helpers/tenancy-schema"
import { applyQuotaMigrations, seedTestTenantQuota } from "./helpers/quota-schema"
import { BROWSER_QUESTIONS_HEADER } from "../src/questions"
import { registerGithubTests } from "./helpers/agent-github"
import { registerMiddlewareTests } from "./helpers/request-middleware"
import { exerciseTeam } from "./helpers/workspace-team"
import { exerciseSwitch } from "./helpers/agent-switch"
import { beforeAll, describe, expect, it } from "vitest"
import { ProviderFixture } from "./helpers/agent-providers"
import { providerAccountKey } from "../src/agent-provider-store"
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test"
import { readSetCookiesFromHeaders } from "@chester-hill-solutions/auth/cookies"
// @ts-expect-error SQL text asset applied by the test harness
import tenancyMigration from "../migrations/0001_tenancy.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import { SESSION_ABSOLUTE_SECONDS, SESSION_COOKIE_NAME, SESSION_IDLE_SECONDS, createAuth } from "../src/auth"
import {
  authenticateRequest,
  ensureSessionBinding,
  readAuthBinding,
  revokeAuthBinding,
  sessionCSRFToken,
  sessionWindowIssue,
  withSessionCookies,
  writeAuthBinding,
  type AuthBinding,
} from "../src/auth-session"
import { authRoute } from "../src/auth-routes"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER, type AgentPreferences } from "../src/agent-preferences"
import worker from "../src/index"
import { issueTestTenantKey } from "./helpers/tenant-api-key"
import type { Env } from "../src/env"
import { agentKeyPrefix, conversationKey } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER, WORKSPACE_GITHUB_CI_PATH } from "../src/workspace-github-ci"

const AUTH_SECRET = "auth-foundation-test-secret-0123456789abcdef"
const ORIGIN = "https://app.test"
const PASSWORD = "correct-horse-battery-staple"

/** The worker env plus the secret a deployment supplies as a binding. */
function authEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    APP_ORIGIN: ORIGIN,
    EMAIL_FROM: "no-reply@test.invalid",
    EMAIL_FROM_NAME: "Aboiteau Test",
    ...overrides,
  } as unknown as Env
}

function d1(): D1Database {
  return env.TENANCY as unknown as D1Database
}

beforeAll(async () => {
  await applyMigration(d1(), tenancyMigration)
  // Seed the pre-auth tenancy rows so the 0002 rebuild has real children to
  // preserve (D1 always enforces foreign keys; a plain DROP would cascade).
  await d1()
    .prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES ('legacy', 'T0LEGACY', 'Legacy', 100)")
    .run()
  await d1()
    .prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('legacy-agent', 'legacy', 'Legacy agent', 101)")
    .run()
  await d1()
    .prepare("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES ('T0LEGACY', 'C-LEGACY', 'legacy-agent', 102)")
    .run()
  await applyMigration(d1(), authMigration)
  await applyQuotaMigrations(d1())
})

interface SignedIn {
  email: string
  userID: string
  sessionID: string
  cookie: string
  headers: Headers
}

function cookieHeader(headers: Headers): string {
  return readSetCookiesFromHeaders(headers)
    .map((cookie) => cookie.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")
}

async function signUp(email: string): Promise<SignedIn> {
  const auth = createAuth(authEnv())
  const created = (await auth.api.signUpEmail({
    body: { email, password: PASSWORD, name: "Auth Test" },
    returnHeaders: true,
  })) as unknown as { headers: Headers; response: { user: { id: string } } }
  // AUTH-2 makes sign-up pending verification with no session. This file
  // tests sessions, binding and CSRF, so the address is marked verified
  // directly; the verification flow has its own file (auth-signup.test.ts).
  await d1().prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?1').bind(created.response.user.id).run()
  return signIn(email, auth)
}

async function signIn(email: string, auth = createAuth(authEnv())): Promise<SignedIn> {
  const result = (await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    returnHeaders: true,
  })) as unknown as { headers: Headers; response: { user: { id: string } } }
  const cookie = cookieHeader(result.headers)
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
  if (!session?.session.id) throw new Error("sign-in produced no session")
  return { email, userID: result.response.user.id, sessionID: session.session.id, cookie, headers: result.headers }
}

let sequence = 0

async function provisionTenant(
  userID: string,
  slackTeamID?: string | null,
): Promise<{ tenantID: string; agentID: string; slackTeamID: string | null }> {
  const n = ++sequence
  const tenantID = `tenant-${n}`
  const agentID = `agent-${n}`
  const team = slackTeamID === undefined ? `T0AUTH${n}` : slackTeamID
  const now = Date.now()
  await d1()
    .prepare("INSERT INTO tenants (id, slack_team_id, name, created_at, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(tenantID, team, `Tenant ${n}`, now, userID)
    .run()
  await d1()
    .prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agentID, tenantID, `Agent ${n}`, now)
    .run()
  await seedTestTenantQuota(d1(), tenantID, now)
  return { tenantID, agentID, slackTeamID: team }
}

async function boundSession(): Promise<SignedIn & { tenantID: string; agentID: string; binding: AuthBinding }> {
  const signed = await signUp(`user-${++sequence}@test.invalid`)
  const { tenantID, agentID } = await provisionTenant(signed.userID)
  const binding = await ensureSessionBinding(authEnv(), { id: signed.sessionID, userId: signed.userID })
  if (!binding) throw new Error("session was not bound")
  return { ...signed, tenantID, agentID, binding }
}

function request(cookie: string, init: { method?: string; path?: string; headers?: Record<string, string> } = {}): Request {
  const { path = "/api/models", method = "GET", headers } = init
  return new Request(ORIGIN + path, { method, headers: { cookie, ...headers } })
}

async function branchClient() {
  const owner = await boundSession()
  const key = conversationKey(owner, "work-" + crypto.randomUUID())
  const headers = { cookie: owner.cookie, origin: ORIGIN, "x-csrf-token": await sessionCSRFToken(AUTH_SECRET, owner.sessionID) }
  const call = (path: string, init?: RequestInit, overrides?: Partial<Env>) =>
    worker.fetch(new Request(ORIGIN + "/api/conversations" + path, { headers, ...init }), authEnv(overrides), createExecutionContext())
  const path = (name: string) => "/" + encodeURIComponent(name) + "/workspace/repository"
  const selection = { repository: "https://github.com/Example/Project", baseBranch: "release",
    workingBranch: "aboiteau/update", expectedBaseCommit: "c".repeat(40) }
  const write = { method: "PUT", body: JSON.stringify(selection) }
  const list = async () => (await call("")).json<{ conversations: Array<{ key: string }> }>()
  return { key, owner, path, call, write, selection, list }
}

registerMiddlewareTests(authEnv, boundSession)
registerGithubTests(authEnv, boundSession, signIn)
registerObjectiveTests(authEnv, boundSession, signIn)
registerDispatchRecovery(authEnv, boundSession, signIn)
registerRecentRequests(authEnv, boundSession, signIn)
registerPortabilityTest(authEnv, boundSession, signIn)
describe("prepared browser branches", () => {
  it("lists only acknowledged bindings for this verified agent and preserves identity across sessions and retries", async () => {
    const a = await branchClient()
    const b = await branchClient()
    const route = a.path(a.key)
    const sibling = conversationKey({ ...a.owner, agentID: "another" }, "work-sibling")
    expect((await a.call(a.path(sibling), a.write)).status).toBe(403)
    expect((await b.call(route, a.write)).status).toBe(403)
    expect((await b.call(route)).status).toBe(403)
    expect((await a.call(route, { ...a.write, headers: { cookie: a.owner.cookie, origin: ORIGIN } })).status).toBe(403)
    expect((await a.call(route, { ...a.write, body: JSON.stringify({ ...a.selection, expectedBaseCommit: "abc" }) })).status).toBe(400)
    expect(await (await a.call(route)).json()).toEqual({ workspaceRepository: null })
    expect(await a.list()).toEqual({ conversations: [] })
    const [first, second] = await Promise.all([a.call(route, a.write), a.call(route, a.write)])
    expect([first.status, second.status].sort()).toEqual([200, 201])
    const receipt = await first.json<{ workspaceRepository: { bindingID: string } }>()
    expect(receipt.workspaceRepository).toMatchObject({ status: "pending", baseCommit: null, expectedBaseCommit: a.selection.expectedBaseCommit })
    expect(await second.json()).toEqual(receipt)
    const conflict = { ...a.write, body: JSON.stringify({ ...a.selection, expectedBaseCommit: "a".repeat(40) }) }
    expect((await a.call(route, conflict)).status).toBe(409)
    const otherSession = await signIn(a.owner.email)
    await ensureSessionBinding(authEnv(), { id: otherSession.sessionID, userId: otherSession.userID })
    const reread = { headers: { cookie: otherSession.cookie } }
    expect(await (await a.call(route, reread)).json()).toEqual(receipt)
    const row = { key: a.key, lastSeenAt: expect.any(Number),
      branch: { bindingID: receipt.workspaceRepository.bindingID, workingBranch: a.selection.workingBranch } }
    expect(await (await a.call("", reread)).json()).toEqual({ conversations: [row] })
    expect(await b.list()).toEqual({ conversations: [] })
    const global = env.SETTINGS.getByName("tenant:default:agent:default")
    await global.fetch("https://settings/conversations", { method: "POST", body: JSON.stringify({ key: a.key }) })
    expect(await a.list()).toEqual({ conversations: [row] })
    expect(await (await global.fetch("https://settings/conversations")).json()).toEqual({
      conversations: [{ key: a.key, lastSeenAt: expect.any(Number) }],
    })
  })
  it("surfaces a failed index and repairs it on the same PUT without another selection or prompt", async () => {
    const a = await branchClient()
    const route = a.path(a.key)
    const broken = { getByName: (name: string) => name === "global"
      ? { fetch: async () => new Response(null, { status: 503 }) } : env.SETTINGS.getByName(name) } as unknown as Env["SETTINGS"]
    const failed = await a.call(route, a.write, { SETTINGS: broken })
    expect(failed.status).toBe(503)
    const stored = await (await a.call(route)).json()
    expect(stored).toMatchObject({ workspaceRepository: { status: "pending" } })
    expect(await a.list()).toEqual({ conversations: [] })
    const retry = await a.call(route, a.write)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual(stored)
    expect((await a.list()).conversations).toHaveLength(1)
    const turns = await a.call("/" + encodeURIComponent(a.key) + "/turns")
    expect(await turns.json()).toMatchObject({ turns: [], phase: "idle", queueDepth: 0 })
  })
})

async function preferencesClient() {
  const bound = await boundSession()
  const settings = env.SETTINGS.getByName(agentSettingsName(bound))
  const runtime = new ProviderFixture()
  const account = providerAccountKey(bound)
  await runtime.install(account)
  const headers = { cookie: bound.cookie, origin: ORIGIN, "x-csrf-token": await sessionCSRFToken(AUTH_SECRET, bound.sessionID) }
  const call = (init: RequestInit = {}) => worker.fetch(new Request(ORIGIN + AGENT_PREFERENCES_PATH, {
    headers, ...init,
  }), authEnv(), createExecutionContext())
  const read = async () => (await call()).json<AgentPreferences>()
  const put = (body: unknown) => call({ method: "PUT", body: JSON.stringify(body) })
  const configure = (body: unknown) => settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify(body) })
  const provider = (path: string, body?: object | "delete", sent = headers) => worker.fetch(new Request(ORIGIN + "/api/agent/" + path, {
    headers: sent, method: body === "delete" ? "DELETE" : body ? "POST" : "GET", body: body && body !== "delete" ? JSON.stringify(body) : undefined,
  }), authEnv(), createExecutionContext())
  return { bound, settings, call, read, put, configure, provider, account, runtime, headers }
}

const preferences = {
  workspaceRepo: "https://github.com/Test/Example.git", workspaceBranch: "release/v2",
  model: "opencode/deepseek-v4-pro", pollSeconds: 8, streaming: false, expectedVersion: 1,
}

describe("verified agent providers", () => {
  it("projects the live runtime chat catalogue and checks newly selected models at save time", async () => {
    const { provider, runtime, put, read, headers } = await preferencesClient()
    const stale = { ...headers, "x-aboiteau-session-id": "stale" }
    expect((await provider("models", undefined, stale)).status).toBe(401)
    const models = await provider("models")
    expect(models.headers.get("cache-control")).toContain("no-store")
    const text = await models.text()
    expect(text).toContain("novel/v2/model#high")
    expect(text).not.toMatch(/synthetic-secret|novel\/image/)
    expect((await put({ ...preferences, model: "novel/disabled" })).status).toBe(400)
    expect((await put({ ...preferences, model: "novel/v2/model#high" })).status).toBe(200)
    runtime.offline = true
    expect((await put({ ...preferences, expectedVersion: 2 })).status).toBe(503)
    expect((await put({ ...preferences, model: "novel/v2/model#high", expectedVersion: 2, pollSeconds: 7 })).status).toBe(200)
    expect((await read()).pollSeconds).toBe(7)
  })
  it("isolates credential writes, handles failed and stale replacements and restores from encrypted storage", async () => {
    const { provider, runtime, account, settings, headers, configure } = await preferencesClient()
    const other = await preferencesClient()
    const path = "integrations/novel/connect/key"
    const body = { key: "synthetic-secret" }
    await configure({ workspaceRepo: "https://github.com/test/should-not-clone" })
    expect((await provider(path, body, { ...headers, "x-csrf-token": "" })).status).toBe(403)
    expect((await provider(path, { ...body, url: "https://invalid.test" })).status).toBe(400)
    expect((await provider(path, body)).status).toBe(200)
    expect(runtime.configured).toMatchObject({ workspaceRepo: "" })
    expect(runtime.configured).not.toHaveProperty("githubToken")
    expect((await provider(path, body)).status).toBe(409)
    expect(await (await provider("integrations")).text()).not.toContain("synthetic-secret")
    expect(await (await other.provider("integrations")).text()).not.toContain("cred_1")
    expect(await (await settings.fetch("https://settings/agent-providers")).text()).not.toContain("synthetic-secret")
    runtime.failKey = true
    const failed = await provider(path, { ...body, replace: "cred_1" })
    expect(failed.status).toBe(503)
    expect(await failed.text()).not.toContain("synthetic-secret")
    const stub = env.CONVERSATION.getByName(account)
    expect((await stub.fetch("https://conversation/messages", { method: "POST", body: "{}" })).status).toBe(403)
    await expect(runInDurableObject(stub, (_, state) => state.abort())).rejects.toThrow(/abort/i)
    runtime.credentials = []
    await runtime.install(account)
    expect(await (await provider("integrations?refresh=1")).text()).toContain("cred_1")
    expect(runtime.credentials).toMatchObject([{ value: body }])
    runtime.failKey = false
    expect((await provider(path, { key: "new-value", replace: "cred_1" })).status).toBe(200)
    expect((await provider("integrations/novel/connections/cred_1", "delete")).status).toBe(409)
    expect((await provider("integrations/novel/connections/cred_3", "delete")).status).toBe(200)
    expect(await (await provider("integrations")).text()).not.toContain("cred_3")
    expect(runtime.credentials).toEqual([])
  })
  it("requires owner and CSRF through OAuth, and only replicates current access to an agent runtime", async () => {
    const { bound, provider, headers, settings } = await preferencesClient()
    const other = await preferencesClient()
    const path = "integrations/opencode/connect/oauth"
    const poll = path + "/att_1"
    expect((await provider(path, { methodID: "device", answer: { server: "http://localhost" } })).status).toBe(400)
    expect((await provider(path, { methodID: "device" })).status).toBe(200)
    expect((await provider(poll, "delete")).status).toBe(200)
    expect(await (await provider(poll, {})).json()).toEqual({ status: "expired" })
    expect((await provider(path, { methodID: "device" })).status).toBe(200)
    expect((await provider(poll, {}, { ...headers, "x-csrf-token": "" })).status).toBe(403)
    expect(await (await other.provider(poll, {})).json()).toEqual({ status: "expired" })
    const second = await signIn(bound.email)
    await ensureSessionBinding(authEnv(), { id: second.sessionID, userId: second.userID })
    const alternate = { cookie: second.cookie, origin: ORIGIN, "x-csrf-token": await sessionCSRFToken(AUTH_SECRET, second.sessionID) }
    expect(await (await provider(poll, {}, alternate)).json()).toEqual({ status: "expired" })
    expect(await (await provider(poll, {})).json()).toEqual({ status: "complete" })
    expect(await (await provider(poll, {})).json()).toEqual({ status: "complete" })
    expect(await (await provider(poll, {}, alternate)).json()).toEqual({ status: "expired" })
    expect(await (await provider("integrations")).text()).not.toMatch(/synthetic-|hidden@test/)
    expect(await (await settings.fetch("https://settings/get")).json()).toMatchObject({ version: 1 })
    const work = conversationKey(bound, "work-oauth")
    const workspace = new ProviderFixture()
    await workspace.install(work)
    const open = () => env.CONVERSATION.getByName(work).fetch("https://conversation/onboarding/models")
    expect((await open()).status).toBe(200)
    expect(workspace.credentials).toMatchObject([{ value: { access: "synthetic-access", refresh: "", expires: 0 } }])
    expect(JSON.stringify(workspace.credentials)).not.toMatch(/hidden@test|synthetic-refresh/)
    expect((await provider("integrations/opencode/connections/cred_login", "delete")).status).toBe(200)
    expect((await open()).status).toBe(200)
    expect(workspace.credentials).toEqual([])
    await d1().prepare('UPDATE "user" SET email_verified = 0 WHERE id = ?1').bind(bound.userID).run()
    expect((await provider("models")).status).toBe(403)
    expect((await provider(path, { methodID: "device" })).status).toBe(403)
  })
})

describe("browser agent preferences", () => {
  it("saves only the verified agent’s editable defaults and projects a private, credential-free response", async () => {
    const client = await preferencesClient()
    const other = await preferencesClient()
    const before = await other.read()
    const policy = { dailyBudgetUSD: 5, maxContainers: 3, permissions: { allow: [], ask: ["git *"], deny: ["rm *"] } }
    await client.configure(policy)
    const onboarding = { githubLogin: "private-login", completedAt: 123 }
    await client.settings.fetch("https://settings/onboarding", { method: "POST", body: JSON.stringify(onboarding) })
    const loaded = await client.call()
    expect(loaded.headers.get("cache-control")).toContain("no-store")
    expect(loaded.headers.get(PINNED_STARTS_HEADER)).toBe("1")
    const olderRuntime = await worker.fetch(request(client.bound.cookie, { path: AGENT_PREFERENCES_PATH }),
      authEnv({ WORKSPACE_PINNED_STARTS: undefined }), createExecutionContext())
    expect(olderRuntime.status).toBe(200)
    expect(olderRuntime.headers.has(PINNED_STARTS_HEADER)).toBe(false)
    const current = await loaded.json<AgentPreferences>()
    expect(current).not.toHaveProperty("onboarding")
    const { expectedVersion, ...values } = { ...preferences, expectedVersion: current.version }
    const saved = await client.put({ ...values, expectedVersion })
    expect(saved.status).toBe(200)
    expect(saved.headers.get("cache-control")).toBe("private, no-store")
    const result = { ...values, workspaceRepo: "https://github.com/test/example", ...policy, policyBounds: current.policyBounds, internet: current.internet, internetBounds: current.internetBounds, version: expectedVersion + 1 }
    expect(await saved.json()).toEqual(result)
    expect(await client.read()).toEqual(result)
    expect(await (await client.settings.fetch("https://settings/get")).json()).toMatchObject({ ...result, onboarding })
    expect(await other.read()).toEqual(before)
    const withoutRepo = await client.put({ ...preferences, expectedVersion: result.version, workspaceRepo: "" })
    expect(await withoutRepo.json()).toMatchObject({ workspaceRepo: "", version: result.version + 1 })
  })
  it("serializes competing edits and protects intervening operator updates", async () => {
    const client = await preferencesClient()
    const attempts = await Promise.all([client.put(preferences), client.put({ ...preferences, pollSeconds: 12 })])
    expect(attempts.map(response => response.status).sort()).toEqual([200, 409])
    const saved = await client.read()
    expect(saved.version).toBe(2)
    const retry = { ...preferences, pollSeconds: saved.pollSeconds, expectedVersion: saved.version }
    expect(await (await client.put(retry)).json()).toEqual(saved)
    await client.configure({ dailyBudgetUSD: 1 })
    expect((await client.put({ ...retry, streaming: true })).status).toBe(409)
    expect(await client.read()).toEqual({ ...saved, dailyBudgetUSD: 1, policyBounds: { ...saved.policyBounds, dailyBudgetUSD: 1 }, version: 3 })
  })

  it("rejects extra fields, invalid defaults and unbounded input without a write", async () => {
    const client = await preferencesClient()
    const before = await client.read()
    const changes = [
      { dailyBudgetUSD: 0 }, { permissions: {} }, { maxContainers: 10 }, { agentID: "other" }, { onboarding: {} },
      { workspaceRepo: "https://user:credential@github.com/org/private" }, { workspaceRepo: "https://elsewhere.invalid/a/b" },
      { workspaceBranch: "branch/../other" }, { model: "unlisted/private" }, { pollSeconds: 1 }, { streaming: null },
      { expectedVersion: undefined }, { expectedVersion: "1" }, { workspaceRepo: "x".repeat(5000) },
    ]
    const responses = await Promise.all(changes.map(change => client.put({ ...preferences, ...change })))
    for (const response of responses) expect(response.status).toBe(400)
    expect(await responses[5]?.json()).toMatchObject({ field: "workspaceRepo" })
    expect(await client.read()).toEqual(before)
  })

  it("requires an owner session and CSRF and refuses to disclose legacy credential URLs", async () => {
    const client = await preferencesClient()
    const headers = { cookie: client.bound.cookie, origin: ORIGIN }
    expect((await client.call({ method: "PUT", headers, body: JSON.stringify(preferences) })).status).toBe(403)
    expect((await client.call({ headers: {} })).status).toBe(401)
    expect((await client.call({ headers: { authorization: "Bearer test-token" } })).status).toBe(404)
    expect((await client.call({ method: "POST" })).status).toBe(403)
    expect((await client.read()).version).toBe(1)
    await client.configure({ workspaceRepo: "https://user:private-value@github.com/org/repo" })
    const withheld = await client.call()
    expect(withheld.status).toBe(503)
    expect(await withheld.text()).not.toContain("private-value")
    await d1().prepare('UPDATE "user" SET email_verified = 0 WHERE id = ?1').bind(client.bound.userID).run()
    expect((await client.call()).status).toBe(403)
    expect((await client.put(preferences)).status).toBe(403)
  })
})

describe("AUTH-1 foundation", () => {
  it("applies 0001 and 0002 and makes tenants.slack_team_id nullable", async () => {
    const tables = await d1()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>()
    const names = tables.results.map((row) => row.name)
    for (const table of ["account", "agents", "channel_bindings", "session", "tenants", "user", "verification"]) {
      expect(names).toContain(table)
    }

    const shape = await d1()
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tenants'")
      .first<{ sql: string }>()
    expect(shape?.sql).toContain("owner_user_id")
    expect(shape?.sql).not.toMatch(/slack_team_id\s+TEXT\s+NOT NULL/i)

    // Every pre-auth row and binding survived the rebuild.
    expect(await d1().prepare("SELECT slack_team_id FROM tenants WHERE id = 'legacy'").first())
      .toMatchObject({ slack_team_id: "T0LEGACY" })
    expect(await d1().prepare("SELECT tenant_id FROM agents WHERE id = 'legacy-agent'").first())
      .toMatchObject({ tenant_id: "legacy" })
    expect(await d1().prepare("SELECT agent_id FROM channel_bindings WHERE channel_id = 'C-LEGACY'").first())
      .toMatchObject({ agent_id: "legacy-agent" })
    const indexes = (await d1().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tenants'").all<{ name: string }>())
      .results.map((row) => row.name)
    expect(indexes).toContain("tenants_slack_team_id")
    expect(indexes).toContain("tenants_owner_user_id")

    // A row with no Slack team proves the constraint is gone, not just renamed.
    await d1()
      .prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES ('nullable-tenant', NULL, 'No Slack', 1)")
      .run()
    const row = await d1()
      .prepare("SELECT slack_team_id FROM tenants WHERE id = 'nullable-tenant'")
      .first<{ slack_team_id: string | null }>()
    expect(row?.slack_team_id).toBeNull()
  })

  it("signs up and signs in with email + password and captures hardened cookie attributes", async () => {
    const signed = await signUp(`cookie-${++sequence}@test.invalid`)
    const cookies = readSetCookiesFromHeaders(signed.headers)
    const sessionCookie = cookies.find((cookie) => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))
    expect(sessionCookie).toBeDefined()
    expect(sessionCookie).toMatch(/HttpOnly/i)
    expect(sessionCookie).toMatch(/Secure/i)
    expect(sessionCookie).toMatch(/SameSite=Lax/i)
    expect(sessionCookie).toMatch(/Path=\//)
    expect(sessionCookie).not.toMatch(/Domain=/i)
    // The idle window is the cookie lifetime; 8h is the absolute cap.
    expect(sessionCookie).toContain(`Max-Age=${SESSION_IDLE_SECONDS}`)

    const again = await signIn(signed.email)
    expect(again.userID).toBe(signed.userID)
    expect(again.cookie).toContain(`${SESSION_COOKIE_NAME}=`)
  })

  it("binds a session to the tenant default agent, rejects another tenant and a revoked binding", async () => {
    const bound = await boundSession()
    expect(bound.binding).toMatchObject({
      sessionID: bound.sessionID,
      tenantID: bound.tenantID,
      agentID: bound.agentID,
      slackTeamID: expect.stringMatching(/^T0AUTH/),
      userID: bound.userID,
      revokedAt: null,
    })
    expect(await readAuthBinding(authEnv(), { tenantID: bound.tenantID, agentID: bound.agentID }, bound.sessionID))
      .toMatchObject({ tenantID: bound.tenantID })

    const accepted = await authenticateRequest(request(bound.cookie), authEnv(), { tenantID: bound.tenantID })
    expect(accepted.ok).toBe(true)
    if (accepted.ok) expect(accepted.actor.kind).toBe("session")

    const crossed = await authenticateRequest(request(bound.cookie), authEnv(), { tenantID: "tenant-someone-else" })
    expect(crossed.ok).toBe(false)
    if (!crossed.ok) expect(crossed.response.status).toBe(403)

    const revoked = await revokeAuthBinding(authEnv(), { tenantID: bound.tenantID, agentID: bound.agentID }, bound.sessionID)
    expect(revoked?.revokedAt).toEqual(expect.any(Number))
    const afterRevoke = await authenticateRequest(request(bound.cookie), authEnv())
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) {
      expect(afterRevoke.response.status).toBe(401)
      expect(await afterRevoke.response.json()).toMatchObject({ error: "session revoked" })
    }
  })

  it("refuses a binding whose user is not the session user", async () => {
    const bound = await boundSession()
    const rewritten = await writeAuthBinding(authEnv(), {
      sessionID: bound.sessionID,
      tenantID: bound.tenantID,
      agentID: bound.agentID,
      userID: "another-user",
    })
    expect(rewritten?.userID).toBe("another-user")
    const outcome = await authenticateRequest(request(bound.cookie), authEnv())
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.response.status).toBe(403)
  })

  it("keeps bearer auth and sets no cookie", async () => {
    const bearer = await authenticateRequest(
      new Request(`${ORIGIN}/api/models`, { headers: { authorization: "Bearer test-token" } }),
      authEnv(),
    )
    expect(bearer.ok).toBe(true)
    if (bearer.ok) {
      expect(bearer.actor).toEqual({ kind: "operator" })
      const response = withSessionCookies(new Response("ok"), bearer.actor)
      expect(response.headers.get("set-cookie")).toBeNull()
    }

    const wrong = await authenticateRequest(
      new Request(`${ORIGIN}/api/models`, { headers: { authorization: "Bearer not-the-token" } }),
      authEnv(),
    )
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.response.status).toBe(401)

    // An explicit (even invalid) bearer never falls back to a browser cookie.
    const confused = await authenticateRequest(
      request((await boundSession()).cookie, { headers: { authorization: "Bearer not-the-token" } }),
      authEnv(),
    )
    expect(confused.ok).toBe(false)
  })

  it("requires a trusted origin and a session-derived CSRF token on non-GET", async () => {
    const bound = await boundSession()
    const token = await sessionCSRFToken(AUTH_SECRET, bound.sessionID)
    const post = (headers: Record<string, string>) => request(bound.cookie, { method: "POST", headers })

    expect((await authenticateRequest(post({}), authEnv())).ok).toBe(false)
    expect((await authenticateRequest(post({ origin: ORIGIN }), authEnv())).ok).toBe(false)
    expect((await authenticateRequest(post({ origin: "https://evil.test", "x-csrf-token": token }), authEnv())).ok).toBe(false)
    expect((await authenticateRequest(post({ origin: ORIGIN, "x-csrf-token": "wrong" }), authEnv())).ok).toBe(false)

    const accepted = await authenticateRequest(post({ origin: ORIGIN, "x-csrf-token": token }), authEnv())
    expect(accepted.ok).toBe(true)

    const secondOrigin = await authenticateRequest(
      post({ origin: "https://second.test", "x-csrf-token": token }),
      authEnv({ APP_TRUSTED_ORIGINS: "https://second.test" }),
    )
    expect(secondOrigin.ok).toBe(true)

    // GET reads need no CSRF token.
    expect((await authenticateRequest(request(bound.cookie), authEnv())).ok).toBe(true)
  })

  it("routes Work questions and turn actions through cookie, CSRF, and tenant authorization", async () => {
    const bound = await boundSession()
    const key = conversationKey({ tenantID: bound.tenantID, agentID: bound.agentID }, "work")
    const forwarded: Array<{ key: string; path: string; method?: string; body?: string; access?: string | null }> = []
    const calls: Promise<unknown>[] = []
    const testEnv = authEnv({
      CONVERSATION: {
        getByName(conversationKey: string) {
          return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const path = String(input)
            forwarded.push({ access: new Headers(init?.headers).get(BROWSER_QUESTIONS_HEADER), key: conversationKey, path: new URL(path).pathname, method: init?.method, body: init?.body as string | undefined })
            return Response.json({ ok: true, path: new URL(path).pathname })
          } }
        },
      } as unknown as Env["CONVERSATION"],
    })
    const ctx = { waitUntil(promise: Promise<unknown>) { calls.push(promise) } } as unknown as ExecutionContext
    const csrfToken = await sessionCSRFToken(AUTH_SECRET, bound.sessionID)
    const send = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, {
      ...init,
      headers: { cookie: bound.cookie, ...(init.headers as Record<string, string> | undefined) },
    }), testEnv, ctx)

    const questionsPath = `/api/conversations/${encodeURIComponent(key)}/questions`
    const questions = await send(questionsPath, { headers: { [BROWSER_QUESTIONS_HEADER]: "work" } })
    expect(questions.status).toBe(200)
    expect(await questions.json()).toMatchObject({ path: "/questions" })

    const answerPath = `${questionsPath}/permission%2F1`
    const missingCSRF = await send(answerPath, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ turnID: "turn_1", decision: "once" }) })
    expect(missingCSRF.status).toBe(403)
    const answer = await send(answerPath, { method: "POST", headers: { origin: ORIGIN, "x-csrf-token": csrfToken }, body: JSON.stringify({ turnID: "turn_1", decision: "once" }) })
    expect(answer.status).toBe(200)

    const cancelPath = `/api/conversations/${encodeURIComponent(key)}/turns/turn_1/cancel`
    const cancel = await send(cancelPath, { method: "POST", headers: { origin: ORIGIN, "x-csrf-token": csrfToken }, body: "{}" })
    expect(cancel.status).toBe(200)

    const crossed = await send(`/api/conversations/${encodeURIComponent(conversationKey({ tenantID: "tenant-other", agentID: "agent-other" }, "work"))}/questions`)
    expect(crossed.status).toBe(403)
    const branch = conversationKey(bound, "branch:delegated")
    expect((await send(`/api/conversations/${encodeURIComponent(branch)}/questions`)).status).toBe(403)
    expect(forwarded).toEqual([
      { key, path: "/questions", access: "manager", method: undefined, body: undefined },
      { key, path: "/questions/permission%2F1", access: "manager", method: "POST", body: JSON.stringify({ turnID: "turn_1", decision: "once" }) },
      { key, path: "/turns/turn_1/cancel", access: null, method: "POST", body: "{}" },
    ])
    const deniedOperator = await worker.fetch(new Request(`${ORIGIN}${questionsPath}`, { headers: { authorization: "Bearer test-token", [BROWSER_QUESTIONS_HEADER]: "manager" } }), testEnv, ctx)
    expect(deniedOperator.status).toBe(403); expect(await deniedOperator.json()).toMatchObject({ code: "operator_token_not_allowed" })
    const tenantKey = await issueTestTenantKey(env, { kind: "tenant", tenantID: bound.tenantID, agentID: null, slackTeamID: null, channelID: null }, ["conversations:read"], "foundation read")
    const bearerRead = await worker.fetch(new Request(`${ORIGIN}${questionsPath}`, { headers: { authorization: `Bearer ${tenantKey}`, [BROWSER_QUESTIONS_HEADER]: "manager" } }), testEnv, ctx)
    expect(bearerRead.status).toBe(200); expect(forwarded.at(-1)).toMatchObject({ key, path: "/questions", access: null })
    expect((await worker.fetch(new Request(`${ORIGIN}${questionsPath}`, { headers: { authorization: "Bearer mcp-tool-token" } }), testEnv, ctx)).status).toBe(401)
    expect((await worker.fetch(new Request(`${ORIGIN}${questionsPath}`), testEnv, ctx)).status).toBe(401)
    await Promise.all(calls)
  })

  it("authorizes exact Work GitHub CI refresh with session CSRF and blocks tenant/header spoofing", async () => {
    const bound = await boundSession()
    const key = conversationKey({ tenantID: bound.tenantID, agentID: bound.agentID }, "work")
    const forwarded: Array<{ key: string; path: string; search: string; authority: string | null }> = []
    let providerCalls = 0
    const testEnv = authEnv({
      CONVERSATION: {
        getByName(conversationKey: string) {
          return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const target = new URL(String(input))
            forwarded.push({ key: conversationKey, path: target.pathname, search: target.search,
              authority: new Headers(init?.headers).get(WORKSPACE_GITHUB_CI_AUTHORITY_HEADER) })
            return new Response("workspace repository is not bound", { status: 409 })
          } }
        },
      } as unknown as Env["CONVERSATION"],
    })
    const ctx = { waitUntil() {} } as unknown as ExecutionContext
    const csrfToken = await sessionCSRFToken(AUTH_SECRET, bound.sessionID)
    const search = new URLSearchParams({ bindingID: "22222222-2222-4222-8222-222222222222", base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40) })
    const path = `/api/conversations/${encodeURIComponent(key)}${WORKSPACE_GITHUB_CI_PATH}?${search}`
    const send = (route: string, headers: Record<string, string> = {}) => worker.fetch(new Request(`${ORIGIN}${route}`, {
      method: "POST", headers: { cookie: bound.cookie, ...headers },
    }), testEnv, ctx)

    const acceptedRoute = await send(path, { origin: ORIGIN, "x-csrf-token": csrfToken,
      [WORKSPACE_GITHUB_CI_AUTHORITY_HEADER]: "1" })
    expect(acceptedRoute.status).toBe(409)
    expect(forwarded).toEqual([{ key, path: WORKSPACE_GITHUB_CI_PATH, search: `?${search}`, authority: "1" }])
    expect(providerCalls).toBe(0)

    const missingCSRF = await send(path, { origin: ORIGIN, [WORKSPACE_GITHUB_CI_AUTHORITY_HEADER]: "1" })
    expect(missingCSRF.status).toBe(403)
    const otherTenant = conversationKey({ tenantID: "tenant-not-owned", agentID: "agent-not-owned" }, "work")
    const wrongTenant = await send(`/api/conversations/${encodeURIComponent(otherTenant)}${WORKSPACE_GITHUB_CI_PATH}?${search}`,
      { origin: ORIGIN, "x-csrf-token": csrfToken, [WORKSPACE_GITHUB_CI_AUTHORITY_HEADER]: "1" })
    expect(wrongTenant.status).toBe(403)
    const anonymous = await worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST",
      headers: { origin: ORIGIN, "x-csrf-token": csrfToken, [WORKSPACE_GITHUB_CI_AUTHORITY_HEADER]: "1" } }), testEnv, ctx)
    expect(anonymous.status).toBe(401)
    expect(forwarded).toHaveLength(1)
    expect(providerCalls).toBe(0)
  })

  it("fences signed-in Work reads and writes to its verified default agent and refuses the operator token on conversations", async () => {
    const bound = await boundSession()
    const owned = { tenantID: bound.tenantID, agentID: bound.agentID }
    const key = conversationKey(owned, "owned-work"), legacy = `legacy-${crypto.randomUUID()}`
    const sibling = conversationKey({ ...owned, agentID: "different-agent" }, "own-tenant")
    const stranger = conversationKey({ tenantID: "other-tenant", agentID: "agent-other" }, "unrelated")
    const registry = [legacy, key, sibling, stranger].map(key => ({ key, lastSeenAt: 11 }))
    const lookups: string[] = [], registries: string[] = [], usage: string[] = []
    const testEnv = authEnv({
      CONVERSATION: {
        getByName(name: string) { lookups.push(name); return { fetch: async () => Response.json({ key: name }) } },
      } as unknown as Env["CONVERSATION"],
      SETTINGS: {
        getByName(name: string) { return { async fetch(input: Request | string | URL, init?: RequestInit) {
          const url = new URL(input instanceof Request ? input.url : String(input))
          if (name === "global" && url.pathname === "/conversations" && init?.method === "GET") {
            registries.push(url.searchParams.get("agentPrefix") ?? "unscoped")
            return Response.json({ conversations: registry })
          }
          if (url.pathname === "/usage/today") { usage.push(name); return Response.json({ calls: 2 }) }
          if (url.pathname === "/get") return Response.json({ dailyBudgetUSD: name === "global" ? 900 : 4 })
          return env.SETTINGS.getByName(name).fetch(input, init)
        } } },
      } as unknown as Env["SETTINGS"],
    })
    const ctx = { waitUntil() {} } as unknown as ExecutionContext
    const csrf = await sessionCSRFToken(AUTH_SECRET, bound.sessionID)
    const send = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, {
      ...init, headers: { cookie: bound.cookie, origin: ORIGIN, "x-csrf-token": csrf, ...(init.headers as Record<string, string> | undefined) },
    }), testEnv, ctx)
    const conversation = (name: string) => `/api/conversations/${encodeURIComponent(name)}`
    expect(await (await send(conversation(key))).json()).toEqual({ key })
    const protectedPaths = [conversation(legacy), conversation(sibling), conversation(stranger), `${conversation(key)}/debug/providers`,
      "/api/settings", "/api/metrics", "/api/leases", "/api/onboarding/status"]
    for (const path of protectedPaths) expect((await send(path)).status).toBe(403)
    expect((await send(`${conversation(legacy)}/messages`, { method: "POST", body: JSON.stringify({ text: "Test" }) })).status).toBe(403)
    expect(lookups).toEqual([key])
    expect(await (await send("/api/conversations")).json()).toEqual({ conversations: [registry[1]] })
    expect(registries).toEqual([agentKeyPrefix(owned)])
    expect(await (await send("/api/usage")).json()).toMatchObject({ calls: 2, budgetUSD: 4, limits: { containers: { agent: { limit: 10 } } } })
    expect(usage).toEqual([agentSettingsName(owned)])

    const write = await send(`${conversation(key)}/messages`, { method: "POST", body: JSON.stringify({ text: "Test", nativeCheckGrant: {} }) })
    expect(write.status).toBe(403)
    const work = await send(`${conversation(key)}/messages`, { method: "POST", body: JSON.stringify({ text: "Ordinary owned Work" }) })
    expect(await work.json()).toEqual({ key })
    const operatorHeaders = { authorization: "Bearer test-token" }
    const deniedOperator = await send(conversation(legacy), { headers: operatorHeaders }); expect(deniedOperator.status).toBe(403)
    expect(await deniedOperator.json()).toMatchObject({ code: "operator_token_not_allowed" })
    for (const path of ["/api/conversations", "/api/usage"]) {
      const refused = await send(path, { headers: operatorHeaders })
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({ code: "operator_token_not_allowed" })
    }

    await d1().prepare('UPDATE "user" SET email_verified = 0 WHERE id = ?1').bind(bound.userID).run()
    expect((await send(conversation(key))).status).toBe(403)
    expect((await send("/api/conversations")).status).toBe(403)
  })

  it("enforces the 8h absolute and 30m idle windows", () => {
    expect(SESSION_ABSOLUTE_SECONDS).toBe(8 * 60 * 60)
    expect(SESSION_IDLE_SECONDS).toBe(30 * 60)
    const now = Date.now()
    expect(sessionWindowIssue({ createdAt: now - 60_000, updatedAt: now - 60_000, expiresAt: now + 60_000 }, now)).toBeUndefined()
    expect(sessionWindowIssue({ createdAt: now - 9 * 60 * 60 * 1000, updatedAt: now, expiresAt: now + 60_000 }, now)).toBe("absolute")
    expect(sessionWindowIssue({ createdAt: now - 60_000, updatedAt: now - 31 * 60 * 1000, expiresAt: now + 60_000 }, now)).toBe("idle")
    expect(sessionWindowIssue({ createdAt: now - 60_000, updatedAt: now, expiresAt: now - 1 }, now)).toBe("expired")
  })

  it("rejects a session past its 8h absolute cap even after Better Auth refreshed it", async () => {
    const bound = await boundSession()
    const nineHoursAgo = Date.now() - 9 * 60 * 60 * 1000
    await d1()
      .prepare("UPDATE session SET created_at = ?1 WHERE id = ?2")
      .bind(nineHoursAgo, bound.sessionID)
      .run()
    const outcome = await authenticateRequest(request(bound.cookie), authEnv())
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.response.status).toBe(401)
      expect(await outcome.response.json()).toMatchObject({ error: "session absolute" })
    }
  })

  it("dispatches email auth through the fixed route and binds the signed-in session", async () => {
    const signed = await signUp(`route-${++sequence}@test.invalid`)
    const { tenantID, agentID } = await provisionTenant(signed.userID)
    const response = await authRoute(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: signed.email, password: PASSWORD, callbackURL: "https://evil.test/steal" }),
      }),
      authEnv(),
    )
    expect(response).toBeDefined()
    expect(response?.status).toBe(200)
    expect(response?.headers.get("location") ?? "").not.toContain("evil.test")
    const cookie = cookieHeader(response?.headers ?? new Headers())
    expect(cookie).toContain(`${SESSION_COOKIE_NAME}=`)

    const session = await createAuth(authEnv()).api.getSession({ headers: new Headers({ cookie }) })
    if (!session?.session.id) throw new Error("route sign-in produced no session")
    const binding = await readAuthBinding(authEnv(), { tenantID, agentID }, session.session.id)
    expect(binding).toMatchObject({ tenantID, agentID, userID: signed.userID, revokedAt: null })
  })

  it("keeps the Slack provider behind its stub and leaves other paths alone", async () => {
    expect(authRoute(new Request(`${ORIGIN}/api/models`), authEnv())).toBeUndefined()
    const slack = await authRoute(new Request(`${ORIGIN}/api/auth/slack/callback`), authEnv())
    expect(slack?.status).toBe(501)
  })
})

it("changes only the selected session, fences stale tabs and resumes personal access after revocation", async () => {
  const user = await signUp("agent-switch@test.invalid")
  const { tenantID, agentID } = await provisionTenant(user.userID, null)
  await ensureSessionBinding(authEnv(), { id: user.sessionID, userId: user.userID })
  await exerciseSwitch(authEnv(), user, await signIn(user.email), { tenantID, agentID })
})

it("accepts an email-bound workspace invitation without Slack and fences role changes", async () => {
  async function actor(email: string) {
    const user = await signUp(email)
    const { tenantID, agentID } = await provisionTenant(user.userID, null)
    await ensureSessionBinding(authEnv(), { id: user.sessionID, userId: user.userID })
    return { user, target: { tenantID, agentID } }
  }
  await exerciseTeam(authEnv(), await actor("owner@team.invalid"), await actor("member@team.invalid"))
})
registerBoundStops(authEnv, boundSession)
