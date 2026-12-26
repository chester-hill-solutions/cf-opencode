import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL file loaded as raw text by Vite.
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { ConversationStore } from "../src/state"
import { ConversationUsage } from "../src/conversation/usage"
import { AgentProviderStore } from "../src/agent-provider-store"
import { agentSettingsName } from "../src/vault"
import { accountStateKey } from "../src/tenancy"
import { authenticateProvider } from "../src/provider-channel/keys"
import { channelModel } from "../src/provider-channel/types"
import { jobPath, jobPrefix, providerSettingsRoute } from "../src/provider-channel/jobs"
import { brokerRequest } from "../src/provider-channel/broker-egress"
import { brokerModel, eligibleBroker } from "../src/provider-channel/broker"
import { defaultSettings } from "../src/settings"
import { brokerConfig } from "../src/provider-proxy-config"

const isolated = { ...env, PROVIDER_CHANNEL_MODES: "brokered-agent" }
const db = env.TENANCY as D1Database
const home = { tenantID: "broker", agentID: "first" }
const settings = env.SETTINGS.getByName(agentSettingsName(home))
const marker = "synthetic-agent-vault-only"
const endpoint = "http://provider.aboiteau/v1/chat/completions"
const model = "openai/" + channelModel

function setMode(instance: unknown, mode = "brokered-agent") {
  Object.defineProperty(instance, "env", { configurable: true, value: { ...env, PROVIDER_CHANNEL_MODES: mode } })
}

beforeAll(async () => {
  await applyMigration(db, authMigration)
  await db.prepare(`INSERT INTO "user" (id,name,email,email_verified) VALUES ('owner','Owner','owner@example.test',1)`).run()
  await db.prepare(`INSERT INTO tenants (id,name,created_at,owner_user_id) VALUES ('broker','Home',1,'owner')`).run()
  await db.prepare(`INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('first','broker','First',1)`).run()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

const manage = (input: object, method = "POST") => settings.fetch("https://settings/provider-channel/manage", {
  method, body: JSON.stringify({ userID: "owner", input }),
})

async function issue() {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  })))
  await runInDurableObject(settings, async (instance, ctx) => {
    setMode(instance)
    await ctx.storage.deleteAll()
  })
  const store = new AgentProviderStore(settings, home, env.VAULT_MASTER_KEY)
  await store.save(await store.load(), "openai", { id: "cred_test", integrationID: "openai", active: true, label: "test",
    value: { type: "key", key: marker } })
  const configured = await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ model, workspaceRepo: "" }) })
  expect(configured.ok).toBe(true)
  const created = await manage({ name: "Unit", mode: "agent", expiresDays: 1, dailyRequests: 4, expectedRevision: "initial" })
  const { secret, revision } = await created.json<{ secret: string; revision: string }>()
  expect(secret).toMatch(/^sk-aboiteau-isolated\./)
  const auth = () => authenticateProvider(isolated, new Request("https://fixture.invalid", { headers: { authorization: "Bearer " + secret } }))
  const grant = await auth()
  if (grant instanceof Response) throw new Error("missing grant")
  const revoke = () => manage({ id: grant.id, expectedRevision: revision }, "DELETE")
  return { auth, grant, store, revoke }
}

async function fixture() {
  const credentials = await issue()
  const { grant } = credentials
  const id = "resp_" + "a".repeat(32) + crypto.randomUUID().replaceAll("-", "")
  const record = { kind: "responses", id, alias: grant.alias, status: "queued", background: true, store: true, created: Math.floor(Date.now() / 1000) }
  const job = env.SETTINGS.getByName(jobPrefix + id)
  const proof = await runInDurableObject(job, async (instance, ctx) => {
    setMode(instance)
    const request = new Request("https://settings" + jobPath, { method: "POST", body: JSON.stringify({
      action: "submit", grant, submission: { record, input: { prompt: "Hello" }, digest: "fixture" },
    }) })
    const response = await providerSettingsRoute(request, ctx, isolated)
    expect(await response?.json()).toEqual(record)
    // Keep the job at the dispatched boundary without running an alarm.
    await ctx.storage.deleteAlarm()
    const saved = await ctx.storage.get<{ broker: { token: string; scope: { conversationID: string } }; model: string }>("provider-job")
    if (saved?.model !== brokerModel) throw new Error("missing broker configuration")
    await ctx.storage.put("provider-job", { ...saved, submitted: true, record: { ...record, status: "in_progress" } })
    return saved.broker
  })
  const key = proof.scope.conversationID
  const call = (extra = {}, token = proof.token, target = key) => brokerRequest(isolated, target, new Request(endpoint, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-synthetic": "untrusted" },
    body: JSON.stringify({ model: channelModel, messages: [{ role: "user", content: "Hello" }], stream: true, ...extra }),
  }))
  return { ...credentials, key, call, job, token: proof.token }
}

async function usageSourceKeys() {
  return runInDurableObject(settings, async (_instance, ctx) =>
    [...(await ctx.storage.list({ prefix: "usage-source:" })).keys()])
}

it("binds inference and billing to one job, one model and the current vault revision", async () => {
  const { call, key, token, store } = await fixture()
  expect((await call({}, "prx_" + "0".repeat(64))).status).toBe(401)
  expect((await call({}, token, key.replace("first", "another"))).status).toBe(403)
  expect((await call({ model: "unexpected" })).status).toBe(403)
  expect((await call({ service_tier: "priority" })).status).toBe(400)
  expect(fetch).not.toHaveBeenCalled()
  const sourcesBeforeSend = await usageSourceKeys()
  const response = await call()
  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain("done")
  expect(body).not.toContain(marker)
  const responseID = /"id":"chatcmpl-([^"]+)"/.exec(body)?.[1]
  expect(responseID).toBeTruthy()
  const outbound = vi.mocked(fetch).mock.calls[0]?.[0] as Request
  expect(outbound.url).toBe("https://api.openai.com/v1/chat/completions")
  expect(outbound.headers.get("authorization")).toBe("Bearer " + marker)
  expect(outbound.headers.has("x-synthetic")).toBe(false)
  expect(outbound.redirect).toBe("manual")
  expect(await outbound.json()).toMatchObject({ model: channelModel, n: 1, stream: false, store: false })
  const ledger = await (await settings.fetch("https://settings/usage/today")).json<{ costUSD: number; reservedUSD: number }>()
  expect(ledger.costUSD).toBeGreaterThan(0)
  expect(ledger.reservedUSD).toBe(0)
  const sourcesAfterSend = await usageSourceKeys()
  const addedSources = sourcesAfterSend.filter(source => !sourcesBeforeSend.includes(source))
  expect(addedSources).toHaveLength(1)
  expect(JSON.parse((addedSources[0] ?? "").slice("usage-source:".length))).toEqual([
    "provider-" + responseID, responseID, responseID,
  ])
  await store.save(await store.load(), "openai")
  expect((await call()).status).toBe(403)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await usageSourceKeys()).toEqual(sourcesAfterSend)
})

it("blocks cancelled, revoked and downgraded jobs before calling upstream", async () => {
  const { auth, call, revoke, job } = await fixture()
  const sourcesBeforeSend = await usageSourceKeys()
  await runInDurableObject(settings, instance => setMode(instance, "both"))
  expect(await auth()).toBeInstanceOf(Response)
  expect((await call()).status).toBe(403)
  await runInDurableObject(settings, instance => setMode(instance))
  await runInDurableObject(job, (_instance, ctx) => ctx.storage.put("cancel", true))
  expect((await call()).status).toBe(403)
  await runInDurableObject(job, (_instance, ctx) => ctx.storage.delete("cancel"))
  expect((await revoke()).ok).toBe(true)
  expect((await call()).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
  expect(await usageSourceKeys()).toEqual(sourcesBeforeSend)
})

it("a cancelled job cannot spend after loading its Vault key", async () => {
  const { call, job } = await fixture()
  const load = AgentProviderStore.prototype.load
  const read = vi.spyOn(AgentProviderStore.prototype, "load").mockImplementationOnce(async function (this: AgentProviderStore) {
    const snapshot = await load.call(this)
    await runInDurableObject(job, (_instance, ctx) => ctx.storage.put("cancel", true))
    return snapshot
  })
  const response = await call()
  expect(read).toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  expect(response.ok).toBe(false)
  const ledger = await (await settings.fetch("https://settings/usage/today")).json<{ costUSD: number; reservedUSD: number }>()
  expect(ledger.reservedUSD).toBe(0)
  expect(ledger.costUSD).toBe(0)
})

it("caps parallel grants independently of usage reported by the sandbox", async () => {
  const { call } = await fixture()
  const responses = await Promise.all(Array.from({ length: 10 }, () => call()))
  expect(responses.filter(r => r.status === 200)).toHaveLength(8)
  expect(fetch).toHaveBeenCalledTimes(8)
})

async function prepare(key: string, supported: boolean, snapshot: boolean, requiredBrowser = false) {
  await env.CHECKPOINTS.put(accountStateKey(home), "synthetic-seeded-secret")
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance, ctx) => {
    setMode(instance)
    if (snapshot) await ctx.storage.put("snapshot", { id: "legacy", size: 1 })
    const calls: string[] = []
    let startup: ContainerStartupOptions | undefined
    let config: { model?: string; brokerToken?: string } | undefined
    const container = {
      running: false, images: { base: "fixture" },
      async inspect() { return { labels: startup?.labels } },
      async interceptOutboundHttp(host: string) { calls.push(host) },
      async setInactivityTimeout() {},
      start(options: ContainerStartupOptions) { calls.push("start"); this.running = true; startup = options },
      getTcpPort: () => ({
        async fetch(input: Request | string) {
          const request = typeof input === "string" ? new Request(input) : input
          const path = new URL(request.url).pathname
          calls.push(path)
          if (path === "/status") return Response.json({ initialized: false })
          if (path === "/configure") {
            config = await request.json()
            return Response.json({ ok: true, broker: supported ? "v1" : undefined })
          }
          if (path === "/start") return Response.json(accountingPolicyStart)
          if (path === "/opencode/api/config") return Response.json(accountingPolicyConfig)
          if (path.endsWith("/health")) return Response.json({ ok: true })
          return new Response(null, { status: 404 })
        },
      }),
    }
    Object.defineProperty(ctx, "container", { configurable: true, value: container })
    const internal = instance as unknown as { readiness: { prepare(): Promise<unknown> }; startOptions(): ContainerStartupOptions }
    const start = internal.startOptions.bind(internal)
    internal.startOptions = () => {
      const options = start()
      return { ...options, env: { ...options.env, CRAB_BROWSER_REQUIRED: requiredBrowser ? "1" : "0",
        CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_ACCESS_CLIENT_SECRET: "synthetic-browser" } }
    }
    const failure = await internal.readiness.prepare().then(() => null, (error: Error) => error.message)
    return { failure, startup, config, calls }
  })
}

it("boots without Internet, account seeds or credential sync and exposes only a scoped token", async () => {
  const { key, token } = await fixture()
  const result = await prepare(key, true, false)
  expect(result.failure).toBeNull()
  expect(result.calls.slice(0, 2)).toEqual(["provider.aboiteau", "start"])
  expect(result.startup?.enableInternet).toBe(false)
  expect(Object.keys(result.startup?.env ?? {})).toEqual(["CONTROL_TOKEN"])
  expect(result.calls).not.toContain("/seed-state")
  expect(result.calls.some(path => path.includes("credential"))).toBe(false)
  expect(result.config).toMatchObject({ model: brokerModel, brokerToken: token })
  const config = brokerConfig(result.config?.model, result.config?.brokerToken)
  expect(JSON.stringify(config)).toContain(token)
  expect(JSON.stringify([result, config])).not.toContain(marker)
  expect(fetch).not.toHaveBeenCalled()
})

it("requires positive capability proof from the control server and refuses legacy snapshots", async () => {
  const { key } = await fixture()
  const result = await prepare(key, false, false)
  expect(result.failure).toContain("does not support isolated credentials")
  expect(result.calls).not.toContain("/start")
  const fresh = await fixture()
  const blocked = await prepare(fresh.key, true, true)
  expect(blocked.failure).toContain("cannot resume container snapshots")
  expect(blocked.calls).not.toContain("start")
  expect(fetch).not.toHaveBeenCalled()
})

it("retains valid terminal usage evidence without reporting the same tokens twice", async () => {
  const { key } = await fixture()
  const sessionID = "ses_private"
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, ctx) => {
    const store = new ConversationStore(ctx.storage)
    const conversationID = ctx.id.toString()
    const settingsFetch = vi.fn(async () => Response.json({
      conversationID, snapshotID: "a".repeat(64), rows: [], legacyRows: [], holds: [], blockers: [],
    }))
    const usage = new ConversationUsage({
      conversationID, key: () => key, store, settings: { fetch: settingsFetch },
      withClient: async task => task({ experimental: { session: { async *log() {
        yield { type: "session.step.ended", id: "evt", created: Date.now(), durable: { seq: 1, aggregateID: sessionID, version: 1 },
          data: { sessionID, assistantMessageID: "msg", cost: 0, tokens: { input: 20, output: 5 } } }
        yield { type: "log.synced", seq: 1, aggregateID: sessionID }
      } } } }),
    })
    await usage.replayLogLocked(sessionID)
    expect((await store.get()).usageTerminal).toEqual({ sessionID, assistantMessageID: "msg", seq: 1 })
    expect(settingsFetch).toHaveBeenCalledTimes(1)
  })
})

it("refuses unsupported models, repositories, transports, restricted policies and unrecognized modes", () => {
  const defaults = { ...defaultSettings({}), model }
  expect(eligibleBroker(isolated, defaults)).toBe(true)
  expect(eligibleBroker(isolated, { ...defaults, model: "opencode/other" })).toBe(false)
  expect(eligibleBroker(isolated, { ...defaults, workspaceRepo: "https://github.com/fixture/example" })).toBe(false)
  expect(eligibleBroker(isolated, { ...defaults, internet: { mode: "off", hosts: [] } })).toBe(false)
  expect(eligibleBroker({ ...isolated, PROVIDER_CHANNEL_MODES: "brokered-unknown" }, defaults)).toBe(false)
  expect(eligibleBroker({ ...isolated, CONTAINER_URL: "https://fixture.invalid" }, defaults)).toBe(false)
})

it("refuses to start when the operator requires an external browser", async () => {
  const { key } = await fixture()
  const blocked = await prepare(key, true, false, true)
  expect(blocked.failure).toContain("required Crab browser")
  expect(blocked.calls).not.toContain("start")
  expect(fetch).not.toHaveBeenCalled()
})
