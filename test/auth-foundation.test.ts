import { beforeAll, describe, expect, it } from "vitest"
import { env } from "cloudflare:test"
import { readSetCookiesFromHeaders } from "@chester-hill-solutions/auth/cookies"
// @ts-expect-error SQL text asset applied by the test harness
import tenancyMigration from "../migrations/0001_tenancy.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import {
  SESSION_ABSOLUTE_SECONDS,
  SESSION_COOKIE_NAME,
  SESSION_IDLE_SECONDS,
  createAuth,
} from "../src/auth"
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
import worker from "../src/index"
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

function statements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--") && !line.trimStart().startsWith("PRAGMA"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean)
}

async function applyMigration(sql: string): Promise<void> {
  for (const statement of statements(sql)) await d1().prepare(statement).run()
}

beforeAll(async () => {
  await applyMigration(tenancyMigration as string)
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
  await applyMigration(authMigration as string)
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
  const result = (await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    returnHeaders: true,
  })) as unknown as { headers: Headers; response: { user: { id: string } } }
  const cookie = cookieHeader(result.headers)
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
  if (!session?.session.id) throw new Error("sign-up produced no session")
  return { email, userID: result.response.user.id, sessionID: session.session.id, cookie, headers: result.headers }
}

async function signIn(email: string): Promise<SignedIn> {
  const auth = createAuth(authEnv())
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
  return new Request(`${ORIGIN}${init.path ?? "/api/models"}`, {
    method: init.method ?? "GET",
    headers: { cookie, ...init.headers },
  })
}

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
      expect(bearer.actor).toMatchObject({ kind: "bearer", token: "api" })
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
    const forwarded: Array<{ key: string; path: string; method?: string; body?: string }> = []
    const calls: Promise<unknown>[] = []
    const testEnv = authEnv({
      CONVERSATION: {
        getByName(conversationKey: string) {
          return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const path = String(input)
            forwarded.push({ key: conversationKey, path: new URL(path).pathname, method: init?.method, body: init?.body as string | undefined })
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
    const questions = await send(questionsPath)
    expect(questions.status).toBe(200)
    expect(await questions.json()).toMatchObject({ path: "/questions" })

    const answerPath = `${questionsPath}/permission%2F1`
    const missingCSRF = await send(answerPath, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ decision: "once" }) })
    expect(missingCSRF.status).toBe(403)
    const answer = await send(answerPath, { method: "POST", headers: { origin: ORIGIN, "x-csrf-token": csrfToken }, body: JSON.stringify({ decision: "once" }) })
    expect(answer.status).toBe(200)

    const cancelPath = `/api/conversations/${encodeURIComponent(key)}/turns/turn_1/cancel`
    const cancel = await send(cancelPath, { method: "POST", headers: { origin: ORIGIN, "x-csrf-token": csrfToken }, body: "{}" })
    expect(cancel.status).toBe(200)

    const crossed = await send(`/api/conversations/${encodeURIComponent(conversationKey({ tenantID: "tenant-other", agentID: "agent-other" }, "work"))}/questions`)
    expect(crossed.status).toBe(403)
    expect(forwarded).toEqual([
      { key, path: "/questions", method: undefined, body: undefined },
      { key, path: "/questions/permission%2F1", method: "POST", body: JSON.stringify({ decision: "once" }) },
      { key, path: "/turns/turn_1/cancel", method: "POST", body: "{}" },
    ])

    const bearerRead = await worker.fetch(new Request(`${ORIGIN}${questionsPath}`, { headers: { authorization: "Bearer test-token" } }), testEnv, ctx)
    expect(bearerRead.status).toBe(200)
    expect(forwarded.at(-1)).toMatchObject({ key, path: "/questions" })
    const mcpRead = await worker.fetch(new Request(`${ORIGIN}${questionsPath}`, { headers: { authorization: "Bearer mcp-tool-token" } }),
      { ...testEnv, MCP_TOKEN: "mcp-tool-token" }, ctx)
    expect(mcpRead.status).toBe(401)
    const unauthenticated = await worker.fetch(new Request(`${ORIGIN}${questionsPath}`), testEnv, ctx)
    expect(unauthenticated.status).toBe(401)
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

  it("fences signed-in Work reads and writes to its verified default agent while preserving operator access", async () => {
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
    expect(await (await send("/api/usage")).json()).toEqual({ calls: 2, budgetUSD: 4 })
    expect(usage).toEqual([agentSettingsName(owned)])

    const write = await send(`${conversation(key)}/messages`, { method: "POST", body: JSON.stringify({ text: "Test", nativeCheckGrant: {} }) })
    expect(write.status).toBe(403)
    const work = await send(`${conversation(key)}/messages`, { method: "POST", body: JSON.stringify({ text: "Ordinary owned Work" }) })
    expect(await work.json()).toEqual({ key })
    const operatorHeaders = { authorization: "Bearer test-token" }
    expect(await (await send(conversation(legacy), { headers: operatorHeaders })).json()).toEqual({ key: legacy })
    expect(await (await send("/api/conversations", { headers: operatorHeaders })).json()).toEqual({ conversations: registry })
    expect(await (await send("/api/usage", { headers: operatorHeaders })).json()).toEqual({ calls: 2, budgetUSD: 900 })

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
