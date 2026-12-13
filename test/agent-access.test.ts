import { env, runInDurableObject, SELF } from "cloudflare:test"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import { grantStoreRoute, readSlackMappings } from "../src/agent-access-grant"
import { getActiveAccess, getAgentAccess, switchAgent } from "../src/agent-access"
import { ensureSessionBinding, readAuthBinding, revokeAuthBinding, type AuthActor } from "../src/auth-session"
import { agentSettingsName, DEFAULT_AGENT } from "../src/vault"
import { authorizeWorkspace, can } from "../src/workspace-authorization"
import type { Env } from "../src/env"
import { applyMigration } from "./helpers/tenancy-schema"

const db = env.TENANCY as D1Database
const path = "https://harness.test/api/tenants/default/agents/default/browser-access"
const target = env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
const home = { tenantID: "personal", agentID: "personal-default" }
const recipient = { ...home, userID: "owner-a", email: "fixture@example.test", slackTeamID: "TSHARED", channelHash: "" }
const original = () => ({ ...recipient, expectedRevision: "initial" })
type Browser = Extract<AuthActor, { kind: "session" }>

function admin(method: string, body?: object, token = "test-token", url = path) {
  return SELF.fetch(url, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
  })
}

async function grant(expectedRevision = "initial") {
  const saved = await admin("PUT", { ...recipient, expectedRevision })
  expect(saved.status).toBe(200)
  return saved.json<{ revision: string }>()
}

async function login(userID = recipient.userID): Promise<Browser> {
  const sessionID = crypto.randomUUID()
  const binding = await ensureSessionBinding(env, { id: sessionID, userId: userID })
  expect(binding).not.toBeNull()
  return { kind: "session", userID, email: recipient.email, sessionID, binding, setCookieHeaders: new Headers() }
}

function select(actor: Browser, choice: object, scope = "initial", sessionID = actor.sessionID) {
  const request = new Request("https://harness.test/api/session/agent", {
    method: "POST", body: JSON.stringify(choice),
    headers: { "x-aboiteau-agent-scope": scope, "x-aboiteau-session-id": sessionID },
  })
  return switchAgent(request, env, actor)
}

beforeAll(async () => {
  await applyMigration(db, authMigration)
  await db.prepare(`INSERT INTO "user" (id,name,email,email_verified) VALUES
    ('owner-a','One','fixture@example.test',1),('owner-b','Two','other@example.test',1)`).run()
  await db.prepare(`INSERT INTO tenants (id,slack_team_id,name,created_at,owner_user_id) VALUES
    ('default','TSHARED','Slack workspace',1,NULL),('personal',NULL,'Personal',2,'owner-a'),
    ('other',NULL,'Other',3,'owner-b')`).run()
  await db.prepare(`INSERT INTO agents (id,tenant_id,name,created_at) VALUES
    ('default','default','Team bot',1),('personal-default','personal','Personal bot',2),
    ('other-default','other','Other bot',3),('different','personal','Another',4)`).run()
  await db.prepare("INSERT INTO channel_bindings VALUES ('TSHARED','CTEAM','default',1),('TSHARED','CWORK','default',2)").run()
  recipient.channelHash = (await readSlackMappings(db)).channelHash
})

beforeEach(async () => {
  await runInDurableObject(target, async (_instance, state) => state.storage.deleteAll())
  await db.prepare("UPDATE tenants SET owner_user_id=NULL,slack_team_id='TSHARED' WHERE id='default'").run()
  await db.prepare("DELETE FROM channel_bindings WHERE channel_id='CNEW'").run()
  await db.prepare("UPDATE agents SET created_at=1 WHERE id='default'").run()
  await db.prepare('UPDATE "user" SET email_verified=1 WHERE id=?1').bind(recipient.userID).run()
})

describe("operator grant", () => {
  it("accepts only API bearer, one target, and an exact verified recipient", async () => {
    expect((await admin("PUT", original(), "mcp-token")).status).toBe(401)
    expect((await admin("POST", original)).status).toBe(405)
    expect((await admin("PUT", original(), "test-token", path.replace("agents/default", "agents/other"))).status).toBe(404)
    for (const change of [{ email: "other@example.test" }, { slackTeamID: "TOTHER" }, { agentID: "different" }, { userID: "owner-b" }]) {
      expect((await admin("PUT", { ...original(), ...change })).status).toBe(409)
    }
    await db.prepare('UPDATE "user" SET email_verified=0 WHERE id=?1').bind(recipient.userID).run()
    expect((await admin("PUT", original())).status).toBe(409)
    expect(await (await admin("GET")).json()).toMatchObject({ revision: "initial", grant: null, updatedAt: null, mappings: { channelCount: 2, channelHash: recipient.channelHash } })
  })

  it("pins both channels at preflight and rejects changes before or after the grant", async () => {
    const add = () => db.prepare("INSERT INTO channel_bindings VALUES ('TSHARED','CNEW','default',3)").run()
    await add()
    expect((await admin("PUT", original())).status).toBe(409)
    await db.prepare("DELETE FROM channel_bindings WHERE channel_id='CNEW'").run()
    await grant()
    const actor = await login()
    expect((await select(actor, DEFAULT_AGENT)).ok).toBe(true)
    await add()
    expect((await getActiveAccess(env, actor)).active).toBeNull()
    await db.prepare("DELETE FROM channel_bindings WHERE channel_id='CNEW'").run()
    expect(await (await admin("GET")).json()).toMatchObject({ grant: null })
  })

  it("fails closed on D1 failure without erasing an existing grant", async () => {
    const { revision } = await grant()
    const failure = await runInDurableObject(target, async (_instance, state) => {
      const broken = { prepare() { throw new Error("D1 unavailable") } }
      return grantStoreRoute(new Request("https://settings/agent-access/grant"), state.storage, broken)
        .then(() => false, () => true)
    })
    expect(failure).toBe(true)
    expect(await (await admin("GET")).json()).toMatchObject({ revision, grant: { channelCount: 2, channelHash: recipient.channelHash } })
  })

  it("serializes concurrent grants, rejects overwrite and stale revoke, and keeps a redacted receipt", async () => {
    const writes = await Promise.all([admin("PUT", original()), admin("PUT", original())])
    expect(writes.map(result => result.status).sort()).toEqual([200, 409])
    const read = await admin("GET")
    expect(read.headers.get("cache-control")).toContain("no-store")
    const state = await read.json<{ revision: string }>()
    expect(state).toMatchObject({ grant: { ...home, userID: recipient.userID, slackTeamID: "TSHARED" } })
    expect(JSON.stringify(state)).not.toContain(recipient.email)
    expect((await admin("PUT", { ...recipient, expectedRevision: state.revision })).status).toBe(409)
    expect((await admin("DELETE", { expectedRevision: "initial" })).status).toBe(409)
    const saved = await runInDurableObject(target, async (_instance, ctx) => [...(await ctx.storage.list({ prefix: "browser-access" })).values()])
    expect(saved).toHaveLength(2)
    expect(saved).toContainEqual(expect.objectContaining({ revision: state.revision, action: "grant", previousRevision: "initial" }))
    expect(JSON.stringify(saved)).not.toContain(recipient.email)
    expect(await db.prepare("SELECT * FROM channel_bindings").first()).toMatchObject({ channel_id: "CTEAM", agent_id: "default" })
    expect(await db.prepare("SELECT owner_user_id FROM tenants WHERE id='default'").first()).toEqual({ owner_user_id: null })
  })
})

describe("session-private agent choice", () => {
  it("binds CHS capabilities to the current workspace and denies stale or revoked selections", async () => {
    const { revision } = await grant()
    const actor = await login()
    const resolve = (scope: string) => authorizeWorkspace(new Request(path, {
      headers: { "x-aboiteau-agent-scope": scope, "x-aboiteau-session-id": actor.sessionID },
    }), env as unknown as Env, actor)
    const personal = await resolve("initial")
    if (personal instanceof Response) throw new Error("missing owner")
    expect(personal.actor).toMatchObject({ type: "session", userId: actor.userID, workspaceId: home.tenantID })
    expect(can(personal, "agent.rename")).toBe(true)
    expect(can({ ...personal, agent: DEFAULT_AGENT }, "agent.rename")).toBe(false)
    expect(can({ ...personal, actor: { ...personal.actor, capabilities: new Set() } }, "work.use")).toBe(false)
    expect((await select(actor, DEFAULT_AGENT)).ok).toBe(true)
    expect(await resolve("initial")).toMatchObject({ status: 409 })
    const { agentScope } = await getActiveAccess(env, actor)
    const shared = await resolve(agentScope)
    if (shared instanceof Response) throw new Error("missing grant")
    expect(can(shared, "agent.configure")).toBe(true)
    expect(can(shared, "approvals.persist")).toBe(false)
    expect(can(shared, "members.manage")).toBe(false)
    expect((await admin("DELETE", { expectedRevision: revision })).ok).toBe(true)
    expect(await resolve(agentScope)).toMatchObject({ status: 403 })
  })

  it("starts personal, switches by exact revision, and isolates users and new logins", async () => {
    await grant()
    const actor = await login()
    const initial = await getAgentAccess(env, actor)
    expect(initial).toEqual({ active: home, agentScope: "initial", agents: [
      { ...home, role: "owner", workspaceName: "Personal", personal: true, slack: false, name: "Personal bot" },
      { ...DEFAULT_AGENT, role: "legacy", personal: false, slack: true, name: "Team bot" },
    ] })
    expect((await select(actor, DEFAULT_AGENT, "initial", "stale")).status).toBe(409)
    expect((await select(actor, { ...DEFAULT_AGENT, tenantID: "other" })).status).toBe(403)
    const attempts = await Promise.all([select(actor, DEFAULT_AGENT), select(actor, DEFAULT_AGENT)])
    expect(attempts.map(result => result.status).sort()).toEqual([200, 409])
    const switched = await getAgentAccess(env, actor)
    expect(switched.active).toEqual(DEFAULT_AGENT)
    expect(switched.agentScope).not.toBe("initial")
    expect((await select(actor, home)).status).toBe(409)
    expect(await getActiveAccess(env, actor)).toEqual({ active: DEFAULT_AGENT, agentScope: switched.agentScope, role: "legacy" })
    expect(await getAgentAccess(env, await login())).toEqual(initial)
    const other = await login("owner-b")
    expect((await getAgentAccess(env, other)).agents).toHaveLength(1)
    expect((await select(other, DEFAULT_AGENT)).status).toBe(403)
    expect(await readAuthBinding(env, home, actor.sessionID)).toEqual(actor.binding)
    expect(await readAuthBinding(env, DEFAULT_AGENT, actor.sessionID)).toBeNull()
  })

  it("requires explicit recovery from revocation even after the operator re-grants access", async () => {
    const { revision } = await grant()
    const actor = await login()
    expect((await select(actor, DEFAULT_AGENT)).ok).toBe(true)
    const { agentScope } = await getActiveAccess(env, actor)
    const revoked = await admin("DELETE", { expectedRevision: revision })
    expect(revoked.ok).toBe(true)
    expect(await getActiveAccess(env, actor)).toEqual({ active: null, agentScope })
    expect((await select(actor, DEFAULT_AGENT, agentScope)).status).toBe(403)
    await grant((await revoked.json<{ revision: string }>()).revision)
    expect(await getActiveAccess(env, actor)).toEqual({ active: null, agentScope })
    expect((await select(actor, home, agentScope)).ok).toBe(true)
    expect((await getActiveAccess(env, actor)).active).toEqual(home)
    expect((await select(actor, DEFAULT_AGENT, agentScope)).status).toBe(409)
  })

  it("keeps personal access and explicit recovery available if the shared queue fails", async () => {
    await grant()
    const actor = await login()
    const unavailable = { TENANCY: env.TENANCY, SETTINGS: { getByName(name: string) {
      if (name === agentSettingsName(DEFAULT_AGENT)) throw new Error("Shared store unavailable")
      return env.SETTINGS.getByName(name)
    } } }
    expect((await getActiveAccess(unavailable, actor)).active).toEqual(home)
    expect((await getAgentAccess(unavailable, actor)).active).toEqual(home)
    expect((await select(actor, DEFAULT_AGENT)).ok).toBe(true)
    await expect(getActiveAccess(unavailable, actor)).rejects.toThrow("Shared store unavailable")
    const { active, agentScope } = await getAgentAccess(unavailable, actor)
    expect(active).toBeNull()
    const request = new Request("https://harness.test/api/session/agent", {
      method: "POST", body: JSON.stringify(home),
      headers: { "x-aboiteau-agent-scope": agentScope, "x-aboiteau-session-id": actor.sessionID },
    })
    expect((await switchAgent(request, unavailable, actor)).ok).toBe(true)
    expect((await getActiveAccess(env, actor)).active).toEqual(home)
  })

  it("does not select after revocation of the underlying session binding", async () => {
    await grant()
    const actor = await login()
    await revokeAuthBinding(env, home, actor.sessionID)
    expect((await select(actor, DEFAULT_AGENT)).status).toBe(403)
  })

  it.each([
    "UPDATE tenants SET owner_user_id='owner-b' WHERE id='default'",
    "UPDATE tenants SET slack_team_id='TCHANGED' WHERE id='default'",
    "UPDATE agents SET created_at=123 WHERE id='default'",
    "UPDATE user SET email_verified=0 WHERE id='owner-a'",
  ])("invalidates an active grant on identity change: %s", async sql => {
    await grant()
    const actor = await login()
    expect((await select(actor, DEFAULT_AGENT)).ok).toBe(true)
    await db.prepare(sql).run()
    expect((await getActiveAccess(env, actor)).active).toBeNull()
    expect(await (await admin("GET")).json()).toMatchObject({ grant: null })
    expect((await admin("PUT", original())).status).toBe(409)
  })
})
