import { providerChannel, waitForProviderPoll } from "../src/provider-channel/routes"
import type { Env } from "../src/env"
import { ephemeralChat } from "../src/provider-channel/ephemeral"
import { Settings } from "../src/settings-do"
import { Conversation } from "../src/conversation"
import { sha256Hex } from "../src/control-auth"
import { WORK_RUN_TRANSFER_SOURCE_PATH } from "../src/work-run-transfer"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error SQL file loaded as raw text by Vite.
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { AgentProviderStore } from "../src/agent-provider-store"
import { agentSettingsName } from "../src/vault"
import { keyPath, manageProviderKeys } from "../src/provider-channel/keys"
import { channelPriceVersion } from "../src/provider-channel/pricing"

const db = env.TENANCY as D1Database

it("distinguishes a missing rate limiter from an exhausted provider bucket", async () => {
  const url = new URL("https://example.test/v1/models")
  const reply = (bindings: Partial<Env>) => providerChannel(new Request(url), bindings as Env, url)
  expect((await reply({})).status).toBe(503)
  expect((await reply({ API_RATE_LIMIT: { limit: async () => ({ success: false }) } })).status).toBe(429)
})

const home = { tenantID: "work", agentID: "primary" }
const actor = {
  kind: "session" as const, sessionID: "session", userID: "owner", email: "owner@example.test",
  setCookieHeaders: new Headers(),
  binding: { ...home, sessionID: "session", userID: "owner", slackTeamID: null, createdAt: 1, revokedAt: null },
}
const settings = env.SETTINGS.getByName(agentSettingsName(home))
const upstream = "synthetic-personal-key"
const url = "https://provider.test"
const draft = { mode: "model", dailyRequests: 3, expiresDays: 1, name: "Unit", expectedRevision: "initial" }
type Keys = { secret: string; revision: string; aliases: { model: string; agent: string }; keys: { id: string; usedToday: number }[] }
const completion = () => Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 } } })

function manage(method = "GET", body?: object, agent = home, scope = "initial") {
  const request = new Request(url + keyPath, { method, body: JSON.stringify(body),
    headers: { "x-aboiteau-session-id": "session", "x-aboiteau-agent-scope": scope } })
  return manageProviderKeys(request, env, actor, { agent, scope: "initial" })
}

async function create(input: Partial<typeof draft> = {}) {
  const res = await manage("POST", { ...draft, ...input })
  expect(res.status).toBe(200)
  return res.json<Keys>()
}

function send(secret: string, path: string, input?: object, idempotencyKey = crypto.randomUUID() as string) {
  return SELF.fetch(url + "/v1/" + path, { method: input ? "POST" : "GET", body: JSON.stringify(input),
    headers: { authorization: "Bearer " + secret, "content-type": "application/json", "idempotency-key": idempotencyKey,
      "cf-connecting-ip": "192.0.2." + fixtureID } })
}

beforeAll(async () => {
  await applyMigration(db, authMigration)
  await db.prepare(`INSERT INTO "user" (id,name,email,email_verified) VALUES ('owner','Owner','owner@example.test',1),('other','Other','other@example.test',1)`).run()
  await db.prepare(`INSERT INTO tenants (id,slack_team_id,name,created_at,owner_user_id)
    VALUES ('work',NULL,'Mine',1,'owner'),('second',NULL,'Other',1,'other'),('default','TWORK','Work',2,NULL)`).run()
  await db.prepare(`INSERT INTO agents (id,tenant_id,name,created_at)
    VALUES ('primary','work','Original',1),('another','second','Sibling',2),('default','default','Team',3)`).run()
})

let fixtureID = 0
beforeEach(async () => {
  fixtureID++
  await runInDurableObject(settings, (_object, state) => state.storage.deleteAll())
  await db.prepare("UPDATE agents SET created_at=1 WHERE id='primary'").run()
  await db.prepare('UPDATE "user" SET email_verified=1 WHERE id=?1').bind("owner").run()
  const store = new AgentProviderStore(settings, home, env.VAULT_MASTER_KEY)
  await store.save(await store.load(), "openai", { id: "cred_test", integrationID: "openai", active: true, label: "Provider",
    value: { type: "key", key: upstream } })
  vi.stubGlobal("fetch", vi.fn(async (_request: Request) => completion()))
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it("denies bearer/session fallback and applies live ownership, exact scope and revision", async () => {
  for (const key of ["test-token", "test-mcp", upstream]) expect((await send(key, "models")).status).toBe(401)
  expect((await manage("GET", undefined, { tenantID: "default", agentID: "default" })).status).toBe(403)
  expect((await manage("POST", draft, { tenantID: "second", agentID: "another" })).status).toBe(403)
  expect((await manage("POST", draft, home, "wrong")).status).toBe(403)
  const keys = await create()
  expect((await manage("POST", draft)).status).toBe(409)
  const list = await (await manage()).text()
  for (const value of [upstream, keys.secret, "hash", actor.email]) expect(list).not.toContain(value)
  expect(await (await send(keys.secret, "models")).json()).toMatchObject({ data: [{ id: keys.aliases.model }] })
  const changed = keys.secret.replace(".work.primary.", ".second.another.")
  expect((await send(changed, "models")).status).toBe(401)
  const revoke = { id: keys.keys[0]?.id, expectedRevision: keys.revision }
  expect((await manage("DELETE", revoke)).status).toBe(200)
  expect((await send(keys.secret, "models")).status).toBe(401)
})

it("quarantines a key when verified ownership or agent incarnation changes", async () => {
  const key = await create()
  await db.prepare("UPDATE agents SET created_at=555 WHERE id='primary'").run()
  expect((await send(key.secret, "models")).status).toBe(401)
  await db.prepare("UPDATE agents SET created_at=1 WHERE id='primary'").run()
  expect((await send(key.secret, "models")).status).toBe(401)
  const next = await create({ expectedRevision: (await (await manage()).json<Keys>()).revision })
  await db.prepare('UPDATE "user" SET email_verified=0 WHERE id=?1').bind("owner").run()
  expect((await send(next.secret, "models")).status).toBe(401)
  expect((await manage()).status).toBe(403)
})

it("returns one attributed completion across retries, charges once and applies a durable daily limit", async () => {
  const { secret, aliases } = await create({ dailyRequests: 1 })
  const input = { model: aliases.model, messages: [{ role: "user", content: "fixture" }] }
  let sent: unknown
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => { sent = await request.json(); return completion() }))
  const submit = () => send(secret, "chat/completions", input, "repeat")
  const [one, two] = await Promise.all([submit(), submit()])
  const output = await one.json()
  expect(output).toMatchObject({ choices: [{ message: { content: "done" } }], usage: { total_tokens: 120 } })
  expect(await two.json()).toEqual(output)
  expect(fetch).toHaveBeenCalledTimes(1)
  const upstreamRequest = vi.mocked(fetch).mock.calls[0]?.[0]
  expect(upstreamRequest).toBeInstanceOf(Request)
  if (!(upstreamRequest instanceof Request)) throw new Error("Expected upstream")
  expect(upstreamRequest.headers.get("authorization")).toBe("Bearer " + upstream)
  expect(upstreamRequest.url).toBe("https://api.openai.com/v1/chat/completions")
  expect(sent).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none", service_tier: "default", store: false, messages: input.messages })
  expect((await send(secret, "chat/completions", { ...input, max_completion_tokens: 5 }, "repeat")).status).toBe(409)
  expect((await send(secret, "chat/completions", input)).status).toBe(429)
  const usage = await (await settings.fetch("https://settings/usage/today")).json<{ costUSD: number }>()
  expect(usage).toMatchObject({ reservedUSD: 0, input: 100, output: 20 })
  expect(usage.costUSD).toBeCloseTo(0.00001625, 9)
}, 15_000)

it("pins catalog pricing and price version on the provider-channel reserve request", async () => {
  const { secret, aliases } = await create()
  vi.stubGlobal("fetch", vi.fn(async () => completion()))
  const original = Settings.prototype.fetch
  const reserveBodies: unknown[] = []
  const spy = vi.spyOn(Settings.prototype, "fetch").mockImplementation(async function (this: Settings, request: Request) {
    if (new URL(request.url).pathname === "/usage/reserve") reserveBodies.push(await request.clone().json())
    return original.call(this, request)
  })
  try {
    expect((await send(secret, "chat/completions", {
      model: aliases.model, messages: [{ role: "user", content: "fixture" }],
    })).status).toBe(200)
  } finally {
    spy.mockRestore()
  }
  expect(reserveBodies).toHaveLength(1)
  expect(reserveBodies[0]).toMatchObject({
    costUSD: 0.266,
    pricing: {
      kind: "broker-call", guarantee: "broker-pre-call", model: "openai/gpt-6-luna",
      priceVersion: channelPriceVersion, worstCaseUSD: 0.265572, basis: "catalog-worst-case-v1",
    },
  })
})

it("limits Response retrieval to the originating key, including background calls", async () => {
  const a = await create()
  const b = await create({ expectedRevision: a.revision })
  const posted = await send(a.secret, "responses", { input: "hello", model: a.aliases.model, background: true })
  const receipt = await posted.json<{ id: string }>()
  expect(receipt.id).toMatch(/^resp_/)
  const path = "responses/" + receipt.id
  expect((await send(b.secret, path)).status).toBe(404)
  expect((await send(b.secret, path + "/cancel", {})).status).toBe(404)
  await vi.waitFor(async () => expect(await (await send(a.secret, path)).json()).toMatchObject({ status: "completed" }), { timeout: 8000 })
  const privateResponse = await send(a.secret, "responses", { input: "private", model: a.aliases.model, store: false })
  const { id } = await privateResponse.json<{ id: string }>()
  expect(id).toMatch(/^resp_/)
  expect((await send(a.secret, "responses/" + id)).status).toBe(404)
}, 15_000)

it("rejects capability confusion, invalid input, oversized bodies and budget exhaustion before inference", async () => {
  const { secret, aliases } = await create()
  expect((await send(secret, "responses", { input: "hello", model: aliases.agent })).status).toBe(404)
  expect((await send(secret, "responses", { input: "hello", model: aliases.model, url: "https://invalid.test" })).status).toBe(400)
  expect((await send(secret, "responses", { input: "x".repeat(66_000), model: aliases.model })).status).toBe(413)
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 0.01 }) })
  expect((await send(secret, "responses", { input: "hello", model: aliases.model })).status).toBe(429)
  expect(fetch).not.toHaveBeenCalled()
}, 12_000)

async function expectRefusedModel(secret: string, model: string, code?: string) {
  const submitted = await send(secret, "responses", { input: "hello", model })
  const { id } = await submitted.json<{ id: string }>()
  await vi.waitFor(async () => {
    const result = await (await send(secret, "responses/" + id)).json()
    expect(result).toMatchObject({ status: "failed", ...(code ? { error: { code } } : {}) })
  }, { timeout: 5000 })
}

it("does not dispatch a model call while an acknowledged unknown liability remains", async () => {
  const { secret, aliases } = await create()
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 1 }) })
  await runInDurableObject(settings, async (_object, ctx) => {
    await ctx.storage.put("operator-reconciliation:receipt:synthetic-unknown", { kind: "acknowledged_unknown" })
  })

  await expectRefusedModel(secret, aliases.model, "budget_unavailable")
  expect(fetch).not.toHaveBeenCalled()
  const usage = await (await settings.fetch("https://settings/usage/today")).json<{ reservedUSD: number; historicalUsageUnreconciled: boolean }>()
  expect(usage).toMatchObject({ reservedUSD: 0, historicalUsageUnreconciled: true })
})

it("rechecks unresolved liabilities at provider egress after reserving", async () => {
  const { secret, aliases } = await create()
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 1 }) })
  const original = Settings.prototype.fetch
  let usageReads = 0
  vi.spyOn(Settings.prototype, "fetch").mockImplementation(async function (this: Settings, request: Request) {
    if (new URL(request.url).pathname === "/usage/today" && ++usageReads === 2) {
      const ctx = (this as unknown as { ctx: DurableObjectState }).ctx
      await ctx.storage.put("operator-reconciliation:receipt:synthetic-unknown", { kind: "acknowledged_unknown" })
    }
    return original.call(this, request)
  })

  await expectRefusedModel(secret, aliases.model)
  expect(fetch).not.toHaveBeenCalled()
  const usage = await (await settings.fetch("https://settings/usage/today")).json<{ reservedUSD: number; historicalUsageUnreconciled: boolean }>()
  expect(usage).toMatchObject({ reservedUSD: 0, historicalUsageUnreconciled: true })
})

it("retains an uncertain usage hold without repeating the provider call", async () => {
  const { secret, aliases } = await create()
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 0.266 }) })
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: upstream } }, { status: 502 })))
  const submit = () => send(secret, "responses", { input: "hello", model: aliases.model }, "lost")
  for (const response of [await submit(), await submit()]) {
    const body = await response.json()
    expect(body).toMatchObject({ status: "failed", error: { code: "usage_unknown" } })
    expect(JSON.stringify(body)).not.toContain(upstream)
  }
  expect((await send(secret, "responses", { input: "another", model: aliases.model })).status).toBe(429)
  const usage = await (await settings.fetch("https://settings/usage/today")).json()
  expect(usage).toMatchObject({ reservedUSD: 0.266, costUSD: 0 })
  expect(fetch).toHaveBeenCalledTimes(1)
}, 10_000)

it("serializes the settled provider reply on both SSE routes", async () => {
  const { secret, aliases } = await create()
  const opts = { model: aliases.model, stream: true }
  const chat = await send(secret, "chat/completions", { ...opts, messages: [{ role: "user", content: "hello" }] })
  expect(chat.headers.get("content-type")).toMatch(/^text\/event-stream/)
  const events = await chat.text()
  expect(events).toContain('"content":"done"')
  expect(events.trim().endsWith("data: [DONE]")).toBe(true)
  const sent = await send(secret, "responses", { ...opts, input: "hello" })
  expect(sent.headers.get("content-type")).toMatch(/^text\/event-stream/)
  const sse = await sent.text()
  expect(sse).toContain("response.completed")
  expect(sse).toContain('"delta":"done"')
}, 12_000)

type AgentScenario = "approval" | "cancel" | "replay" | "revoked"
function fixtureTurn(id: string, scenario: AgentScenario, cancelled: boolean) {
  const state = cancelled ? "cancelled" : scenario === "replay" ? "completed" : "running"
  const attention = !cancelled && scenario === "approval" ? "approval" : undefined
  return Response.json({ turn: { id, state, attention } })
}

function agentFixture(scenario: AgentScenario) {
  const turn = "turn_" + crypto.randomUUID()
  const requests: { path: string; key: string | null; body: unknown }[] = []
  let cancelled = false
  vi.spyOn(Conversation.prototype, "fetch").mockImplementation(async request => {
    const path = new URL(request.url).pathname
    const key = request.headers.get("x-conversation-key")
    requests.push({ path, key, body: request.body ? await request.json() : undefined })
    if (path === "/message" && scenario === "replay") return Response.json({ error: "admission_in_progress" }, { status: 409 })
    if (path.startsWith("/message")) return Response.json({ turn: { id: turn } })
    if (path.endsWith("/cancel")) { cancelled = true; return Response.json({ ok: true }) }
    if (path === "/questions") return Response.json({ questions: [] })
    if (path === "/turns/" + turn) return fixtureTurn(turn, scenario, cancelled)
    if (path === "/delete") return Response.json({ ok: true })
    if (path === WORK_RUN_TRANSFER_SOURCE_PATH + turn) {
      const reply = "final from fixture"
      return Response.json({ source: { turnID: turn, finishedAt: Date.now(), replySHA256: await sha256Hex(reply) }, reply })
    }
    throw new Error("Unexpected route")
  })
  return { turn, requests }
}

it.each<AgentScenario>(["approval", "cancel", "replay", "revoked"])("isolates an agent turn on %s", async scenario => {
  const fixture = agentFixture(scenario)
  const key = await create({ mode: "agent" })
  const input = { model: key.aliases.agent, input: "fixture", background: true }
  const posted = await send(key.secret, "responses", input, "one")
  const { id } = await posted.json<{ id: string }>()
  expect(id).toMatch(/^resp_/)
  const path = "responses/" + id
  await vi.waitFor(() => expect(fixture.requests[0]?.path).toBe("/message"), { timeout: 5000 })
  if (scenario === "cancel") expect((await send(key.secret, path + "/cancel", {})).status).toBe(200)
  if (scenario === "revoked") {
    expect((await manage("DELETE", { expectedRevision: key.revision, id: key.keys[0]?.id })).status).toBe(200)
    expect((await send(key.secret, path)).status).toBe(401)
  }
  const expected = {
    approval: { status: "failed", error: { code: "requires_action" } },
    cancel: { status: "cancelled" },
    replay: { status: "completed", output: [{ content: [{ text: "final from fixture" }] }] },
  }
  if (scenario !== "revoked") {
    await vi.waitFor(async () => expect(await (await send(key.secret, path)).json()).toMatchObject(expected[scenario]),
      { timeout: 12_000, interval: 400 })
  }
  const { requests, turn } = fixture
  if (scenario !== "replay") {
    await vi.waitFor(() => expect(requests.some(r => r.path === "/turns/" + turn + "/cancel")).toBe(true), { timeout: 6000 })
  } else {
    expect(requests.find(r => r.path === "/message/replay")?.body).toEqual(requests[0]?.body)
    expect(await (await send(key.secret, "responses", input, "one")).json()).toMatchObject({ id, status: "completed" })
  }
  await vi.waitFor(() => expect(requests.some(r => r.path === "/delete")).toBe(true), { timeout: 5000 })
  assertSingleAgentTurn(requests)
}, 20_000)

function assertSingleAgentTurn(requests: ReturnType<typeof agentFixture>["requests"]) {
  expect(requests.filter(r => r.path === "/message")).toHaveLength(1)
  expect(new Set(requests.map(r => r.key)).size).toBe(1)
  expect(requests[0]?.key).toMatch(/^tenant:work:agent:primary:\/provider-turn-/)
  expect(requests[0]?.body).toMatchObject({ delivery: "queue", idempotencyKey: requests[0]?.key?.split("/provider-turn-")[1] })
  expect(requests.some(r => r.path.startsWith("/questions/") || r.path.includes("permission"))).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
}

it("requires explicit operator opt-in for each capability", async () => {
  const { enabledModes } = await import("../src/provider-channel/keys")
  for (const value of [undefined, "", "yes", "ALL", "agent,model"]) {
    expect(enabledModes({ PROVIDER_CHANNEL_MODES: value })).toEqual({ model: false, agent: false })
  }
  expect(enabledModes({ PROVIDER_CHANNEL_MODES: "agent" })).toEqual({ model: false, agent: true })
  expect(enabledModes({ PROVIDER_CHANNEL_MODES: "model" })).toEqual({ model: true, agent: false })
})

it("includes the provider's long-context multiplier and rejects inconsistent cache counts", async () => {
  const { secret, aliases } = await create()
  const request = () => send(secret, "responses", { input: "fixture", model: aliases.model })
  function mockUsage(prompt: number, written: number) {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fixture" } }],
      usage: { prompt_tokens: prompt, completion_tokens: 40, total_tokens: prompt + 40,
        prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: written } },
    })))
  }
  mockUsage(300_000, 10_000)
  expect(await (await request()).json()).toMatchObject({ status: "completed" })
  const usage = await (await settings.fetch("https://settings/usage/today")).json<{ costUSD: number }>()
  expect(usage.costUSD).toBeCloseTo(0.06044, 9)
  mockUsage(1000, 501)
  expect(await (await request()).json()).toMatchObject({ status: "failed", error: { code: "usage_unknown" } })
}, 12_000)

const promptMarker = "synthetic-prompt-keep-out-of-storage"
const replyMarker = "synthetic-reply-keep-out-of-storage"
const errorMarker = "synthetic-error-keep-out-of-storage"
const attempt = () => new Date().toISOString().slice(0, 10) + "." + crypto.randomUUID()

async function privateAttempt(mode = "model") {
  const keys = await create({ mode, dailyRequests: 2 })
  const credentialSHA256 = await sha256Hex(upstream)
  const proof = {
    schemaVersion: 1, ...home, keyID: keys.keys[0]?.id, credentialSHA256, expiresAt: Date.now() + 60_000,
    model: "gpt-6-luna", endpoint: "https://api.openai.com/v1/chat/completions",
    profile: "text-only", upstream: "qualified", platform: "qualified",
  }
  const id = attempt()
  const input = { model: keys.aliases.model, messages: [{ role: "user", content: promptMarker }], store: false }
  const request = (body = {}, key = id) => new Request(url + "/v1/ephemeral/chat/completions", {
    method: "POST", body: JSON.stringify({ ...input, ...body }),
    headers: { "idempotency-key": key, authorization: "Bearer " + keys.secret, "content-type": "application/json" },
  })
  const run = (body = {}, change = {}, key = id) => ephemeralChat(request(body, key), env, async () => ({ ...proof, ...change }))
  return { request, run, proof, id }
}

async function retainedMetadata() {
  const entries = await runInDurableObject(settings, async (_, ctx) => [...(await ctx.storage.list()).entries()])
  const saved = JSON.stringify(entries)
  for (const marker of [promptMarker, replyMarker, errorMarker, upstream]) {
    expect(saved).not.toContain(marker)
    expect(saved).not.toContain(await sha256Hex(marker))
  }
  expect(saved).not.toContain("chatcmpl-")
  return (await settings.fetch("https://settings/usage/today")).json()
}

function syntheticSuccess() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: replyMarker } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
}

it("qualifies private text-only execution before admission and registers no hosted route", async () => {
  const { run, request } = await privateAttempt()
  expect((await SELF.fetch(request())).status).toBe(404)
  expect((await ephemeralChat(request(), env)).status).toBe(403)
  for (const change of [{ tenantID: "sibling" }, { agentID: "sibling" }, { keyID: crypto.randomUUID() },
    { credentialSHA256: "f".repeat(64) }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 2 * 86_400_000 },
    { model: "unreviewed" }, { endpoint: "http://example.test" }, { platform: "unknown" }, { upstream: "unknown" },
    { profile: "tools" }, { extra: true }]) expect((await run({}, change)).status).toBe(403)
  for (const body of [{ model: "unknown" }, { store: true }, { store: undefined }, { tools: [] },
    { stream: true }, { background: true }, { messages: [{ role: "tool", content: "output" }] }]) {
    expect((await run(body)).status).toBe(400)
  }
  for (const key of [promptMarker, "2000-01-01." + crypto.randomUUID()]) expect((await run({}, {}, key)).status).toBe(400)
  expect(await (await manage()).json()).toMatchObject({ keys: [{ usedToday: 0 }] })
  expect(fetch).not.toHaveBeenCalled()
})

it("does not use an agent grant for private inference", async () => {
  const { run } = await privateAttempt("agent")
  expect((await run()).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it("returns private text once, accounts, and never replays content or spends twice", async () => {
  const { run, id } = await privateAttempt()
  vi.stubGlobal("fetch", vi.fn(async () => syntheticSuccess()))
  const response = await run()
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.text()).toContain(replyMarker)
  expect((await run()).status).toBe(409)
  expect((await run({ messages: [{ role: "user", content: "changed" }] })).status).toBe(409)
  expect((await run({}, {}, id.toUpperCase())).status).toBe(409)
  expect(fetch).toHaveBeenCalledTimes(1)
  const outbound = vi.mocked(fetch).mock.calls[0]?.[0] as Request
  expect(await outbound.json()).toMatchObject({ store: false, stream: false, messages: [{ content: promptMarker }] })
  expect(await retainedMetadata()).toMatchObject({ reservedUSD: 0, input: 100, output: 20 })
  expect((await run({}, {}, attempt())).status).toBe(200)
  expect((await run({}, {}, attempt())).status).toBe(429)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each(["rejection", "interruption", "unknown"])("keeps content out of receipts on private %s", async scenario => {
  const { run } = await privateAttempt()
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (scenario === "interruption") throw new Error(errorMarker)
    return Response.json({ error: errorMarker }, { status: scenario === "rejection" ? 400 : 502 })
  }))
  const logs = vi.spyOn(console, "log").mockImplementation(() => {})
  const result = await run()
  expect(result.status).toBe(scenario === "rejection" ? 403 : 503)
  expect(await result.text()).not.toContain(errorMarker)
  expect((await run()).status).toBe(409)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await retainedMetadata()).toMatchObject({ costUSD: 0, reservedUSD: scenario === "rejection" ? 0 : 0.266 })
  for (const marker of [promptMarker, errorMarker, upstream]) expect(JSON.stringify(logs.mock.calls)).not.toContain(marker)
})

it("rechecks privacy eligibility after the hold and after inference", async () => {
  const { request, proof } = await privateAttempt()
  let reads = 0
  const pre = await ephemeralChat(request(), env, async () => ++reads === 1 ? proof : null)
  expect(pre.status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
  expect(await retainedMetadata()).toMatchObject({ reservedUSD: 0 })
  let allowed = true
  vi.stubGlobal("fetch", vi.fn(async () => { allowed = false; return syntheticSuccess() }))
  const post = await ephemeralChat(request({}, attempt()), env, async () => allowed ? proof : null)
  expect(post.status).toBe(403)
  expect(await post.text()).not.toContain(replyMarker)
  expect(await retainedMetadata()).toMatchObject({ reservedUSD: 0, input: 100, output: 20 })
})

it("quarantines private settlement after a dropped charge acknowledgement without redispatch", async () => {
  const { run } = await privateAttempt()
  const receive = Settings.prototype.fetch
  let committed = false
  vi.spyOn(Settings.prototype, "fetch").mockImplementation(async function (this: Settings, request) {
    const response = await receive.call(this, request)
    if (request.url !== "https://settings/usage") return response
    committed = response.ok
    return new Response(errorMarker, { status: 503 })
  })
  vi.stubGlobal("fetch", vi.fn(async () => syntheticSuccess()))
  const result = await run()
  expect(result.status).toBe(503)
  expect(committed).toBe(true)
  const diagnostic = await result.text()
  for (const marker of [promptMarker, replyMarker, errorMarker]) expect(diagnostic).not.toContain(marker)
  expect((await run()).status).toBe(409)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await retainedMetadata()).toMatchObject({ reservedUSD: 0.266, input: 100, output: 20 })
})

it("does not dispatch private calls when spending is refused or credentials changed", async () => {
  const { run, proof, request } = await privateAttempt()
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 0.01 }) })
  expect((await run()).status).toBe(429)
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 1 }) })
  let reads = 0
  const res = await ephemeralChat(request({}, attempt()), env, async () => {
    if (++reads === 2) {
      const store = new AgentProviderStore(settings, home, env.VAULT_MASTER_KEY)
      const current = await store.load()
      await store.save(current, "openai", current.credentials[0])
    }
    return proof
  })
  expect(reads).toBe(2)
  expect(res.status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
  expect(await retainedMetadata()).toMatchObject({ reservedUSD: 0 })
})

it("polls once early, then each second, and stops at the foreground deadline or abort", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  try {
    const controller = new AbortController()
    const wait = { signal: controller.signal, deadline: Date.now() + 120_000 }
    const first = waitForProviderPoll(wait)
    await vi.advanceTimersByTimeAsync(99)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(await first).toBe(true)

    const repeat = { ...wait, polled: true }
    const next = waitForProviderPoll(repeat)
    await vi.advanceTimersByTimeAsync(999)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await next).toBe(true)

    vi.setSystemTime(wait.deadline - 50)
    const last = waitForProviderPoll(repeat)
    await vi.advanceTimersByTimeAsync(50)
    expect(await last).toBe(false)
    expect(await waitForProviderPoll(repeat)).toBe(false)

    const cancelled = waitForProviderPoll({ ...wait, deadline: Date.now() + 5000 })
    controller.abort()
    await vi.advanceTimersByTimeAsync(100)
    expect(await cancelled).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
