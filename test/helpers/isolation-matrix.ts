import { env, runInDurableObject } from "cloudflare:test"
import { readSetCookiesFromHeaders } from "@chester-hill-solutions/auth/cookies"
import worker from "../../src/index"
import type { Env } from "../../src/env"
import { API_KEY_CAPABILITIES, parseApiKeyToken, type ApiKeyCapability, type ApiKeyScope } from "../../src/api-keys"
import { conversationKey, type AgentRef, type TenancyDatabase } from "../../src/tenancy"
import { agentSettingsName, DEFAULT_AGENT } from "../../src/vault"
import { applyMigration, type TenancyTestDatabase } from "./tenancy-schema"
import { issueTestTenantKey } from "./tenant-api-key"
import { createAuth } from "../../src/auth"
import { ensureSessionBinding, sessionCSRFToken, type AuthBinding } from "../../src/auth-session"

// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../../migrations/0002_auth_identity.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import apiKeysMigration from "../../migrations/0004_api_keys.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../../migrations/0005_tenancy_quota.sql?raw"

/**
 * R1-9 cross-tenant isolation matrix fixture.
 *
 * Two tenants (A, B), two agents per tenant, one bound Slack channel per agent,
 * and all three API-key scope kinds. Tests seed this fixture per test file and
 * call reset before each case so mutable bindings, keys and DO storage never
 * leak between matrix rows.
 */

export const ORIGIN = "https://harness.test"
export const AUTH_ORIGIN = "https://app.test"
export const AUTH_SECRET = "r1-9-isolation-matrix-secret-0123456789abcdef"
export const AUTH_PASSWORD = "correct-horse-battery-staple"

export const TENANT_A = "iso-a"
export const TENANT_B = "iso-b"
export const A1: AgentRef = { tenantID: TENANT_A, agentID: "iso-a1" }
export const A2: AgentRef = { tenantID: TENANT_A, agentID: "iso-a2" }
export const B1: AgentRef = { tenantID: TENANT_B, agentID: "iso-b1" }
export const B2: AgentRef = { tenantID: TENANT_B, agentID: "iso-b2" }
export const AGENTS = [A1, A2, B1, B2] as const
export const TEAM_A = "TISOA"
export const TEAM_B = "TISOB"
export const CHANNEL_A1 = "CISOA1"
export const CHANNEL_A2 = "CISOA2"
export const CHANNEL_B1 = "CISOB1"
export const CHANNEL_B2 = "CISOB2"

export const OWNER_A = "iso-owner-a"
export const OWNER_B = "iso-owner-b"
export const FULL_CAPABILITIES: ApiKeyCapability[] = [...API_KEY_CAPABILITIES]

export const tenantScope = (tenantID: string): ApiKeyScope => ({
  kind: "tenant", tenantID, agentID: null, slackTeamID: null, channelID: null,
})
export const agentScope = (agent: AgentRef): ApiKeyScope => ({
  kind: "agent", tenantID: agent.tenantID, agentID: agent.agentID, slackTeamID: null, channelID: null,
})
export const channelScope = (agent: AgentRef, teamID: string, channelID: string): ApiKeyScope => ({
  kind: "channel", tenantID: agent.tenantID, agentID: agent.agentID, slackTeamID: teamID, channelID,
})

export const conversation = (agent: AgentRef, legacyKey: string) => conversationKey(agent, legacyKey)
export const conversationPath = (key: string, suffix = "") =>
  `/api/conversations/${encodeURIComponent(key)}${suffix ? "/" + suffix : ""}`

export const matrixDb = () => env.TENANCY as unknown as D1Database

let schemaReady = false

/** Apply 0002 (auth/ownership), 0004 (API keys) and 0005 (quota) once per isolate. */
export async function ensureMatrixSchema(): Promise<void> {
  if (schemaReady) return
  const db = env.TENANCY as unknown as D1Database
  const columns = await db.prepare("PRAGMA table_info(tenants)").all<{ name: string }>()
  if (!columns.results.some(column => column.name === "owner_user_id")) {
    await applyMigration(db as unknown as TenancyTestDatabase, authMigration)
  }
  await applyMigration(db as unknown as TenancyTestDatabase, apiKeysMigration)
  await applyMigration(db as unknown as TenancyTestDatabase, quotaMigration)
  schemaReady = true
}

const settingsNames = [agentSettingsName(DEFAULT_AGENT), ...AGENTS.map(agentSettingsName), "global"]

export async function resetMatrixStorage(): Promise<void> {
  await Promise.all(settingsNames.map(name =>
    runInDurableObject(env.SETTINGS.getByName(name), async (_instance, state) => state.storage.deleteAll())))
  for (;;) {
    const listed = await env.CHECKPOINTS.list()
    for (const object of listed.objects) await env.CHECKPOINTS.delete(object.key)
    if (!listed.truncated) break
  }
}

export async function resetIsolationMatrix(): Promise<void> {
  await ensureMatrixSchema()
  const db = env.TENANCY as unknown as D1Database
  for (const table of [
    "container_minute_intervals", "quota_leases", "agent_quota_policies",
    "tenant_quota_policies", "account_quota_policies", "api_keys",
    "channel_bindings", "agents", "tenants", "session", "account", "verification", '"user"',
  ]) {
    await db.prepare(`DELETE FROM ${table}`).bind().run()
  }
  await resetMatrixStorage()
}

export async function seedIsolationMatrix(): Promise<void> {
  const db = env.TENANCY as unknown as D1Database
  const now = Date.now()
  const insert = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run()
  await insert('INSERT INTO "user" (id, name, email, email_verified) VALUES (?1, ?2, ?3, 1)', OWNER_A, "Owner A", "iso-owner-a@test.invalid")
  await insert('INSERT INTO "user" (id, name, email, email_verified) VALUES (?1, ?2, ?3, 1)', OWNER_B, "Owner B", "iso-owner-b@test.invalid")
  await insert("INSERT INTO tenants (id, slack_team_id, name, created_at, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5)",
    TENANT_A, TEAM_A, "Isolation Tenant A", now, OWNER_A)
  await insert("INSERT INTO tenants (id, slack_team_id, name, created_at, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5)",
    TENANT_B, TEAM_B, "Isolation Tenant B", now + 1, OWNER_B)
  for (const [index, agent] of AGENTS.entries()) {
    await insert("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)",
      agent.agentID, agent.tenantID, `Agent ${agent.agentID}`, now + index)
  }
  for (const [team, channel, agent] of [
    [TEAM_A, CHANNEL_A1, A1], [TEAM_A, CHANNEL_A2, A2],
    [TEAM_B, CHANNEL_B1, B1], [TEAM_B, CHANNEL_B2, B2],
  ] as const) {
    await insert("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)",
      team, channel, agent.agentID, now)
  }
}

export async function prepareIsolationMatrix(): Promise<void> {
  await resetIsolationMatrix()
  await seedIsolationMatrix()
  schemaReady = true
}

export function keyID(token: string): string {
  const parsed = parseApiKeyToken(token)
  if (!parsed) throw new Error("expected a valid tenant API key token")
  return parsed.kid
}

export function keySecret(token: string): string {
  const parsed = parseApiKeyToken(token)
  if (!parsed) throw new Error("expected a valid tenant API key token")
  return parsed.secret
}

export function matrixEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    OPERATOR_TOKEN: "test-token",
    ...overrides,
  } as unknown as Env
}

export async function issueKey(
  scope: ApiKeyScope,
  capabilities: readonly ApiKeyCapability[] = FULL_CAPABILITIES,
  name = "isolation matrix key",
): Promise<string> {
  return issueTestTenantKey(matrixEnv(), scope, capabilities, name)
}

export interface WorkerCallResult {
  response: Response
  pending: Promise<unknown>[]
}

export async function callWorkerResult(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {},
  origin = ORIGIN,
): Promise<WorkerCallResult> {
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil(task: Promise<unknown>) { pending.push(task) },
    passThroughOnException() {},
  } as unknown as ExecutionContext
  const request = path.startsWith("http") ? new Request(path, init) : new Request(origin + path, init)
  const response = await worker.fetch(request, matrixEnv(overrides), ctx)
  await Promise.allSettled(pending)
  return { response, pending }
}

export async function callWorker(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {},
  origin = ORIGIN,
): Promise<Response> {
  return (await callWorkerResult(path, init, overrides, origin)).response
}

export function bearer(token: string, method = "GET", body?: unknown): RequestInit {
  return {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

export interface ConversationCall {
  key: string
  method: string
  url: string
  path: string
  headers: Headers
  body: string | undefined
}

export function conversationSpy(
  calls: ConversationCall[],
  respond: (call: ConversationCall, request: Request) => Response | Promise<Response> =
    () => Response.json({ ok: true }),
): Env["CONVERSATION"] {
  return {
    getByName(key: string) {
      return {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init)
          const url = new URL(request.url)
          const body = request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.clone().text().catch(() => undefined)
          const call: ConversationCall = {
            key, method: request.method, url: request.url, path: url.pathname,
            headers: new Headers(request.headers), body,
          }
          calls.push(call)
          return respond(call, request)
        },
      }
    },
  } as unknown as Env["CONVERSATION"]
}

/**
 * Wrap the real D1 binding, failing selected SQL statements (or all queries)
 * with a timeout-style error. Used to prove every auth/scope/resolver/quota
 * path fails closed instead of falling back.
 */
export function faultyTenancy(
  shouldFail: (sql: string) => boolean = () => true,
  error: Error = new Error("D1 timeout"),
): TenancyDatabase {
  const real = env.TENANCY as unknown as D1Database
  return {
    prepare(sql: string) {
      if (shouldFail(sql)) throw error
      return real.prepare(sql)
    },
    async batch(statements: D1PreparedStatement[]) {
      if (shouldFail("batch")) throw error
      return real.batch(statements)
    },
  } as unknown as TenancyDatabase
}

export function failingD1(error: Error = new Error("D1 timeout")): D1Database {
  return {
    prepare() { throw error },
    async batch() { throw error },
    async exec() { throw error },
    dump() { return Promise.reject(error) },
  } as unknown as D1Database
}

export function browserEnv(overrides: Partial<Env> = {}): Env {
  return matrixEnv({
    BETTER_AUTH_SECRET: AUTH_SECRET,
    APP_ORIGIN: AUTH_ORIGIN,
    EMAIL_FROM: "no-reply@test.invalid",
    EMAIL_FROM_NAME: "Aboiteau Test",
    ...overrides,
  })
}

export interface BrowserLogin {
  userID: string
  sessionID: string
  cookie: string
  binding: AuthBinding
  csrf(scope?: string): Promise<string>
  headers(init?: Record<string, string>): Promise<Record<string, string>>
}

/** Create a verified Better Auth browser session bound to the tenant owner. */
export async function browserLogin(tenantID: string, agentID: string): Promise<BrowserLogin> {
  const auth = createAuth(browserEnv())
  const email = `iso-${crypto.randomUUID()}@test.invalid`
  const created = await auth.api.signUpEmail({
    body: { email, password: AUTH_PASSWORD, name: "Isolation Browser" },
    returnHeaders: true,
  }) as unknown as { response: { user: { id: string } } }
  const userID = created.response.user.id
  await matrixDb().prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?1').bind(userID).run()
  await matrixDb().prepare("UPDATE tenants SET owner_user_id = ?1 WHERE id = ?2").bind(userID, tenantID).run()
  const signedIn = await auth.api.signInEmail({
    body: { email, password: AUTH_PASSWORD },
    returnHeaders: true,
  }) as unknown as { headers: Headers }
  const cookie = readSetCookiesFromHeaders(signedIn.headers)
    .map(entry => entry.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
  const sessionID = session?.session.id
  if (!sessionID) throw new Error("browser login produced no session")
  const binding = await ensureSessionBinding(browserEnv(), { id: sessionID, userId: userID })
  if (!binding) throw new Error("browser login was not bound")
  if (binding.tenantID !== tenantID || binding.agentID !== agentID) {
    throw new Error("browser login bound to an unexpected agent")
  }
  return {
    userID, sessionID, cookie, binding,
    csrf: (scope = "initial") => sessionCSRFToken(AUTH_SECRET, sessionID, scope),
    async headers(init = {}) {
      return {
        cookie,
        origin: AUTH_ORIGIN,
        "x-csrf-token": await sessionCSRFToken(AUTH_SECRET, sessionID, init["x-aboiteau-agent-scope"] ?? "initial"),
        ...init,
      }
    },
  }
}
