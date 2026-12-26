import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test"
import { expect } from "vitest"
import worker from "../../src/index"
import type { Env } from "../../src/env"
import { ensureSessionBinding } from "../../src/auth-session"
import { readSlackMappings } from "../../src/agent-access-grant"
import { type AgentRef, conversationKey } from "../../src/tenancy"
import { DEFAULT_AGENT } from "../../src/vault"
import { AGENT_PREFERENCES_PATH, type AgentPreferences } from "../../src/agent-preferences"

type Login = { email: string; userID: string; sessionID: string; cookie: string }
type View = { binding: AgentRef | null; agentScope: string; agents: AgentRef[]; csrfToken: string }
const switchPath = "/api/session/agent"
const operatorPath = "/api/tenants/default/agents/default/browser-access"

/** Finish deferred registry writes before tests inspect or remove their own records. */
export async function browserRequest(env: Env, request: Request) {
  const context = createExecutionContext()
  const response = await worker.fetch(request, env, context)
  await waitOnExecutionContext(context)
  return response
}

export function browser(env: Env, login: Login) {
  const origin = env.APP_ORIGIN ?? ""
  const send = (path: string, init: RequestInit) => browserRequest(env, new Request(origin + path, init))
  const read = async () => (await send("/api/session", { headers: { cookie: login.cookie } })).json<View>()
  const call = (view: View, path: string, value?: object, method = value ? "POST" : "GET") => send(path, {
    method, body: JSON.stringify(value), headers: {
      cookie: login.cookie, origin, "x-csrf-token": view.csrfToken, "x-aboiteau-session-id": login.sessionID,
      "x-aboiteau-agent-scope": view.agentScope, "content-type": "application/json",
    },
  })
  const admin = (method: string, value: object) => send(operatorPath, {
    method, headers: { authorization: "Bearer test-token", "content-type": "application/json" }, body: JSON.stringify(value),
  })
  return { read, call, admin }
}

async function share(db: D1Database, login: Login, home: AgentRef, admin: ReturnType<typeof browser>["admin"]) {
  await db.prepare("INSERT INTO tenants VALUES ('default','TSWITCH','Shared',10,NULL)").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('default','default','Shared agent',11)").run()
  await db.prepare("INSERT INTO channel_bindings VALUES ('TSWITCH','CONE','default',12), ('TSWITCH','CTWO','default',13)").run()
  const { channelHash } = await readSlackMappings(db)
  const saved = await admin("PUT", { expectedRevision: "initial", ...home, email: login.email,
    userID: login.userID, slackTeamID: "TSWITCH", channelHash })
  expect(saved.status).toBe(200)
  return saved.json<{ revision: string }>()
}

async function editShared(view: View, call: ReturnType<typeof browser>["call"], home: AgentRef) {
  const read = async () => (await call(view, AGENT_PREFERENCES_PATH)).json<AgentPreferences>()
  const { workspaceRepo, workspaceBranch, pollSeconds, streaming, model, version } = await read()
  const policy = { maxContainers: 1, dailyBudgetUSD: 1, permissions: { allow: ["pwd"], ask: [], deny: [] } }
  const saved = await call(view, AGENT_PREFERENCES_PATH, { workspaceRepo, workspaceBranch, pollSeconds, streaming, model,
    expectedVersion: version, policy }, "PUT")
  expect(saved.status).toBe(200)
  expect(await read()).toMatchObject(policy)
  const get = (key: string) => call(view, "/api/conversations/" + encodeURIComponent(key))
  expect((await get(conversationKey(DEFAULT_AGENT, "work-existing"))).ok).toBe(true)
  const shared = encodeURIComponent(conversationKey(DEFAULT_AGENT, "work-existing"))
  const events = await call(view, "/api/conversations/" + shared + "/events")
  expect(events.status).toBe(204)
  expect(events.body).toBeNull()
  expect((await get("legacy")).status).toBe(403)
  expect((await get(conversationKey(home, "work-existing"))).status).toBe(403)
  expect((await get(conversationKey({ ...DEFAULT_AGENT, agentID: "sibling" }, "work-existing"))).status).toBe(403)
}

export async function exerciseSwitch(env: Env, user: Login, second: Login, home: AgentRef) {
  const { read, call, admin } = browser(env, user)
  const initial = await read()
  expect(initial.agents).toHaveLength(1)
  await verifyProviderScope(call, initial)
  const receipt = await share(env.TENANCY as D1Database, user, home, admin)
  expect((await read()).agents).toHaveLength(2)
  expect((await call({ ...initial, csrfToken: "" }, switchPath, DEFAULT_AGENT)).status).toBe(403)
  expect((await call(initial, switchPath, DEFAULT_AGENT)).status).toBe(200)
  const team = await read()
  expect(team.binding).toMatchObject(DEFAULT_AGENT)
  expect((await call(initial, "/api/agent/provider-keys")).status).toBe(409)
  expect((await call(team, "/api/agent/provider-keys")).status).toBe(403)
  expect(team.csrfToken).not.toBe(initial.csrfToken)
  expect((await call(initial, AGENT_PREFERENCES_PATH)).status).toBe(409)
  expect((await call(initial, switchPath, home)).status).toBe(409)
  expect((await call({ ...team, csrfToken: initial.csrfToken }, switchPath, home)).status).toBe(403)
  await editShared(team, call, home)
  await verifyManagement(call, team, initial, home)
  await ensureSessionBinding(env, { id: second.sessionID, userId: second.userID })
  const other = browser(env, second)
  const personal = await other.read()
  expect(personal.binding).toMatchObject(home)
  expect(await (await other.call(personal, AGENT_PREFERENCES_PATH)).json()).toMatchObject({ dailyBudgetUSD: 0 })
  expect((await admin("DELETE", { expectedRevision: receipt.revision })).ok).toBe(true)
  expect((await call(team, AGENT_PREFERENCES_PATH)).status).toBe(403)
  expect((await call(team, "/api/agent/automations")).status).toBe(403)
  expect((await call(team, "/api/agent/name")).status).toBe(403)
  const shared = encodeURIComponent(conversationKey(DEFAULT_AGENT, "work-existing"))
  expect((await call(team, "/api/conversations/" + shared + "/turns/example/reply")).status).toBe(403)
  expect((await read()).binding).toBeNull()
  expect((await call(team, switchPath, home)).status).toBe(200)
  expect((await read()).binding).toMatchObject(home)
  expect((await call(initial, AGENT_PREFERENCES_PATH)).status).toBe(409)
}


async function verifyProviderScope(call: ReturnType<typeof browser>["call"], view: View) {
  const path = "/api/agent/provider-keys"
  const list = await (await call(view, path)).json<{ revision: string }>()
  expect(list.revision).toBe("initial")
  const draft = { name: "Private client", expiresDays: 1, dailyRequests: 1, mode: "agent", expectedRevision: list.revision }
  expect((await call({ ...view, csrfToken: "" }, path, draft)).status).toBe(403)
  const issued = await call(view, path, draft)
  expect(issued.status).toBe(200)
  expect(issued.headers.get("cache-control")).toContain("no-store")
  const { secret, keys, revision } = await issued.json<{ secret: string; keys: { id: string }[]; revision: string }>()
  expect(secret).toMatch(/^sk-aboiteau\./)
  expect(await (await call(view, path)).text()).not.toContain(secret)
  expect((await call(view, path, { id: keys[0]?.id, expectedRevision: revision }, "DELETE")).status).toBe(200)
}

async function verifyManagement(call: ReturnType<typeof browser>["call"], team: View, initial: View, home: AgentRef) {
  const label = "/api/agent/name"
  const schedules = "/api/agent/automations"
  const rename = { name: "New agent", expectedName: "Shared agent" }
  expect((await call(initial, schedules)).status).toBe(409)
  expect((await call(initial, label, rename, "PUT")).status).toBe(409)
  expect(await (await call(team, label)).json()).toEqual({ name: "Shared agent", canRename: false, suggestionAvailable: false })
  expect((await call(team, label, rename, "PUT")).status).toBe(403)
  expect((await call(team, label + "/suggest", {})).status).toBe(403)
  const key = conversationKey(DEFAULT_AGENT, "work-schedule")
  const path = (key: string) => "/api/conversations/" + encodeURIComponent(key) + "/workspace/automation"
  const { scope } = await (await call(team, path(key))).json<{ scope: { profileID: string } }>()
  const draft = { task: "Check changes", expectedProfileID: scope.profileID, expectedBindingID: null,
    expectedRevision: null, expectedRuleID: null, enabled: false, timeZone: "UTC", localTime: "12:00" }
  const created = await call(team, path(key), draft, "PUT")
  expect(created.status).toBe(200)
  const { rule } = await created.json<{ rule: { ruleID: string; revision: number } }>()
  expect(await (await call(team, schedules)).json()).toMatchObject({ items: [{ conversation: key }] })
  const fence = { expectedRevision: rule.revision, expectedRuleID: rule.ruleID }
  expect((await call(team, path(conversationKey(home, "other")), fence, "DELETE")).status).toBe(403)
  expect((await call(initial, path(key), fence, "DELETE")).status).toBe(409)
  expect((await call({ ...team, csrfToken: "" }, path(key), fence, "DELETE")).status).toBe(403)
  expect((await call(team, path(key), fence, "DELETE")).status).toBe(200)
}
