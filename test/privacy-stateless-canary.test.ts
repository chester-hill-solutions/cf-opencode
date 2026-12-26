import { env, listDurableObjectIds, runInDurableObject } from "cloudflare:test"
import { inspect } from "node:util"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error SQL text asset loaded by Vite.
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import { AgentProviderStore } from "../src/agent-provider-store"
import { sha256Hex } from "../src/control-auth"
import { ephemeralChat } from "../src/provider-channel/ephemeral"
import { Settings } from "../src/settings-do"
import { agentSettingsName } from "../src/vault"
import { applyMigration } from "./helpers/tenancy-schema"

const db = env.TENANCY as D1Database
const agent = { tenantID: "privacy", agentID: "text" }
const settings = env.SETTINGS.getByName(agentSettingsName(agent))
const marker = {
  prompt: "SYNTHETIC_IN_24f3d4", completion: "SYNTHETIC_OUT_d7cfaa", retry: "SYNTHETIC_DUP_23c5ba",
  diagnostic: "SYNTHETIC_DIAG_af9357", credential: "SYNTHETIC_CRED_60b883",
}
const manage = (input: object, method = "POST") => settings.fetch("https://settings/provider-channel/manage", {
  method, body: JSON.stringify({ userID: "owner", modelAvailable: true, input }),
})

beforeAll(async () => {
  await applyMigration(db, authMigration)
  await db.prepare(`INSERT INTO "user" (id,name,email,email_verified) VALUES ('owner','Owner','owner@example.test',1)`).run()
  await db.prepare("INSERT INTO tenants (id,name,created_at,owner_user_id) VALUES ('privacy','Private',1,'owner')").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('text','privacy','Text',1)").run()
})

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected provider call") }))
  await runInDurableObject(settings, (_, ctx) => ctx.storage.deleteAll())
  const store = new AgentProviderStore(settings, agent, env.VAULT_MASTER_KEY)
  await store.save(await store.load(), "openai", { id: "cred_local", integrationID: "openai", active: true,
    label: "Test only", value: { type: "key", key: marker.credential } })
})

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

async function fixture() {
  const result = await manage({ mode: "model", name: "Canary", dailyRequests: 5, expiresDays: 1, expectedRevision: "initial" })
  expect(result.ok).toBe(true)
  const { secret, aliases, revision, keys } = await result.json<{
    secret: string; aliases: { model: string }; revision: string; keys: { id: string }[]
  }>()
  const keyID = keys[0]?.id
  if (!keyID) throw new Error("Missing synthetic key")
  const attempt = new Date().toISOString().slice(0, 10) + "." + crypto.randomUUID()
  const review = { ...agent, keyID, schemaVersion: 1, credentialSHA256: await sha256Hex(marker.credential),
    expiresAt: Date.now() + 60_000, endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-6-luna",
    profile: "text-only", upstream: "qualified", platform: "qualified" }
  function submit(content = marker.prompt, inspectReview = async () => review, signal?: AbortSignal) {
    return ephemeralChat(new Request("https://provider.test/v1/ephemeral/chat/completions", {
      method: "POST", signal, headers: { authorization: "Bearer " + secret, "content-type": "application/json",
        "idempotency-key": attempt },
      body: JSON.stringify({ store: false, model: aliases.model, messages: [{ role: "user", content }] }),
    }), env, inspectReview)
  }
  return { submit, review, observe: observe(secret),
    revoke: () => manage({ expectedRevision: revision, id: keyID }, "DELETE") }
}

function observe(secret: string) {
  const forbidden = [...Object.values(marker), secret]
  const surfaced = new Set<string>()
  const capture = (channel: string, value: unknown) => {
    const plain = inspect(value, { depth: null, maxStringLength: null, maxArrayLength: null })
    if (forbidden.some(token => plain.includes(token))) surfaced.add(channel)
  }
  for (const method of ["error", "warn", "log", "debug", "trace", "info"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => capture("console." + method, args))
  }
  const receive = Settings.prototype.fetch
  const service = vi.spyOn(Settings.prototype, "fetch").mockImplementation(async function (this: Settings, request) {
    capture("settings request", [request.url, [...request.headers], await request.clone().text()])
    return receive.call(this, request)
  })
  return async (responses: Response[] = []) => {
    for (const response of responses) capture("denied response", [[...response.headers], await response.text()])
    const rows = await runInDurableObject(settings, async (_, ctx) => [...await ctx.storage.list()])
    capture("settings storage", rows)
    expect(rows.length).toBeGreaterThan(0)
    expect(service).toHaveBeenCalled()
    expect(await listDurableObjectIds(env.CONVERSATION)).toHaveLength(0)
    expect(await listDurableObjectIds(env.SETTINGS)).toHaveLength(1)
    expect((await env.CHECKPOINTS.list()).objects).toHaveLength(0)
    expect([...surfaced]).toEqual([])
  }
}

function completion() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: marker.completion } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
}

it("redacts a truncated provider stream and blocks replay with a different body", async () => {
  const { submit, observe } = await fixture()
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode(marker.completion)) },
    pull(stream) { stream.error(new Error(marker.diagnostic, { cause: new Error(marker.prompt) })) },
  }))))
  const response = await submit()
  expect(response.status).toBe(503)
  const duplicate = await submit(marker.retry)
  expect(duplicate.status).toBe(409)
  expect(fetch).toHaveBeenCalledTimes(1)
  await observe([response, duplicate])
})

it.each(["send", "return"] as const)("rechecks a key revoked during the final %s review", async boundary => {
  const { submit, revoke, review, observe } = await fixture()
  let checks = 0, revoked = false
  vi.stubGlobal("fetch", vi.fn(async () => completion()))
  const response = await submit(marker.prompt, async () => {
    if (++checks === (boundary === "send" ? 2 : 3)) {
      const removal = await revoke()
      revoked = removal.ok
      await removal.text()
    }
    return review
  })
  expect(revoked).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(boundary === "send" ? 0 : 1)
  expect(response.ok).toBe(false)
  await observe([response])
})

it.each([false, true])("blocks a conflicting in-flight retry and does not persist text, client aborted = %s", async interrupt => {
  const { submit, observe } = await fixture()
  const controller = new AbortController()
  let sent: unknown
  const concurrent: Response[] = []
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    if (sent !== undefined) throw new Error("Duplicate provider dispatch")
    sent = await request.json()
    concurrent.push(await submit(marker.retry))
    if (interrupt) controller.abort(new Error(marker.diagnostic))
    return completion()
  }))
  const first = await submit(marker.prompt, undefined, controller.signal)
  expect(sent).toMatchObject({ store: false, stream: false, messages: [{ role: "user", content: marker.prompt }] })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(concurrent.map(row => row.status)).toEqual([409])
  expect(first.ok).toBe(!interrupt)
  if (interrupt) concurrent.push(first)
  else {
    expect(first.headers.get("cache-control")).toContain("no-store")
    expect(await first.json()).toMatchObject({ choices: [{ message: { content: marker.completion } }] })
  }
  await observe(concurrent)
  const replay = await submit()
  expect(replay.status).toBe(409)
  expect(fetch).toHaveBeenCalledTimes(1)
  const usage = await settings.fetch("https://settings/usage/today")
  expect(await usage.json()).toMatchObject({ reservedUSD: 0, input: 10, output: 5 })
  await observe([replay])
})

it("blocks a stale Vault snapshot even when the same credential was reissued", async () => {
  const { submit, observe, review } = await fixture()
  const load = AgentProviderStore.prototype.load
  let reissue = false, updated = false
  vi.spyOn(AgentProviderStore.prototype, "load").mockImplementation(async function (this: AgentProviderStore) {
    const snapshot = await load.call(this)
    if (reissue) {
      reissue = false
      const credential = snapshot.credentials[0]
      if (!credential) throw new Error("Missing synthetic credential")
      await this.save(snapshot, "openai", credential)
      updated = true
    }
    return snapshot
  })
  let reviews = 0
  const response = await submit(marker.prompt, async () => {
    reissue = ++reviews === 2
    return review
  })
  expect(updated).toBe(true)
  expect(response.ok).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  await observe([response])
})
