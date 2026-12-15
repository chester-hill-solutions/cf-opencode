import { beforeAll, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { readSetCookiesFromHeaders } from "@chester-hill-solutions/auth/cookies"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import transferMigration from "../migrations/0003_work_run_transfers.sql?raw"
import { SESSION_COOKIE_NAME, createAuth } from "../src/auth"
import { authenticateRequest, defaultAgentID, sessionCSRFToken, type AuthActor } from "../src/auth-session"
import { handleEmailAuthRoute } from "../src/auth-email"
import { mailbox, tokenFromMailbox, type Mailbox } from "./helpers/auth-mailbox"
import { applyMigration } from "./helpers/tenancy-schema"
import type { Env } from "../src/env"
import { SLACK_CLIENT_SECRET_KEY, decideSecretRead } from "../src/secret-read-policy"
import { defaultAgentIDFor, ensureTenantForUser, validDefaultAgentTenantID } from "../src/tenant-provisioning"
import { tenancyAdminRoute, type TenancyAdminEnv } from "../src/tenancy-admin"
import { requireTenantRole, type TenancyDatabase } from "../src/tenancy"
import { agentSettingsName, GITHUB_TOKEN_KEY } from "../src/vault"
import worker from "../src/index"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { WORK_RUN_TRANSFER_PATH, type WorkRunTransferSnapshot } from "../src/work-run-transfer"
import { WorkRunTransferStore } from "../src/work-run-transfer-store"

/**
 * AUTH-2: sign-up is pending until the address is verified, verification is
 * the sign-in, reset is single-use and revokes sessions, and each account owns
 * exactly one tenant with a default agent.
 */

const AUTH_SECRET = "auth-signup-test-secret-0123456789abcdef"
const ORIGIN = "https://app.test"
const PASSWORD = "correct-horse-battery-staple"
const NEW_PASSWORD = "a-brand-new-battery-staple"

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

function db(): TenancyDatabase {
  const binding = env.TENANCY
  if (!binding) throw new Error("TENANCY is not bound")
  return binding
}

function d1(): D1Database {
  return env.TENANCY as unknown as D1Database
}

beforeAll(async () => {
  await applyMigration(d1(), authMigration)
  await applyMigration(d1(), transferMigration)
})

// ── Requests ─────────────────────────────────────────────────────

let ipSequence = 0

/** A distinct client address per request keeps the limiters out of each other's way. */
function nextIP(): string {
  ipSequence += 1
  return `10.${(ipSequence >> 16) & 255}.${(ipSequence >> 8) & 255}.${ipSequence & 255}`
}

interface AuthCall {
  method?: string
  body?: unknown
  ip?: string
}

async function authRequest(
  path: string,
  call: AuthCall = {},
  context: { env?: Env; mailbox?: Mailbox } = {},
): Promise<Response> {
  const target = context.env ?? authEnv()
  const method = call.method ?? (call.body === undefined ? "GET" : "POST")
  // Both limiters key on the client address; a distinct one per request keeps
  // unrelated tests out of each other's buckets. Production uses Cloudflare's
  // cf-connecting-ip.
  const ip = call.ip ?? nextIP()
  return handleEmailAuthRoute(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        "cf-connecting-ip": ip,
        "x-forwarded-for": ip,
        ...(call.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    }),
    target,
    context.mailbox ? { emailSender: context.mailbox } : {},
  )
}

function signUp(email: string, box?: Mailbox, overrides: Partial<Env> = {}): Promise<Response> {
  return authRequest(
    "/api/auth/sign-up/email",
    { body: { email, password: PASSWORD, name: "Signup Test" } },
    { env: authEnv(overrides), mailbox: box },
  )
}

function signIn(email: string, password = PASSWORD): Promise<Response> {
  return authRequest("/api/auth/sign-in/email", { body: { email, password } })
}

function verify(token: string, box?: Mailbox): Promise<Response> {
  return authRequest(`/api/auth/verify-email?token=${encodeURIComponent(token)}`, {}, { mailbox: box })
}

function cookieHeader(response: Response): string {
  return readSetCookiesFromHeaders(response.headers)
    .map((cookie) => cookie.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ")
}

async function sessionActor(cookie: string): Promise<AuthActor> {
  const outcome = await authenticateRequest(
    new Request(`${ORIGIN}/api/models`, { headers: { cookie } }),
    authEnv(),
  )
  if (!outcome.ok) throw new Error("session was not accepted")
  return outcome.actor
}

// ── D1 helpers ───────────────────────────────────────────────────

async function userIDByEmail(email: string): Promise<string> {
  const row = await db()
    .prepare('SELECT id FROM "user" WHERE email = ?1')
    .bind(email)
    .first<{ id: string }>()
  if (!row) throw new Error(`no user ${email}`)
  return row.id
}

async function tenantOf(userID: string): Promise<{ tenantID: string; agentID: string }> {
  const row = await db()
    .prepare("SELECT id FROM tenants WHERE owner_user_id = ?1")
    .bind(userID)
    .first<{ id: string }>()
  if (!row) throw new Error("user has no tenant")
  const agentID = await defaultAgentID(db(), row.id)
  if (!agentID) throw new Error("tenant has no agent")
  return { tenantID: row.id, agentID }
}

interface Verified {
  email: string
  userID: string
  sessionID: string
  cookie: string
  tenantID: string
  agentID: string
}

async function signUpVerified(email: string): Promise<Verified> {
  const box = mailbox()
  const created = await signUp(email, box)
  if (created.status !== 200) throw new Error(`sign-up failed: ${created.status}`)
  const verified = await verify(tokenFromMailbox(box, "/verify-email"), box)
  if (verified.status !== 200) throw new Error(`verify failed: ${verified.status}`)
  const cookie = cookieHeader(verified)
  const session = await createAuth(authEnv()).api.getSession({ headers: new Headers({ cookie }) })
  if (!session?.session.id) throw new Error("verification produced no session")
  const { tenantID, agentID } = await tenantOf(session.user.id)
  return { email, userID: session.user.id, sessionID: session.session.id, cookie, tenantID, agentID }
}

async function transferSourceFixture() {
  const conversation = `transfer-source:${crypto.randomUUID()}`
  const reply = "The selected run finished before the destination account existed.\nIts reply retains this exact line."
  const turns = await runInDurableObject(env.CONVERSATION.getByName(conversation), async (_instance, state) => {
    const store = new ConversationStore(state.storage)
    const finishedAt = Date.now() - 3600_000
    const settled = { ...newTurn({ state: "completed", delivery: "queue", digest: "prior-run", acceptedAt: finishedAt - 1000 }), finishedAt }
    const active = newTurn({ state: "running", delivery: "queue", digest: "not-settled" })
    await store.beginTurn(settled)
    await store.appendEvent({ type: "assistant", turnID: settled.id, text: reply })
    await store.beginTurn(active)
    await store.appendEvent({ type: "assistant", turnID: active.id, text: "UNRELATED_PRIVATE_REPLY" })
    return { settled, active }
  })
  return { ...turns, conversation, reply }
}

async function transferAPI(path: string, init: { method?: string; headers?: HeadersInit; body?: unknown } = {}): Promise<Response> {
  const method = init.method ?? "GET"
  const headers = new Headers(init.headers)
  if (init.body !== undefined) headers.set("content-type", "application/json")
  const request = new Request(`${ORIGIN}${WORK_RUN_TRANSFER_PATH}${path}`, { method, headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) })
  return worker.fetch(request, authEnv(), { waitUntil() {} } as unknown as ExecutionContext)
}

function operatorTransfer(path: string, body: unknown) {
  return transferAPI(path, { method: "POST", headers: { authorization: "Bearer test-token" }, body })
}

async function transferSessionHeaders(cookie: string): Promise<Headers> {
  const actor = await sessionActor(cookie)
  if (actor.kind !== "session" || !actor.binding) throw new Error("verified account lacks tenant scope")
  return new Headers({ cookie, origin: ORIGIN, "x-csrf-token": await sessionCSRFToken(AUTH_SECRET, actor.sessionID) })
}

async function createTransferFixture(recipientEmail: string) {
  const work = await transferSourceFixture()
  const selection = { sourceConversation: work.conversation, sourceTurnID: work.settled.id }
  expect((await operatorTransfer("/preview", { ...selection, sourceTurnID: work.active.id })).status).toBe(409)
  const preview = await operatorTransfer("/preview", selection)
  expect(preview.status).toBe(200)
  const snapshot = await preview.json<WorkRunTransferSnapshot>()
  expect(snapshot).toMatchObject({ source: { turnID: work.settled.id, finishedAt: work.settled.finishedAt }, reply: work.reply })
  const offerInput = { ...selection, recipientEmail, requestID: crypto.randomUUID(), expectedReplySHA256: snapshot.source.replySHA256 }
  expect((await operatorTransfer("/offers", { ...offerInput, expectedReplySHA256: "0".repeat(64) })).status).toBe(409)
  const created = await operatorTransfer("/offers", offerInput)
  expect(created.status).toBe(201)
  const receipt = await created.json<{ offer: { id: string }; claimPath: string }>()
  expect(receipt.claimPath).toBe(`/workspace/#claim=${receipt.offer.id}`)
  return { snapshot, offerInput, receipt }
}

it("claims one older settled Work reply after actual signup and verification, with private retry and readback", async () => {
  const email = "claim-recipient@test.invalid", box = mailbox()
  const f = await createTransferFixture(email.toUpperCase()), id = f.receipt.offer.id
  const offerPath = `/offers/${id}`, claimPath = `${offerPath}/claim`, resultPath = `/results/${id}`
  expect(await (await operatorTransfer("/offers", f.offerInput)).json()).toEqual(f.receipt)
  expect((await operatorTransfer("/offers", { ...f.offerInput, recipientEmail: "different@test.invalid" })).status).toBe(409)
  expect((await transferAPI(offerPath)).status).toBe(401)

  const wrong = await signUpVerified("claim-stranger@test.invalid")
  const stranger = await transferSessionHeaders(wrong.cookie)
  expect((await transferAPI(offerPath, { headers: stranger })).status).toBe(404)
  expect((await transferAPI(claimPath, { method: "POST", headers: stranger })).status).toBe(404)
  expect((await transferAPI(resultPath, { headers: stranger })).status).toBe(404)
  expect(await (await transferAPI("/results", { headers: stranger })).json()).toEqual({ results: [] })

  const pending = await signUp(email, box)
  expect(pending.status).toBe(200)
  expect(cookieHeader(pending)).toBe("")
  expect((await transferAPI(claimPath, { method: "POST" })).status).toBe(401)
  const verified = await verify(tokenFromMailbox(box, "/verify-email"), box)
  expect(verified.status).toBe(200)
  const headers = await transferSessionHeaders(cookieHeader(verified))
  const preview = await transferAPI(offerPath, { headers })
  expect(await preview.json()).toMatchObject({ offer: { ...f.snapshot, claimedAt: null } })
  expect((await transferAPI(resultPath, { headers })).status).toBe(404)
  expect(await (await transferAPI("/results", { headers })).json()).toEqual({ results: [] })
  const noCSRF = new Headers(headers)
  noCSRF.delete("x-csrf-token")
  expect((await transferAPI(claimPath, { method: "POST", headers: noCSRF })).status).toBe(403)
  const [first, retry] = await Promise.all([transferAPI(claimPath, { method: "POST", headers }), transferAPI(claimPath, { method: "POST", headers })])
  expect([first.status, retry.status]).toEqual([200, 200])
  const accepted = await first.json()
  expect(accepted).toMatchObject({ result: { id, ...f.snapshot, claimedAt: expect.any(Number) } })
  expect(await retry.json()).toEqual(accepted)
  await runInDurableObject(env.CONVERSATION.getByName(f.offerInput.sourceConversation), async (_instance, state) => {
    await state.storage.deleteAll()
  })
  expect(await (await transferAPI(resultPath, { headers })).json()).toEqual(accepted)
  expect((await transferAPI(resultPath, { headers: stranger })).status).toBe(404)
  expect(await (await transferAPI("/results", { headers: stranger })).json()).toEqual({ results: [] })
  expect(await (await transferAPI("/results", { headers })).json()).toEqual({ results: [
    { id, finishedAt: f.snapshot.source.finishedAt, claimedAt: expect.any(Number) },
  ] })
  expect(JSON.stringify(accepted)).not.toMatch(/UNRELATED_PRIVATE_REPLY|claim-recipient|transfer-source:/)
  const rows = await d1().prepare("SELECT count(*) AS count FROM work_run_transfers WHERE id = ?1 AND claimed_at IS NOT NULL").bind(id).first<{ count: number }>()
  expect(rows?.count).toBe(1)
})

it("does not spend a Work offer on a reply that fails integrity verification", async () => {
  const recipient = await signUpVerified("claim-integrity@test.invalid")
  const { receipt, snapshot, offerInput } = await createTransferFixture(recipient.email)
  const id = receipt.offer.id, headers = await transferSessionHeaders(recipient.cookie)
  const store = new WorkRunTransferStore(db())
  const offer = await store.offerByRequest(offerInput.requestID)
  if (!offer) throw new Error("missing Work offer")
  const claim = () => transferAPI(`/offers/${id}/claim`, { method: "POST", headers })
  const setReply = (reply: string) => d1().prepare("UPDATE work_run_transfers SET reply = ?1 WHERE id = ?2").bind(reply, id).run()
  await setReply("Partial reply")
  expect((await claim()).status).toBe(404)
  // A write racing a change after verification must also leave the offer intact.
  const { userID, tenantID, agentID, email } = recipient
  expect(await store.claim({ id, userID, tenantID, agentID, email, now: Date.now(),
    recipientSHA256: offer.recipientSHA256, snapshot })).toBeUndefined()
  expect(await (await transferAPI("/results", { headers })).json()).toEqual({ results: [] })
  await setReply(snapshot.reply)
  expect(await (await claim()).json()).toMatchObject({ result: { id, ...snapshot } })
})

it("keeps unclaimed expired results and revoked account access private", async () => {
  const recipient = await signUpVerified("claim-expiry@test.invalid")
  const f = await createTransferFixture(recipient.email)
  const id = f.receipt.offer.id, headers = await transferSessionHeaders(recipient.cookie)
  const offerPath = `/offers/${id}`
  await d1().prepare("UPDATE work_run_transfers SET expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1, id).run()
  expect((await transferAPI(offerPath, { headers })).status).toBe(404)
  expect((await transferAPI(`${offerPath}/claim`, { method: "POST", headers })).status).toBe(404)
  const replay = await operatorTransfer("/offers", f.offerInput)
  expect(await replay.json()).toMatchObject({ offer: { id, claimedAt: null } })

  const newOffer = await operatorTransfer("/offers", { ...f.offerInput, requestID: crypto.randomUUID() })
  const added = await newOffer.json<{ offer: { id: string } }>()
  await d1().prepare('UPDATE "user" SET email_verified = 0 WHERE id = ?1').bind(recipient.userID).run()
  expect((await transferAPI(`/offers/${added.offer.id}`, { headers })).status).toBe(404)
  expect((await transferAPI(`/offers/${added.offer.id}/claim`, { method: "POST", headers })).status).toBe(404)
})

/** HS256 JWT in Better Auth's verification shape, already expired. */
async function expiredVerificationToken(email: string, userID: string): Promise<string> {
  const encoder = new TextEncoder()
  const b64 = (bytes: Uint8Array): string => {
    let binary = ""
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  }
  const header = b64(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })))
  const now = Math.floor(Date.now() / 1000)
  const payload = b64(encoder.encode(JSON.stringify({ email, userId: userID, iat: now - 7200, exp: now - 3600 })))
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${header}.${payload}`))
  return `${header}.${payload}.${b64(new Uint8Array(signature))}`
}

describe("AUTH-2 signup and verification", () => {
  it("returns a controlled unavailable response for missing auth prerequisites", async () => {
    const cases: Array<[string, Partial<Env>]> = [
      ["missing-database@test.invalid", { TENANCY: undefined }],
      ["missing-secret@test.invalid", { BETTER_AUTH_SECRET: undefined }],
      ["short-secret@test.invalid", { BETTER_AUTH_SECRET: "too-short" }],
      ["invalid-origin@test.invalid", { APP_ORIGIN: "not-an-origin" }],
    ]
    for (const [email, overrides] of cases) {
      const response = await signUp(email, mailbox(), overrides)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: "authentication is temporarily unavailable" })
      const row = await db().prepare('SELECT id FROM "user" WHERE email = ?1').bind(email).first()
      expect(row).toBeNull()
    }
  })

  it("signs up pending with no session and provisions one tenant and default agent", async () => {
    const email = "pending@test.invalid"
    const box = mailbox()
    const response = await signUp(email, box)
    expect(response.status).toBe(200)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(await response.json()).toEqual({ pendingVerification: true })

    // Verification mail went out with an app link, not a raw provider URL.
    expect(box.messages).toHaveLength(1)
    expect(box.messages[0]?.subject).toBe("Verify your email address")
    expect(box.messages[0]?.text).toContain(`${ORIGIN}/verify-email?token=`)

    const userID = await userIDByEmail(email)
    const user = await db()
      .prepare('SELECT email_verified FROM "user" WHERE id = ?1')
      .bind(userID)
      .first<{ email_verified: number }>()
    expect(user?.email_verified).toBe(0)

    const tenant = await db()
      .prepare("SELECT id, slack_team_id, owner_user_id FROM tenants WHERE owner_user_id = ?1")
      .bind(userID)
      .first<{ id: string; slack_team_id: string | null; owner_user_id: string }>()
    expect(tenant).toMatchObject({ slack_team_id: null, owner_user_id: userID })
    if (!tenant) throw new Error("tenant was not provisioned")
    const agent = await db()
      .prepare("SELECT tenant_id FROM agents WHERE id = ?1")
      .bind(defaultAgentIDFor(tenant.id))
      .first<{ tenant_id: string }>()
    expect(agent).toMatchObject({ tenant_id: tenant.id })

    // Running again repairs and adds nothing.
    const again = await ensureTenantForUser(db(), { id: userID, email, name: "Signup Test" })
    expect(again).toMatchObject({
      tenantID: tenant.id,
      agentID: defaultAgentIDFor(tenant.id),
      createdTenant: false,
      createdAgent: false,
    })
    const count = await db()
      .prepare("SELECT count(*) AS n FROM tenants WHERE owner_user_id = ?1")
      .bind(userID)
      .first<{ n: number }>()
    expect(count?.n).toBe(1)
  })

  it("refuses a Slack channel binding for an email-only tenant", async () => {
    const { agentID } = await signUpVerified("email-only@test.invalid")
    const url = new URL(`/api/agents/${agentID}/channels`, ORIGIN)
    const request = new Request(url, { method: "PUT", headers: {
      authorization: "Bearer test-token", "content-type": "application/json",
    }, body: JSON.stringify({ channelID: "CTEST" }) })
    const response = await tenancyAdminRoute(request, authEnv(), url)
    expect(response?.status).toBe(409)
    expect(await response?.json()).toEqual({ error: "tenant has no Slack team" })
  })

  it("repairs a tenant whose default agent was lost", async () => {
    const signed = await signUpVerified("repair@test.invalid")
    await db().prepare("DELETE FROM agents WHERE id = ?1").bind(signed.agentID).run()
    const repaired = await ensureTenantForUser(db(), { id: signed.userID, email: signed.email })
    expect(repaired).toMatchObject({ tenantID: signed.tenantID, createdTenant: false, createdAgent: true })
  })

  it("recovers an unnamed signup without exposing registration or creating sessions on resend", async () => {
    const email = "blank-name@test.invalid"
    const signup = await authRequest("/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "" } }, { mailbox: mailbox() })
    expect(await signup.json()).toEqual({ pendingVerification: true })
    const request = async (address: string, box: Mailbox) => {
      const response = await authRequest("/api/auth/send-verification-email", { body: { email: address } }, { mailbox: box })
      expect(response.status).toBe(200)
      expect(response.headers.get("set-cookie")).toBeNull()
      return response.text()
    }
    const delivered = mailbox(), quiet = mailbox()
    const limited = authEnv({ AUTH_RATE_LIMIT: { limit: async () => ({ success: false }) } as unknown as RateLimit })
    const blocked = await authRequest("/api/auth/send-verification-email", { body: { email } }, { env: limited, mailbox: quiet })
    expect(blocked.status).toBe(429)
    expect(quiet.messages).toHaveLength(0)
    const pending = await request(email, delivered)
    expect(delivered.messages).toHaveLength(1)
    expect(await request("absent@test.invalid", quiet)).toBe(pending)
    expect((await signIn(email)).status).toBe(403)
    const token = tokenFromMailbox(delivered, "/verify-email")
    const session = await sessionActor(cookieHeader(await verify(token, delivered)))
    expect(session).toMatchObject({ kind: "session", userID: await userIDByEmail(email) })
    expect((await verify(token, delivered)).status).toBe(400)
    expect(await request(email, quiet)).toBe(pending)
    expect(quiet.messages).toHaveLength(0)
  })

  it("establishes a session from the verification link and binds it to the tenant", async () => {
    const email = "verified@test.invalid"
    const box = mailbox()
    await signUp(email, box)
    const response = await verify(tokenFromMailbox(box, "/verify-email"), box)
    expect(response.status).toBe(200)
    expect(await response.clone().json()).toMatchObject({ status: true })
    const cookie = cookieHeader(response)
    expect(cookie).toContain(`${SESSION_COOKIE_NAME}=`)

    const actor = await sessionActor(cookie)
    if (actor.kind !== "session") throw new Error("expected a session actor")
    const userID = await userIDByEmail(email)
    const { tenantID, agentID } = await tenantOf(userID)
    expect(actor.binding).toMatchObject({ tenantID, agentID, userID, revokedAt: null })

    // A verified address signs in normally.
    expect((await signIn(email)).status).toBe(200)
  })

  it("refuses reused and expired verification links and handles an already-verified account", async () => {
    const email = "reuse@test.invalid"
    const box = mailbox()
    await signUp(email, box)
    const token = tokenFromMailbox(box, "/verify-email")

    expect((await verify(token, box)).status).toBe(200)
    const reused = await verify(token, box)
    expect(reused.status).toBe(400)
    expect(await reused.json()).toMatchObject({ error: "verification link has already been used" })

    // Already verified: a repeat sign-up stays the generic pending answer and
    // sign-in succeeds, instead of surfacing a "user exists" error.
    const duplicate = await signUp(email, mailbox())
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ pendingVerification: true })
    expect((await signIn(email)).status).toBe(200)

    const userID = await userIDByEmail(email)
    const expired = await expiredVerificationToken(email, userID)
    const refused = await verify(expired, box)
    expect(refused.status).toBe(401)
    // The failed attempt released its claim: the same token fails the same way.
    expect((await verify(expired, box)).status).toBe(401)
  })

  it("refuses sign-in until the address is verified", async () => {
    const email = "unverified@test.invalid"
    const box = mailbox()
    await signUp(email, box)
    const refused = await signIn(email)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" })

    await verify(tokenFromMailbox(box, "/verify-email"), box)
    expect((await signIn(email)).status).toBe(200)
  })

  it("answers known and unknown addresses identically on sign-up and reset requests", async () => {
    const known = "known@test.invalid"
    const box = mailbox()
    expect((await signUp(known, box)).status).toBe(200)
    const knownAgain = await signUp(known, mailbox())
    const unknown = await signUp("unknown@test.invalid", mailbox())
    expect(knownAgain.status).toBe(unknown.status)
    expect(await knownAgain.json()).toEqual(await unknown.json())

    const resetBox = mailbox()
    const knownReset = await authRequest(
      "/api/auth/request-password-reset", { body: { email: known } }, { mailbox: resetBox },
    )
    const unknownReset = await authRequest(
      "/api/auth/request-password-reset", { body: { email: "nobody@test.invalid" } }, { mailbox: mailbox() },
    )
    expect(knownReset.status).toBe(unknownReset.status)
    expect(await knownReset.json()).toEqual(await unknownReset.json())
    // The branch really differs underneath: only the known address got mail.
    expect(resetBox.messages).toHaveLength(1)
    expect(tokenFromMailbox(resetBox, "/reset-password")).toBeTruthy()
  })

  it("resets once, revokes old sessions, and refuses reuse and expiry", async () => {
    const signed = await signUpVerified("reset@test.invalid")
    const box = mailbox()
    await authRequest("/api/auth/request-password-reset", { body: { email: signed.email } }, { mailbox: box })
    const token = tokenFromMailbox(box, "/reset-password")

    const reset = await authRequest("/api/auth/reset-password", { body: { newPassword: NEW_PASSWORD, token } })
    expect(reset.status).toBe(200)

    // The session created before the reset is gone, cookie or not.
    const afterReset = await authenticateRequest(
      new Request(`${ORIGIN}/api/models`, { headers: { cookie: signed.cookie } }),
      authEnv(),
    )
    expect(afterReset.ok).toBe(false)
    if (!afterReset.ok) expect(afterReset.response.status).toBe(401)

    expect((await authRequest("/api/auth/reset-password", { body: { newPassword: "another-password-123", token } })).status).toBe(400)
    expect((await signIn(signed.email)).status).toBe(401)
    expect((await signIn(signed.email, NEW_PASSWORD)).status).toBe(200)

    // Expiry is explicit: an old row is refused even with a correct token.
    const expiredBox = mailbox()
    await authRequest("/api/auth/request-password-reset", { body: { email: signed.email } }, { mailbox: expiredBox })
    const expiredToken = tokenFromMailbox(expiredBox, "/reset-password")
    await db()
      .prepare("UPDATE verification SET expires_at = ?1 WHERE identifier = ?2")
      .bind(Date.now() - 1000, `reset-password:${expiredToken}`)
      .run()
    expect((await authRequest("/api/auth/reset-password", { body: { newPassword: "yet-another-password-123", token: expiredToken } })).status).toBe(400)
  })

  it("denies a tenant to another user but admits its owner and the operator", async () => {
    const alice = await signUpVerified("alice@test.invalid")
    const bob = await signUpVerified("bob@test.invalid")
    const aliceActor = await sessionActor(alice.cookie)
    const bobActor = await sessionActor(bob.cookie)
    const tenancy = { TENANCY: db() }

    expect(aliceActor.kind).toBe("session")
    expect(bobActor.kind).toBe("session")
    const aliceSession = { kind: "session" as const, userID: alice.userID }
    const bobSession = { kind: "session" as const, userID: bob.userID }
    expect(await requireTenantRole(tenancy, aliceSession, alice.tenantID, "owner")).toBeUndefined()
    const crossed = await requireTenantRole(tenancy, aliceSession, bob.tenantID, "owner")
    expect(crossed?.status).toBe(403)
    const bobCrossed = await requireTenantRole(tenancy, bobSession, alice.tenantID, "owner")
    expect(bobCrossed?.status).toBe(403)
    // Unknown tenants answer like someone else's tenant, not like a 404.
    expect((await requireTenantRole(tenancy, aliceSession, "tenant-does-not-exist", "owner"))?.status).toBe(403)
    // The bearer operator administers every tenant and gets a real 404.
    expect(await requireTenantRole(tenancy, { kind: "operator" }, bob.tenantID, "owner")).toBeUndefined()
    expect((await requireTenantRole(tenancy, { kind: "operator" }, "tenant-does-not-exist", "owner"))?.status).toBe(404)

    // The binding gate refuses the same cross-tenant request one layer down.
    const bound = await authenticateRequest(
      new Request(`${ORIGIN}/api/tenants/${bob.tenantID}`, { headers: { cookie: alice.cookie } }),
      authEnv(),
      { tenantID: bob.tenantID },
    )
    expect(bound.ok).toBe(false)
    if (!bound.ok) expect(bound.response.status).toBe(403)
  })

  it("refuses a password shorter than the minimum", async () => {
    const response = await authRequest("/api/auth/sign-up/email", {
      body: { email: "short@test.invalid", password: "elevenchars", name: "Short" },
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: "PASSWORD_TOO_SHORT" })
  })

  it("does not create an unverifiable account without a mail transport or sender", async () => {
    const email = "no-mail@test.invalid"
    for (const missing of [{ EMAIL: undefined }, { EMAIL_FROM: " " }]) {
      const response = await signUp(email, undefined, missing)
      expect(await response.json()).toMatchObject({ code: "EMAIL_PASSWORD_SIGN_UP_DISABLED" })
      expect(await db().prepare('SELECT id FROM "user" WHERE email = ?1').bind(email).first()).toBeNull()
    }
  })

  it("honours the sign-up kill switch", async () => {
    const email = "killed@test.invalid"
    const response = await signUp(email, mailbox(), { SIGNUP_ENABLED: "false" })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: "EMAIL_PASSWORD_SIGN_UP_DISABLED" })
    const row = await db().prepare('SELECT id FROM "user" WHERE email = ?1').bind(email).first()
    expect(row).toBeNull()
  })

  it("enforces the durable auth binding and Better Auth's own limiter", async () => {
    // The test config really binds AUTH_RATE_LIMIT, separate from API_RATE_LIMIT.
    expect(env.AUTH_RATE_LIMIT).toBeDefined()
    expect(await env.AUTH_RATE_LIMIT?.limit({ key: "auth:probe" })).toMatchObject({ success: true })

    const denied = await authRequest(
      "/api/auth/sign-in/email",
      { body: { email: "nobody@test.invalid", password: PASSWORD } },
      { env: authEnv({ AUTH_RATE_LIMIT: { limit: async () => ({ success: false }) } as unknown as RateLimit }) },
    )
    expect(denied.status).toBe(429)
    expect(await denied.json()).toMatchObject({ error: { code: "RATE_LIMITED" } })

    const allowed = await authRequest(
      "/api/auth/sign-in/email",
      { body: { email: "nobody@test.invalid", password: PASSWORD } },
      { env: authEnv({ AUTH_RATE_LIMIT: { limit: async () => ({ success: true }) } as unknown as RateLimit }) },
    )
    expect(allowed.status).not.toBe(429)

    // Better Auth's in-isolate limiter (off in the test config so unrelated
    // tests do not share buckets): the 11th sign-in from one address.
    const limiterEnv = authEnv({ AUTH_LIMITER_ENABLED: "true" })
    const ip = "203.0.113.250"
    const statuses: number[] = []
    for (let attempt = 0; attempt < 11; attempt++) {
      statuses.push((await authRequest(
        "/api/auth/sign-in/email",
        { ip, body: { email: "nobody@test.invalid", password: PASSWORD } },
        { env: limiterEnv },
      )).status)
    }
    expect(statuses.slice(0, 10)).not.toContain(429)
    expect(statuses[10]).toBe(429)
  })
})

describe("AUTH-2 email identity and operator surfaces", () => {
  it("reads slack.client_secret while every unknown key stays refused", () => {
    expect(decideSecretRead(SLACK_CLIENT_SECRET_KEY)).toEqual({ allowed: true, key: SLACK_CLIENT_SECRET_KEY })
    expect(decideSecretRead(GITHUB_TOKEN_KEY)).toEqual({ allowed: true, key: GITHUB_TOKEN_KEY })
    expect(decideSecretRead("slack.client_id")).toEqual({ allowed: false, reason: "not-readable" })
    expect(decideSecretRead("openai.api_key")).toEqual({ allowed: false, reason: "not-readable" })
    expect(decideSecretRead("")).toEqual({ allowed: false, reason: "invalid-key" })
  })

  it("writes only slack.client_secret through the audited operator route", async () => {
    const signed = await signUpVerified("operator@test.invalid")
    const adminEnv: TenancyAdminEnv = {
      TENANCY: db(),
      OPERATOR_TOKEN: "test-token",
      SETTINGS: env.SETTINGS,
      BETTER_AUTH_SECRET: AUTH_SECRET,
      APP_ORIGIN: ORIGIN,
    }
    const secret = "slack-client-secret-value"
    const call = (key: unknown, value: unknown, token: string | null = "test-token") =>
      tenancyAdminRoute(
        new Request(`${ORIGIN}/api/tenants/${signed.tenantID}/secrets`, {
          method: "POST",
          headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            "content-type": "application/json",
          },
          body: JSON.stringify({ key, value }),
        }),
        adminEnv,
        new URL(`${ORIGIN}/api/tenants/${signed.tenantID}/secrets`),
      )

    const logged: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    try {
      const written = await call(SLACK_CLIENT_SECRET_KEY, secret)
      expect(written?.status).toBe(200)
      if (!written) throw new Error("operator write was not handled")
      expect(await written.json()).toEqual({ ok: true, key: SLACK_CLIENT_SECRET_KEY })
      expect(logged.some((line) => line.includes("tenancy.admin.secret") && line.includes('"action":"write"'))).toBe(true)
      expect(logged.every((line) => !line.includes(secret))).toBe(true)
    } finally {
      spy.mockRestore()
    }

    // Readable now, through the Settings DO policy.
    const read = await env.SETTINGS.getByName(agentSettingsName({ tenantID: signed.tenantID, agentID: signed.agentID }))
      .fetch("https://settings/secrets/get", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: SLACK_CLIENT_SECRET_KEY }),
      })
    expect(await read.json()).toEqual({ value: secret })

    // A different key is refused and never reaches the vault.
    const refused = await call("slack.client_id", "not-a-secret")
    expect(refused?.status).toBe(403)
    expect((await call(SLACK_CLIENT_SECRET_KEY, secret, null))?.status).toBe(401)
    const keys = await env.SETTINGS.getByName(agentSettingsName({ tenantID: signed.tenantID, agentID: signed.agentID }))
      .fetch("https://settings/secrets")
    expect((await keys.json() as { keys: string[] }).keys).not.toContain("slack.client_id")
  })

  it("resets an owner password through the operator backstop", async () => {
    const signed = await signUpVerified("backstop@test.invalid")
    const adminEnv: TenancyAdminEnv = {
      TENANCY: db(),
      OPERATOR_TOKEN: "test-token",
      BETTER_AUTH_SECRET: AUTH_SECRET,
      APP_ORIGIN: ORIGIN,
    }
    const path = `/api/tenants/${signed.tenantID}/owner/password-reset`
    const request = (token: string | null) =>
      tenancyAdminRoute(
        new Request(ORIGIN + path, {
          method: "POST",
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
        adminEnv,
        new URL(ORIGIN + path),
      )

    expect((await request(null))?.status).toBe(401)
    const response = await request("test-token")
    expect(response?.status).toBe(200)
    if (!response) throw new Error("operator reset was not handled")
    const { resetToken } = (await response.json()) as { resetToken?: string }
    expect(resetToken).toEqual(expect.any(String))
    expect((await authRequest("/api/auth/reset-password", { body: { newPassword: NEW_PASSWORD, token: resetToken } })).status).toBe(200)
    expect((await signIn(signed.email, NEW_PASSWORD)).status).toBe(200)
  })

  it("rejects a tenant id that leaves no room for its default agent id", async () => {
    expect(validDefaultAgentTenantID("t".repeat(56))).toBe(true)
    expect(validDefaultAgentTenantID("t".repeat(57))).toBe(false)
    const longID = "t".repeat(57)
    const response = await tenancyAdminRoute(
      new Request(`${ORIGIN}/api/tenants`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: JSON.stringify({ id: longID, slackTeamID: "T-LONG", name: "Too long" }),
      }),
      { TENANCY: db(), OPERATOR_TOKEN: "test-token" },
      new URL(`${ORIGIN}/api/tenants`),
    )
    expect(response?.status).toBe(400)
    expect(await response?.json()).toMatchObject({ error: expect.stringContaining("56") })
    // Refused before any row exists.
    expect(await db().prepare("SELECT id FROM tenants WHERE id = ?1").bind(longID).first()).toBeNull()
  })

  it("declares the Slack sign-in configuration", () => {
    expect(env.SLACK_CLIENT_ID).toBe("test-slack-client-id")
    expect(env.SLACK_REDIRECT_URI).toBe(`${ORIGIN}/api/auth/slack/callback`)
    expect(env.SLACK_REDIRECT_ALLOWLIST).toBe("")
  })

  it("never logs a verification, reset or vault token", async () => {
    const email = "quiet@test.invalid"
    const box = mailbox()
    const logged: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    try {
      await signUp(email, box)
      const verificationToken = tokenFromMailbox(box, "/verify-email")
      await verify(verificationToken, box)
      await authRequest("/api/auth/request-password-reset", { body: { email } }, { mailbox: box })
      const resetToken = tokenFromMailbox(box, "/reset-password")
      await authRequest("/api/auth/reset-password", { body: { newPassword: NEW_PASSWORD, token: resetToken } })
      for (const token of [verificationToken, resetToken, NEW_PASSWORD]) {
        expect(logged.some((line) => line.includes(token))).toBe(false)
      }
    } finally {
      spy.mockRestore()
    }
  })
})
