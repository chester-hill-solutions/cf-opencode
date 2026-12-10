import { beforeAll, describe, expect, it, vi } from "vitest"
import { env } from "cloudflare:test"
import { parseSetCookieHeader, splitSetCookieHeader } from "better-auth/cookies"
import { createAuth } from "../src/auth"
import { readAuthBinding } from "../src/auth-session"
import { SESSION_COOKIE_NAME, SESSION_IDLE_SECONDS } from "../src/auth"
import {
  SLACK_CLIENT_SECRET_KEY,
  SLACK_STATE_TTL_MS,
  allowedRedirect,
  authStateStore,
  betterAuthSlackProvider,
  handleSlackAuthRoute,
  readSlackClientSecret,
  sessionCookie,
  slackConfig,
  type SlackAuthContext,
  slackIdentity,
  signSlackState,
  verifySlackState,
  type SlackAuditEvent,
  type SlackAuthDeps,
  type SlackAuthEnv,
  type SlackIdentity,
  type SlackProvider,
} from "../src/auth-slack"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"

const AUTH_SECRET = "auth-slack-test-secret-0123456789abcdef"
const ORIGIN = "https://app.test"
const CLIENT_ID = "1234.5678"
const CLIENT_SECRET = "slack-client-secret-fixture-never-log"
const REDIRECT_URI = `${ORIGIN}/api/auth/slack/callback`
const PASSWORD = "correct-horse-battery-staple"
const STATE_COOKIE = "aboiteau_slack_state"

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

beforeAll(async () => {
  for (const statement of statements(authMigration as string)) await d1().prepare(statement).run()
})

function authEnv(overrides: Partial<SlackAuthEnv> = {}): SlackAuthEnv {
  return {
    ...env,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    APP_ORIGIN: ORIGIN,
    EMAIL_FROM: "no-reply@test.invalid",
    EMAIL_FROM_NAME: "Aboiteau Test",
    SLACK_CLIENT_ID: CLIENT_ID,
    SLACK_REDIRECT_URI: REDIRECT_URI,
    ...overrides,
  } as unknown as SlackAuthEnv
}

interface Harness {
  audits: SlackAuditEvent[]
  deps: SlackAuthDeps
  clock: { now: number }
}

interface HarnessOptions {
  identity?: SlackIdentity | undefined
  now?: number
  clientSecret?: string | undefined
  audit?: SlackAuditEvent[]
}

function harness(options: HarnessOptions = {}): Harness {
  const audits = options.audit ?? []
  const clock = { now: options.now ?? Date.now() }
  const provider = (): SlackProvider => ({
    authorizeURL: async ({ state, redirectURI }) =>
      `https://slack.test/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectURI)}`,
    exchange: async () => options.identity,
  })
  return {
    audits,
    clock,
    deps: {
      now: () => clock.now,
      provider,
      readClientSecret: async () => ("clientSecret" in options ? options.clientSecret : CLIENT_SECRET),
      audit: (event) => audits.push(event),
    },
  }
}

function fixtureIdentity(overrides: Partial<SlackIdentity> = {}): SlackIdentity {
  return {
    teamID: "T0FIXTURE",
    userID: "U0FIXTURE",
    email: "slack-user@test.invalid",
    emailVerified: true,
    name: "Slack User",
    ...overrides,
  }
}

let sequence = 0

async function provisionTenant(teamID: string): Promise<{ tenantID: string; agentID: string }> {
  const n = ++sequence
  const tenantID = `tenant-${n}`
  const agentID = `agent-${n}`
  const now = Date.now()
  await d1()
    .prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(tenantID, teamID, `Tenant ${n}`, now)
    .run()
  await d1()
    .prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agentID, tenantID, `Agent ${n}`, now)
    .run()
  return { tenantID, agentID }
}

async function verifiedUser(email: string): Promise<{ userID: string }> {
  const auth = createAuth(authEnv())
  const result = (await auth.api.signUpEmail({
    body: { email, password: PASSWORD, name: "Slack Tester" },
    returnHeaders: true,
  })) as unknown as { response: { user: { id: string } } }
  await d1().prepare("UPDATE user SET email_verified = 1 WHERE email = ?1").bind(email).run()
  return { userID: result.response.user.id }
}

async function start(harness: Harness, overrides: Partial<SlackAuthEnv> = {}): Promise<Response> {
  return handleSlackAuthRoute(new Request(`${ORIGIN}/api/auth/slack`), authEnv(overrides), harness.deps)
}

interface Started {
  response: Response
  state: string
  cookie: string | undefined
}

function stateFrom(response: Response): string {
  const location = response.headers.get("location")
  if (!location) throw new Error("start did not redirect")
  const state = new URL(location).searchParams.get("state")
  if (!state) throw new Error("start did not include state")
  return state
}

function stateCookieFrom(response: Response): string | undefined {
  const value = (response.headers.get("set-cookie") ?? "").split(";")[0]
  return value?.startsWith(`${STATE_COOKIE}=`) ? value : undefined
}

async function beginSignIn(harness: Harness, overrides: Partial<SlackAuthEnv> = {}): Promise<Started> {
  const response = await start(harness, overrides)
  return { response, state: stateFrom(response), cookie: stateCookieFrom(response) }
}

interface CallbackInput {
  state?: string
  cookie?: string | null
  params?: Record<string, string>
  env?: Partial<SlackAuthEnv>
}

function callbackRequest(input: CallbackInput): Request {
  const params = new URLSearchParams({ code: "fixture-code", ...input.params })
  if (input.state !== undefined) params.set("state", input.state)
  const headers = new Headers()
  if (input.cookie) headers.set("cookie", input.cookie)
  return new Request(`${ORIGIN}/api/auth/slack/callback?${params.toString()}`, { headers })
}

async function runCallback(harness: Harness, input: CallbackInput): Promise<Response> {
  return handleSlackAuthRoute(callbackRequest(input), authEnv(input.env), harness.deps)
}

/** The `name=value` pair of a Set-Cookie header; throws instead of yielding undefined. */
function cookiePair(setCookie: string): string {
  const [pair] = setCookie.split(";")
  if (!pair) throw new Error("empty Set-Cookie header")
  return pair
}

function sessionCookiePair(response: Response): string {
  return cookiePair(response.headers.get("set-cookie") ?? "")
}

/** Set-Cookie values actually sent, using Better Auth's public splitter when needed. */
function sentSetCookies(headers: Headers): string[] {
  const fromApi = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : []
  if (fromApi.length > 0) return fromApi
  const combined = headers.get("set-cookie")
  return combined ? splitSetCookieHeader(combined) : []
}

/** The one cookie in a Set-Cookie header; fails loudly instead of comparing undefined. */
function requireFirstCookie(setCookie: string) {
  const [entry] = [...parseSetCookieHeader(setCookie).entries()]
  if (!entry) throw new Error(`not one Set-Cookie header: ${setCookie.split("=")[0]}`)
  return entry
}

interface RealSignIn {
  auth: ReturnType<typeof createAuth>
  context: SlackAuthContext
  token: string
  ourCookie: string
  sessionID: string
  observedCookies: string[]
}

/**
 * A real Better Auth sign-in. The session token comes from the session row, so
 * the cross-check never depends on Set-Cookie being observable through the
 * Headers API; the Set-Cookie values Better Auth sent are returned when they
 * are observable.
 */
async function realSlackSignIn(): Promise<RealSignIn> {
  const email = `cross-${++sequence}@test.invalid`
  const auth = createAuth(authEnv())
  // Create the account through the auth API, but never assume signup returns a
  // session: since AUTH-2 signup can be pending-only until the address is
  // verified. Any session signup left is not the one under test.
  await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: "Cross Check" } })
  await d1().prepare("DELETE FROM session WHERE user_id IN (SELECT id FROM user WHERE email = ?1)").bind(email).run()
  // Verify through the stored flag, then sign in: the session row read below
  // is the one sign-in created.
  await d1().prepare("UPDATE user SET email_verified = 1 WHERE email = ?1").bind(email).run()
  const result = (await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    returnHeaders: true,
  })) as unknown as { headers: Headers; response: { user: { id: string } } }
  const context = await auth.$context
  // The documented aboiteau_session override: context and constant agree.
  expect(context.authCookies.sessionToken.name).toBe(SESSION_COOKIE_NAME)
  const sessions = await d1()
    .prepare("SELECT token FROM session WHERE user_id = ?1")
    .bind(result.response.user.id)
    .all<{ token: string }>()
  // Exactly one row: sign-in's. Signup's semantics cannot leak in.
  expect(sessions.results).toHaveLength(1)
  const stored = sessions.results[0]
  if (!stored?.token) throw new Error("the real sign-in stored no session token")
  const ourCookie = await sessionCookie(context, stored.token)
  // Better Auth's own verifier accepts the cookie our path serialized.
  const session = await auth.api.getSession({ headers: new Headers({ cookie: cookiePair(ourCookie) }) })
  if (!session?.session.id) throw new Error("our serialized cookie did not resolve the real session")
  return {
    auth,
    context,
    token: stored.token,
    ourCookie,
    sessionID: session.session.id,
    observedCookies: sentSetCookies(result.headers),
  }
}

/**
 * The session cookie Better Auth actually sent, or undefined only when no
 * Set-Cookie was observable at all. The named reason is asserted: an
 * observable response that lacks the session cookie is a failure, never a skip.
 */
function observedSessionCookie(signIn: RealSignIn): string | undefined {
  const observed = signIn.observedCookies.find((entry) => entry.startsWith(`${SESSION_COOKIE_NAME}=`))
  expect(
    observed !== undefined || signIn.observedCookies.length === 0,
    `Set-Cookie was observable but carried no ${SESSION_COOKIE_NAME}: ${signIn.observedCookies.map((entry) => entry.split("=")[0]).join(", ")}`,
  ).toBe(true)
  return observed
}

describe("Slack sign-in configuration", () => {
  it("is inert without a client id, a redirect or the vault client secret", async () => {
    const missingID = harness()
    const noID = await start(missingID, { SLACK_CLIENT_ID: undefined })
    expect(noID.status).toBe(501)
    expect(await noID.json()).toMatchObject({ configured: false })
    expect(noID.headers.get("location")).toBeNull()
    expect(noID.headers.get("set-cookie")).toBeNull()

    const missingSecret = harness({ clientSecret: undefined })
    const noSecret = await start(missingSecret)
    expect(noSecret.status).toBe(501)
    expect(noSecret.headers.get("location")).toBeNull()

    // The real vault reader: nothing stored under the documented key.
    expect(await readSlackClientSecret(authEnv())).toBeUndefined()
  })

  it("parses only a consistent configuration", () => {
    expect(slackConfig(authEnv())).toMatchObject({ clientID: CLIENT_ID, redirectURI: REDIRECT_URI })
    expect(slackConfig(authEnv({ SLACK_REDIRECT_URI: undefined }))).toBeUndefined()
    expect(slackConfig(authEnv({ SLACK_REDIRECT_URI: "http://app.test/cb" }))).toBeUndefined()
    expect(slackConfig(authEnv({ SLACK_REDIRECT_URI: "http://localhost:8787/cb" }))).toBeDefined()
    expect(slackConfig(authEnv({ SLACK_REDIRECT_URI: `${REDIRECT_URI}#fragment` }))).toBeUndefined()
    // An allowlist that excludes the exact redirect is a configuration error.
    expect(slackConfig(authEnv({ SLACK_REDIRECT_ALLOWLIST: "https://other.test/cb" }))).toBeUndefined()
    const multi = slackConfig(authEnv({ SLACK_REDIRECT_ALLOWLIST: `https://other.test/cb, ${REDIRECT_URI}` }))
    expect(multi?.redirectAllowlist).toEqual(["https://other.test/cb", REDIRECT_URI])
    expect(multi && allowedRedirect(multi, "https://evil.test/cb")).toBeUndefined()
  })

  it("names the client id, redirect, scopes and vault key without embedding values", async () => {
    const provider = betterAuthSlackProvider({ clientID: CLIENT_ID, clientSecret: CLIENT_SECRET })
    const url = new URL(await provider.authorizeURL({ state: "state-fixture", redirectURI: REDIRECT_URI }))
    expect(url.origin).toBe("https://slack.com")
    expect(url.pathname).toBe("/openid/connect/authorize")
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID)
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI)
    expect(url.searchParams.get("scope")?.split(" ")).toEqual(["openid", "profile", "email"])
    expect(url.searchParams.get("state")).toBe("state-fixture")
    // The client secret never rides the authorization URL.
    expect(url.toString()).not.toContain(CLIENT_SECRET)
    expect(SLACK_CLIENT_SECRET_KEY).toBe("slack.client_secret")
  })

  it("maps a Slack OpenID Connect profile to a checked identity", () => {
    const profile = {
      "https://slack.com/team_id": "T0FIXTURE",
      "https://slack.com/user_id": "U0FIXTURE",
      email: "User@Test.Invalid",
      email_verified: true,
      name: "Slack User",
    }
    expect(slackIdentity(profile)).toMatchObject({ teamID: "T0FIXTURE", userID: "U0FIXTURE", email: "user@test.invalid", emailVerified: true })
    expect(slackIdentity({ ...profile, email_verified: false })).toMatchObject({ emailVerified: false })
    expect(slackIdentity({ ...profile, "https://slack.com/team_id": "bad team" })).toBeUndefined()
    expect(slackIdentity({ ...profile, email: undefined })).toBeUndefined()
  })
})

describe("Slack sign-in state", () => {
  it("starts a redirect with a signed, short-lived, browser-bound state", async () => {
    const h = harness()
    const { response, state, cookie } = await beginSignIn(h)
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get("location") ?? "")
    expect(location.origin).toBe("https://slack.test")
    expect(location.searchParams.get("redirect_uri")).toBe(REDIRECT_URI)
    expect(cookie).toBeDefined()
    expect(cookie).toMatch(new RegExp(`^${STATE_COOKIE}=[A-Za-z0-9_-]{43}$`))
    const stateCookieHeader = response.headers.get("set-cookie") ?? ""
    expect(stateCookieHeader).toMatch(/HttpOnly/i)
    expect(stateCookieHeader).toMatch(/SameSite=Lax/i)
    expect(stateCookieHeader).toMatch(/Path=\/api\/auth\/slack/)
    expect(stateCookieHeader).toMatch(/Max-Age=600/)
    expect(stateCookieHeader).toMatch(/Secure/i)
    const verified = await verifySlackState(AUTH_SECRET, state, Date.now())
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.state.redirectURI).toBe(REDIRECT_URI)
      expect(verified.state.expiresAt).toBeGreaterThan(Date.now())
      expect(verified.state.expiresAt).toBeLessThanOrEqual(Date.now() + SLACK_STATE_TTL_MS + 1000)
    }
  })

  it("refuses an unlisted redirect at start and at callback", async () => {
    const h = harness()
    const refusedStart = await handleSlackAuthRoute(
      new Request(`${ORIGIN}/api/auth/slack?redirect_uri=https%3A%2F%2Fevil.test%2Fcb`),
      authEnv(),
      h.deps,
    )
    expect(refusedStart.status).toBe(400)
    expect(refusedStart.headers.get("location")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ event: "auth.slack.refused", reason: "redirect_not_allowed" })

    const listed = slackConfig(authEnv({ SLACK_REDIRECT_ALLOWLIST: `https://other.test/cb, ${REDIRECT_URI}` }))
    expect(listed && allowedRedirect(listed, "https://other.test/cb")).toBe("https://other.test/cb")

    // A validly signed state for an unlisted URI is still refused.
    const unlisted = await signSlackState(AUTH_SECRET, {
      nonce: "a".repeat(43),
      expiresAt: Date.now() + 60_000,
      redirectURI: "https://evil.test/cb",
    })
    const refusedCallback = await runCallback(h, { state: unlisted })
    expect(refusedCallback.status).toBe(400)
    expect(refusedCallback.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "redirect_not_allowed" })
  })

  it("refuses a mismatched, forged or missing state with no cookie", async () => {
    const h = harness()
    const { state } = await beginSignIn(h)

    const parts = state.split(".")
    const payload = parts[1] ?? ""
    const forged = [parts[0], payload.replace(/^./, (char) => (char === "e" ? "f" : "e")), parts[2]].join(".")
    const forgedResponse = await runCallback(h, { state: forged })
    expect(forgedResponse.status).toBe(400)
    expect(forgedResponse.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ event: "auth.slack.refused", reason: "state_invalid" })

    const otherSecret = await signSlackState("another-secret-0123456789abcdefghij", {
      nonce: "b".repeat(43),
      expiresAt: Date.now() + 60_000,
      redirectURI: REDIRECT_URI,
    })
    const wrongKey = await runCallback(h, { state: otherSecret })
    expect(wrongKey.status).toBe(400)
    expect(wrongKey.headers.get("set-cookie")).toBeNull()

    const missing = await runCallback(h, {})
    expect(missing.status).toBe(400)
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_missing" })

    const malformed = await runCallback(h, { state: "not-a-state" })
    expect(malformed.status).toBe(400)
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_malformed" })
  })

  it("refuses a state the browser did not start, with no cookie", async () => {
    const identity = fixtureIdentity({ teamID: "T0BOUND", email: "bound@test.invalid" })
    const h = harness({ identity })
    await provisionTenant(identity.teamID)
    await verifiedUser(identity.email)
    const { state, cookie } = await beginSignIn(h)

    const noCookie = await runCallback(h, { state })
    expect(noCookie.status).toBe(400)
    expect(noCookie.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_mismatch" })

    const wrongCookie = await runCallback(h, { state, cookie: `${STATE_COOKIE}=${"z".repeat(43)}` })
    expect(wrongCookie.status).toBe(400)
    expect(wrongCookie.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_mismatch" })

    // The genuine browser still completes after the refusals above.
    const accepted = await runCallback(h, { state, cookie })
    expect(accepted.status).toBe(303)
  })

  it("refuses an expired state with no cookie", async () => {
    const h = harness({ now: 1_000_000 })
    const { state, cookie } = await beginSignIn(h)
    h.clock.now += SLACK_STATE_TTL_MS + 1
    const response = await runCallback(h, { state, cookie })
    expect(response.status).toBe(400)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_expired" })
  })

  it("refuses a replayed state with no second cookie", async () => {
    const identity = fixtureIdentity({ teamID: "T0REPLAY", email: "replay@test.invalid" })
    const h = harness({ identity })
    await provisionTenant(identity.teamID)
    await verifiedUser(identity.email)
    const { state, cookie } = await beginSignIn(h)

    const first = await runCallback(h, { state, cookie })
    expect(first.status).toBe(303)
    expect(first.headers.get("set-cookie")).toContain(SESSION_COOKIE_NAME)

    const second = await runCallback(h, { state, cookie })
    expect(second.status).toBe(400)
    expect(second.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_replayed" })

    // The store itself is one-time, independent of the route.
    const context = await createAuth(authEnv()).$context
    const store = authStateStore(context)
    expect(await store.reserve({ nonce: "c".repeat(43), expiresAt: Date.now() + 60_000 })).toBe(true)
    expect(await store.reserve({ nonce: "c".repeat(43), expiresAt: Date.now() + 60_000 })).toBe(false)
    expect(await store.consume("c".repeat(43))).toBe(true)
    expect(await store.consume("c".repeat(43))).toBe(false)
  })
})

describe("Slack sign-in completion", () => {
  it("refuses an unknown Slack team with an audit event and no session", async () => {
    const h = harness({ identity: fixtureIdentity({ teamID: "T0UNKNOWN" }) })
    const { state, cookie } = await beginSignIn(h)
    const response = await runCallback(h, { state, cookie })
    expect(response.status).toBe(403)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ event: "auth.slack.refused", reason: "team_unknown", teamID: "T0UNKNOWN" })
  })

  it("refuses a failed code exchange with an audit event and no session", async () => {
    const h = harness({ identity: undefined })
    const { state, cookie } = await beginSignIn(h)
    const response = await runCallback(h, { state, cookie })
    expect(response.status).toBe(502)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ event: "auth.slack.refused", reason: "exchange_failed" })
  })

  it("refuses a provider error before exchanging, spending the state", async () => {
    const h = harness({ identity: fixtureIdentity() })
    const { state, cookie } = await beginSignIn(h)
    const response = await runCallback(h, {
      state,
      cookie,
      params: { error: "access_denied", error_description: "leak-me-not" },
    })
    expect(response.status).toBe(400)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "provider_error" })
    expect(JSON.stringify(h.audits)).not.toContain("leak-me-not")

    // The state was spent even though the exchange never ran.
    const retry = await runCallback(h, { state, cookie })
    expect(retry.status).toBe(400)
    expect(h.audits.at(-1)).toMatchObject({ reason: "state_replayed" })
  })

  it("signs a known team in through the AUTH-1 session path and binds the tenant", async () => {
    const identity = fixtureIdentity({ teamID: "T0KNOWN", email: "known@test.invalid" })
    const { tenantID, agentID } = await provisionTenant(identity.teamID)
    const { userID } = await verifiedUser(identity.email)
    const h = harness({ identity })
    const { state, cookie } = await beginSignIn(h)

    const response = await runCallback(h, { state, cookie })
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/")
    const setCookie = response.headers.get("set-cookie") ?? ""
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`)
    expect(setCookie).toMatch(/HttpOnly/i)
    expect(setCookie).toMatch(/Secure/i)
    expect(setCookie).toMatch(/SameSite=Lax/i)
    expect(setCookie).not.toMatch(/Domain=/i)

    const session = await createAuth(authEnv()).api.getSession({
      headers: new Headers({ cookie: sessionCookiePair(response) }),
    })
    expect(session?.session.id).toBeTruthy()
    expect(session?.user.id).toBe(userID)

    const binding = await readAuthBinding(authEnv(), { tenantID, agentID }, session?.session.id ?? "")
    expect(binding).toMatchObject({
      tenantID,
      agentID,
      slackTeamID: identity.teamID,
      userID,
      revokedAt: null,
    })
    expect(h.audits.at(-1)).toMatchObject({ event: "auth.slack.signed_in", teamID: identity.teamID, tenantID })
  })

  it("creates the AUTH-1 user for a new verified Slack email", async () => {
    const identity = fixtureIdentity({ teamID: "T0NEWUSER", email: "brand-new@test.invalid" })
    await provisionTenant(identity.teamID)
    const h = harness({ identity })
    const { state, cookie } = await beginSignIn(h)
    const response = await runCallback(h, { state, cookie })
    expect(response.status).toBe(303)
    const row = await d1()
      .prepare("SELECT id, email_verified FROM user WHERE email = ?1")
      .bind(identity.email)
      .first<{ id: string; email_verified: number }>()
    expect(row?.email_verified).toBe(1)
    const session = await createAuth(authEnv()).api.getSession({
      headers: new Headers({ cookie: sessionCookiePair(response) }),
    })
    expect(session?.user.email).toBe(identity.email)
  })

  it("refuses to sign in an existing unverified local account", async () => {
    const identity = fixtureIdentity({ teamID: "T0HIJACK", email: "unverified@test.invalid" })
    await provisionTenant(identity.teamID)
    const auth = createAuth(authEnv())
    await auth.api.signUpEmail({ body: { email: identity.email, password: PASSWORD, name: "Unverified" } })
    const h = harness({ identity })
    const { state, cookie } = await beginSignIn(h)
    const response = await runCallback(h, { state, cookie })
    expect(response.status).toBe(403)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(h.audits.at(-1)).toMatchObject({ reason: "email_unverified" })
  })

  it("asserts the documented session cookie name and Better Auth's attributes", async () => {
    const signIn = await realSlackSignIn()
    // The aboiteau_session override is explicit, not an assumed internal name.
    expect(signIn.ourCookie.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true)
    expect(signIn.ourCookie).toMatch(/HttpOnly/i)
    expect(signIn.ourCookie).toMatch(/Secure/i)
    expect(signIn.ourCookie).toMatch(/SameSite=Lax/i)
    expect(signIn.ourCookie).toMatch(/Path=\//)
    expect(signIn.ourCookie).toContain(`Max-Age=${SESSION_IDLE_SECONDS}`)
    // Attributes come from Better Auth's context, not from a local guess.
    const [, attributes] = requireFirstCookie(signIn.ourCookie)
    const configured = signIn.context.authCookies.sessionToken.attributes
    expect(attributes).toMatchObject({
      path: configured.path,
      httponly: configured.httpOnly,
      secure: configured.secure,
    })
    const observed = observedSessionCookie(signIn)
    if (observed) expect(attributes).toEqual(requireFirstCookie(observed)[1])
  })

  it("serializes a cookie Better Auth accepts as the same session", async () => {
    const signIn = await realSlackSignIn()
    // realSlackSignIn proved getSession resolved our cookie as the real session.
    expect(signIn.sessionID).toBeTruthy()
    const accepted = await signIn.auth.api.getSession({
      headers: new Headers({ cookie: cookiePair(signIn.ourCookie) }),
    })
    expect(accepted?.session.id).toBe(signIn.sessionID)
    // When the response exposed Set-Cookie, both cookies must be the same
    // signed value and resolve to the same session.
    const observed = observedSessionCookie(signIn)
    if (observed) {
      expect(cookiePair(signIn.ourCookie)).toBe(cookiePair(observed))
      const realSession = await signIn.auth.api.getSession({ headers: new Headers({ cookie: cookiePair(observed) }) })
      expect(realSession?.session.id).toBe(signIn.sessionID)
    }
  })

  it("never logs the client secret", async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    try {
      const identity = fixtureIdentity({ teamID: "T0LOGS", email: "logs@test.invalid" })
      await provisionTenant(identity.teamID)
      await verifiedUser(identity.email)
      const h = harness({ identity })
      const silent: Harness = { ...h, deps: { ...h.deps, audit: undefined } }
      const { state, cookie } = await beginSignIn(silent)
      expect((await runCallback(silent, { state, cookie })).status).toBe(303)
      expect((await runCallback(silent, { state: "forged.state.value" })).status).toBe(400)
      expect(logged.join("\n")).toContain("auth.slack.signed_in")
      expect(logged.join("\n")).not.toContain(CLIENT_SECRET)
      expect(logged.join("\n")).not.toContain("fixture-code")
    } finally {
      spy.mockRestore()
    }
  })
})
