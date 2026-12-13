import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error Worker test harness loads the production SQL as text.
import migration from "../migrations/0002_auth_identity.sql?raw"
import { normalizeAgentName } from "../src/agent-name"
import { workspaceFeatures } from "../src/workspace-features"
import { agentNameRoute } from "../src/agent-name-route"
import { ProviderFixture } from "./helpers/agent-providers"
import { providerRevisionHeader, liveModelHeader } from "../src/agent-provider-route"
import { AgentProviderStore, providerAccountKey } from "../src/agent-provider-store"
import { agentSettingsName, DEFAULT_AGENT } from "../src/vault"
import { applyMigration } from "./helpers/tenancy-schema"

const db = env.TENANCY as D1Database
const home = { tenantID: "mine", agentID: "personal" }
const actor = {
  kind: "session" as const, sessionID: "session", userID: "owner", email: "owner@example.test",
  setCookieHeaders: new Headers(),
  binding: { ...home, sessionID: "session", userID: "owner", slackTeamID: null, createdAt: 1, revokedAt: null },
}
const stub = env.SETTINGS.getByName(agentSettingsName(home))
const secret = "synthetic-personal-openai-key"
const completion = (content: string) => Response.json({ choices: [{ finish_reason: "stop", message: { content } }] })
const suggestion = () => send("POST", {}, home, "/suggest")

function send(method = "GET", body?: object, target = home, suffix = "") {
  const request = new Request("https://local.test/api/agent/name" + suffix, { method, body: JSON.stringify(body) })
  return agentNameRoute(request, env, actor, { agent: target, features: workspaceFeatures(env, target.tenantID) })
}

async function connect() {
  const runtime = new ProviderFixture()
  runtime.namingModels = ["gpt-4o-mini", "gpt-6-luna", "large-model"]
  await runtime.install(providerAccountKey(home))
  const store = new AgentProviderStore(stub, home, env.VAULT_MASTER_KEY)
  await store.save(await store.load(), "openai", {
    id: "cred_synthetic", integrationID: "openai", active: true, label: "Private provider",
    value: { type: "key", key: secret },
  })
  return runtime
}

beforeAll(async () => {
  await applyMigration(db, migration)
  await db.prepare(`INSERT INTO "user" (id,name,email,email_verified) VALUES ('owner','Owner','owner@example.test',1)`).run()
  await db.prepare(`INSERT INTO tenants (id,slack_team_id,name,created_at,owner_user_id)
    VALUES ('mine',NULL,'Mine',1,'owner'),('default','TWORK','Work',2,NULL)`).run()
  await db.prepare(`INSERT INTO agents (id,tenant_id,name,created_at)
    VALUES ('personal','mine','Original',1),('second','mine','Sibling',2),('default','default','Team',3)`).run()
})

beforeEach(async () => {
  await runInDurableObject(stub, (_object, state) => state.storage.deleteAll())
  await db.prepare("UPDATE agents SET name='Original' WHERE id='personal'").run()
  await db.prepare(`UPDATE "user" SET email_verified=1 WHERE id='owner'`).run()
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected outbound request") }))
})
afterEach(() => vi.unstubAllGlobals())

it("normalizes human labels independently of agent IDs and rejects unsafe or oversized strings", () => {
  expect(normalizeAgentName("  Rene\u0301   North ")).toBe("René North")
  expect(normalizeAgentName("🌲".repeat(64))).toBe("🌲".repeat(64))
  for (const invalid of ["🌲".repeat(65), "\nNorth", "North\u202eSouth", " ", "...", false]) {
    expect(normalizeAgentName(invalid)).toBeUndefined()
  }
})

it("updates the exact verified owner by compare-and-set without invoking a provider", async () => {
  const next = { expectedName: "Original", name: "  Blue    River " }
  expect(await (await send("PUT", next)).json()).toEqual({ name: "Blue River", canRename: true, suggestionAvailable: false })
  expect((await send("PUT", next)).status).toBe(409)
  expect((await send("PUT", next, { ...home, agentID: "second" })).status).toBe(403)
  expect(await (await send()).json()).toMatchObject({ name: "Blue River" })
  expect((await send("PUT", { ...next, name: "x".repeat(5000) })).status).toBe(400)
  expect((await send("PUT", { ...next, agentID: "second" })).status).toBe(400)
  await db.prepare(`UPDATE "user" SET email_verified=0 WHERE id='owner'`).run()
  expect((await send("PUT", { name: "No", expectedName: "Blue River" })).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it("treats an authorized shared grant as read-only and never falls back to an operator key", async () => {
  expect(await (await send("GET", undefined, DEFAULT_AGENT)).json()).toEqual({ name: "Team", canRename: false, suggestionAvailable: false })
  expect((await send("PUT", { expectedName: "Team", name: "No" }, DEFAULT_AGENT)).status).toBe(403)
  expect((await send("POST", {}, DEFAULT_AGENT, "/suggest")).status).toBe(403)
  expect((await suggestion()).status).toBe(503)
  expect(fetch).not.toHaveBeenCalled()
})

it("uses only a fixed small-model request on explicit action and never saves its result", async () => {
  await connect()
  const outbound = vi.fn(async (_request: Request) => completion("Copper Fox"))
  vi.stubGlobal("fetch", outbound)
  expect(await (await send()).json()).toMatchObject({ suggestionAvailable: true })
  expect((await send("POST", { prompt: "alternate" }, home, "/suggest")).status).toBe(400)
  expect(outbound).not.toHaveBeenCalled()
  expect(await (await suggestion()).json()).toEqual({ name: "Copper Fox" })
  expect(outbound).toHaveBeenCalledTimes(1)
  const request = outbound.mock.calls[0]?.[0]
  expect(request?.url).toBe("https://api.openai.com/v1/chat/completions")
  expect(request?.headers.get("authorization")).toBe("Bearer " + secret)
  expect(request?.redirect).toBe("manual")
  const body = await request?.text()
  expect(JSON.parse(body ?? "")).toEqual({
    stream: false, model: "gpt-4o-mini", max_completion_tokens: 16, messages: [{ role: "user", content: expect.any(String) }],
  })
  for (const privateValue of [secret, actor.email, actor.sessionID, "Original", home.agentID]) expect(body).not.toContain(privateValue)
  expect(await (await send()).json()).toMatchObject({ name: "Original" })
})

it("rejects unsafe and unbounded replies and hides authentication errors while preserving manual edits", async () => {
  await connect()
  for (const reply of [completion("<script>"), completion("A".repeat(20_000)), new Response(secret, { status: 401 })]) {
    vi.stubGlobal("fetch", async () => reply)
    const response = await suggestion()
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain(secret)
  }
  expect((await send("PUT", { expectedName: "Original", name: "Moss" })).status).toBe(200)
})

it("serializes prepaid daily slots per agent and rejects global quota calls", async () => {
  const url = "https://settings/agent-name-quota"
  const init = { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", expectedVersion: 0 }),
    headers: { [providerRevisionHeader]: "0", [liveModelHeader]: "gpt-4o-mini" } }
  const runs = await Promise.all(Array.from({ length: 12 }, () => stub.fetch(url, init)))
  expect(runs.filter(result => result.status === 204)).toHaveLength(10)
  expect(runs.filter(result => result.status === 429)).toHaveLength(2)
  await connect()
  expect((await suggestion()).status).toBe(429)
  expect(fetch).not.toHaveBeenCalled()
  const other = env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
  expect((await other.fetch(url, init)).status).toBe(204)
  expect((await env.SETTINGS.getByName("global").fetch(url, init)).status).toBe(403)
})

const controls = () => send("GET", undefined, home, "/suggest")
const update = (model: string, limit: number, expectedVersion: number) =>
  send("PUT", { model, limit, expectedVersion }, home, "/suggest")
const generate = (model: string, expectedVersion: number) =>
  send("POST", { model, expectedVersion }, home, "/suggest")

it("lists only live low-cost models on demand, persists the exact choice and charges only explicit attempts", async () => {
  const runtime = await connect()
  expect((await send()).ok).toBe(true)
  expect(runtime.requests).toEqual([])
  const initial = await (await controls()).json<{ models: { id: string }[]; resetAt: number }>()
  expect(initial.models.map(item => item.id)).toEqual(["gpt-4o-mini", "gpt-6-luna"])
  expect(initial.resetAt % 86_400_000).toBe(0)
  expect(initial).toMatchObject({ model: "gpt-4o-mini", used: 0, limit: 10, version: 0 })
  expect((await update("large-model", 1, 0)).status).toBe(400)
  expect((await update("gpt-6-luna", 11, 0)).status).toBe(400)
  expect(await (await update("gpt-6-luna", 1, 0)).json()).toMatchObject({ model: "gpt-6-luna", limit: 1, version: 1 })
  expect((await update("gpt-4o-mini", 2, 0)).status).toBe(409)
  expect((await suggestion()).status).toBe(409)
  expect((await generate("gpt-4o-mini", 1)).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
  const outbound = vi.fn(async (_request: Request) => completion("River"))
  vi.stubGlobal("fetch", outbound)
  expect(await (await generate("gpt-6-luna", 1)).json()).toEqual({ name: "River" })
  expect(await outbound.mock.calls[0]?.[0]?.json()).toMatchObject({
    model: "gpt-6-luna", reasoning_effort: "none", max_completion_tokens: 16, stream: false,
  })
  expect((await generate("gpt-6-luna", 1)).status).toBe(429)
  expect(outbound).toHaveBeenCalledTimes(1)
  expect(await (await controls()).json()).toMatchObject({ used: 1, limit: 1 })
})

it("never substitutes unavailable models, permits disabling during outages and keeps manual naming free", async () => {
  const runtime = await connect()
  runtime.namingModels = ["gpt-6-luna"]
  expect((await generate("gpt-4o-mini", 0)).status).toBe(503)
  expect((await update("gpt-4o-mini", 0, 0)).ok).toBe(true)
  expect((await update("gpt-4o-mini", 10, 1)).status).toBe(503)
  expect((await update("gpt-6-luna", 1, 1)).status).toBe(200)
  runtime.offline = true
  expect((await generate("gpt-6-luna", 2)).status).toBe(503)
  expect(await (await update("gpt-6-luna", 0, 2)).json()).toMatchObject({ used: 0, limit: 0, models: [] })
  expect((await send("PUT", { name: "Atlas", expectedName: "Original" })).ok).toBe(true)
  runtime.offline = false
  expect((await generate("gpt-6-luna", 3)).status).toBe(429)
  expect(fetch).not.toHaveBeenCalled()
})

it("migrates existing counts and preserves spent slots after edits, uncertain outcomes and midnight", async () => {
  await connect()
  const now = Date.now()
  const day = Math.floor(now / 86_400_000)
  await runInDurableObject(stub, (_instance, ctx) => ctx.storage.put("agent-name-suggestions", { day, count: 2 }))
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    expect(await (await controls()).json()).toMatchObject({ limit: 10, used: 2, version: 0 })
    const outbound = vi.fn(async () => new Response("failure", { status: 503 }))
    vi.stubGlobal("fetch", outbound)
    expect((await suggestion()).status).toBe(503)
    expect(await (await update("gpt-6-luna", 3, 0)).json()).toMatchObject({ used: 3, limit: 3 })
    expect((await generate("gpt-6-luna", 1)).status).toBe(429)
    expect(outbound).toHaveBeenCalledTimes(1)
    clock.mockReturnValue((day + 1) * 86_400_000)
    expect(await (await controls()).json()).toMatchObject({ model: "gpt-6-luna", used: 0, limit: 3, version: 1 })
  } finally { clock.mockRestore() }
})
