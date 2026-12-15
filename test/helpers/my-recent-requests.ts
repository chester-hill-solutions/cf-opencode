import { createHash } from "node:crypto"
import { runInDurableObject } from "cloudflare:test"
import { expect, it, onTestFinished, vi } from "vitest"
import { ensureSessionBinding } from "../../src/auth-session"
import type { Conversation } from "../../src/conversation"
import type { Env } from "../../src/env"
import { Settings } from "../../src/settings-do"
import { keyFingerprint } from "../../src/turn-receipts"
import { newTurn, turnDigest, TURN_RETENTION_MS, type TurnRecord } from "../../src/turns"
import { ConversationStore } from "../../src/state"
import { conversationKey, type AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { accountingPolicyConfig, accountingPolicyStart } from "./accounting-policy"
import { browser, browserRequest } from "./agent-switch"
import { driveConversationJobs } from "./conversation-jobs"
import { join } from "./objective-record"
import { usageLogResponse } from "./usage-log"
import { issueTestTenantKey, tenantKeyScope } from "./tenant-api-key"

type Login = Parameters<typeof browser>[1]
type Bound = Login & AgentRef
const recent = "/api/recent-requests"
const input = { text: "private-prompt", delivery: "queue", idempotencyKey: "private-key", workOrder: { context: "private-context" } }
const path = (key: string) => "/api/conversations/" + encodeURIComponent(key)

async function removeRegistryEntry(env: Env, key: string) {
  const registry = env.SETTINGS.getByName("global")
  const removed = await registry.fetch("https://settings/conversations/delete", { method: "POST", body: JSON.stringify({ key }) })
  expect(removed.status).toBe(200)
}

function fixtureKey(env: Env, owner: Bound, name: string) {
  const key = conversationKey(owner, name)
  onTestFinished(() => removeRegistryEntry(env, key))
  return key
}

// Only the runtime is synthetic. Exercise admission, alarm settlement and the actual usage ledger.
function runtime() {
  let prompts = 0
  const messages = [
    { id: "u1", type: "user", content: [{ type: "text", text: input.text }] },
    { id: "a1", type: "assistant", content: [{ type: "text", text: "private-reply" }],
      finish: "stop", cost: 0.04, tokens: { input: 10, output: 20 }, time: { created: Date.now(), completed: Date.now() + 1 } },
  ]
  const fixed = new Map<string, unknown>([
    ["/status", { initialized: true }], ["/start", accountingPolicyStart], ["/configure", { ok: true }],
    ["/api/config", accountingPolicyConfig], ["/api/session", { data: { id: "ses_1" } }],
    ["/api/session/ses_1", { data: { id: "ses_1" } }],
  ])
  const transport: NonNullable<Conversation["transport"]> = () => ({ async fetch(request) {
    const route = new URL(new Request(request).url).pathname
    if (fixed.has(route)) return Response.json(fixed.get(route))
    switch (route) {
      case "/checkpoint":
      case "/api/session/ses_1/model": return new Response(null, { status: 204 })
      case "/api/session/ses_1/prompt":
        prompts++
        return Response.json({ data: {} })
      case "/api/session/ses_1/context": return Response.json({ data: prompts ? messages : [] })
      case "/api/experimental/session/ses_1/log": return usageLogResponse(request, "ses_1", prompts ? messages : [])
      default: return Response.json({ data: [] })
    }
  } })
  return { transport, count: () => prompts }
}

async function loseResponse(env: Env, owner: Bound, key: string) {
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  const updated = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(updated.ok).toBe(true)
  const sdk = runtime()
  const object = () => env.CONVERSATION.getByName(key)
  await runInDurableObject(object(), instance => { instance.transport = sdk.transport })
  const first = browser(env, owner)
  const response = await first.call(await first.read(), path(key) + "/messages", input)
  expect(response.status).toBe(202)
  // Drop the acknowledgement. Only the test oracle can see the durable turn.
  await response.body?.cancel()
  const turn = await runInDurableObject(object(), async (instance, { storage }) => {
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
    await driveConversationJobs(instance, storage, ["turn:observe"])
    const state = await new ConversationStore(storage).get()
    expect(state.turns).toHaveLength(1)
    const original = state.turns?.[0]
    if (!original || original.state !== "completed") throw new Error("Expected a settled turn")
    return original
  })
  const usage = await settings.fetch("https://settings/usage/today")
  expect(await usage.json()).toMatchObject({ costUSD: 0.04, reservedUSD: 0 })
  const ledger = () => runInDurableObject(env.SETTINGS.getByName(agentSettingsName(owner)),
    (_, { storage }) => storage.list({ prefix: "usage:" }))
  const charged = await ledger()
  const verifyOnce = async () => {
    expect(sdk.count()).toBe(1)
    expect(await ledger()).toEqual(charged)
    await runInDurableObject(object(), async (_, { storage }) => {
      const state = await new ConversationStore(storage).get()
      expect(state.turns).toEqual([turn])
      expect(state.queue).toEqual([])
      expect(state.budgetReservation).toBeUndefined()
    })
  }
  const restart = async () => {
    await expect(runInDurableObject(object(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
    const index = env.SETTINGS.getByName("recent:" + agentSettingsName(owner))
    await expect(runInDurableObject(index, (_, state) => state.abort())).rejects.toThrow(/abort/i)
    await runInDurableObject(object(), instance => { instance.transport = sdk.transport })
  }
  return { turn, verifyOnce, restart, ledger, sdk, object }
}

type Client = ReturnType<typeof browser>
type View = Awaited<ReturnType<Client["read"]>>

function reference(key: string, idempotencyKey = input.idempotencyKey) {
  const data = JSON.stringify(["browser-request-reference-v1", key, keyFingerprint(idempotencyKey)])
  return createHash("sha256").update(data).digest("hex").slice(0, 16)
}

async function list(client: Client, view: View, requests: object[] = []) {
  const response = await client.call(view, recent)
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toContain("no-store")
  expect(await response.json()).toEqual({ requests, limited: false })
}

async function archive(env: Env, key: string, turn: TurnRecord) {
  vi.setSystemTime(turn.acceptedAt + TURN_RETENTION_MS + 1)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_, { storage }) => {
    const store = new ConversationStore(storage)
    for (let i = 0; i < 51; i++) {
      const other = newTurn({ state: "completed", delivery: "queue", digest: "digest-" + i })
      expect((await store.beginTurn(other, { key: "other-" + i })).kind).toBe("created")
    }
    expect(await store.getTurn(turn.id)).toBeUndefined()
    expect((await store.get()).turnKeys?.[input.idempotencyKey]).toBeUndefined()
    const archived = await storage.get("submissionReceipt:" + keyFingerprint(input.idempotencyKey))
    expect(archived).toMatchObject({ id: turn.id, acceptedAt: turn.acceptedAt, state: "completed" })
  })
  await removeRegistryEntry(env, key)
}

function registerRecovery(environment: () => Env, login: () => Promise<Bound>, signIn: (email: string) => Promise<Login>) {
  it("recovers a lost admission on a fresh sign-in after restart with one dispatch and one settled charge", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => { vi.useRealTimers() })
    const env = environment(), owner = await login()
    const key = fixtureKey(env, owner, "work-private-title")
    const { turn, verifyOnce, restart, ledger, sdk, object } = await loseResponse(env, owner, key)
    const expected = [{ reference: reference(key), acceptedAt: new Date(turn.acceptedAt).toISOString(), state: "completed" }]
    const discover = async () => {
      const loginAgain = await signIn(owner.email)
      expect(loginAgain.sessionID).not.toBe(owner.sessionID)
      await ensureSessionBinding(env, { id: loginAgain.sessionID, userId: loginAgain.userID })
      const fresh = browser(env, loginAgain)
      const view = await fresh.read()
      await list(fresh, view, expected)
      return { fresh, view }
    }
    await verifyOnce()
    await restart()
    await discover()
    await verifyOnce()
    await archive(env, key, turn)
    await restart()
    const snapshot = () => runInDurableObject(object(), (_, { storage }) => storage.list())
    const before = await snapshot(), paid = await ledger()
    const { fresh, view } = await discover()
    expect(await (await fresh.call(view, "/api/conversations")).json()).toEqual({ conversations: [] })
    expect(await snapshot()).toEqual(before)
    // Even if the index went offline, exact replay must not attempt another index write.
    const failure = failIndex()
    try {
      const replay = await fresh.call(view, path(key) + "/messages", input)
      expect(await replay.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
      expect(failure.mock.calls.some(([request]) => new URL(request.url).pathname === "/recent-request-index")).toBe(false)
    } finally { failure.mockRestore() }
    await list(fresh, view, expected)
    expect(await snapshot()).toEqual(before)
    expect(await ledger()).toEqual(paid)
    expect(sdk.count()).toBe(1)
  }, 20_000)
}

function request(env: Env, route: string, headers: Record<string, string>, body?: object) {
  return browserRequest(env, new Request(env.APP_ORIGIN + route, {
    method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
  }))
}

function forged(actor: string) {
  return { "x-aboiteau-user-id": actor, "x-browser-creator": actor, "x-aboiteau-browser-creator": actor }
}

function identity(login: Login, view: View) {
  return { cookie: login.cookie, "x-aboiteau-session-id": login.sessionID, "x-aboiteau-agent-scope": view.agentScope }
}

async function busy(env: Env, owner: Bound) {
  const key = fixtureKey(env, owner, "work-" + crypto.randomUUID())
  const object = env.CONVERSATION.getByName(key)
  await runInDurableObject(object, async (_, { storage }) => {
    await new ConversationStore(storage).patch({
      phase: "running", sessionID: "ses_occupied",
      budgetReservation: { reservationID: "existing-hold", date: new Date().toISOString().slice(0, 10), dispatched: true },
    })
  })
  return { object, key, messages: path(key) + "/messages" }
}

async function checkSelections(env: Env, guest: Bound, owner: Bound, revoke: () => Promise<Response>) {
  const peer = browser(env, guest), view = await peer.read()
  const select = (current: View, { tenantID, agentID }: Bound) =>
    peer.call(current, "/api/session/agent", { tenantID, agentID })
  expect((await select(view, guest)).status).toBe(200)
  expect((await peer.call(view, recent)).status).toBe(409)
  const personal = await peer.read()
  await list(peer, personal)
  expect((await select(personal, owner)).status).toBe(200)
  const shared = await peer.read()
  // Remove access after the canonical lookup, before the Worker can release its result.
  let revoked = false
  const namespace = { getByName(name: string) {
    const object = env.CONVERSATION.getByName(name)
    return { async fetch(url: string, init: RequestInit) {
      const response = await object.fetch(url, init)
      if (new URL(url).pathname === "/recent-requests") revoked = (await revoke()).ok
      return response
    } }
  } } as unknown as Env["CONVERSATION"]
  const inFlight = await browser({ ...env, CONVERSATION: namespace }, guest).call(shared, recent)
  expect(revoked).toBe(true)
  expect(inFlight.status).toBe(403)
  expect(await inFlight.json()).not.toHaveProperty("requests")
  const denied = await peer.call(shared, recent)
  expect(denied.status).toBe(403)
  expect(await denied.json()).not.toHaveProperty("requests")
}

async function peerIsolation(env: Env, owner: Bound, member: Bound, admin: Bound) {
  const { peer, host, revoke } = await join(env, owner, member)
  const manager = (await join(env, owner, admin, "admin")).peer
  const view = await peer.read()
  const { object, key, messages } = await busy(env, owner)
  const forgedDigest = "b".repeat(64)
  const body = { ...input, user: admin.userID, browserCreator: forgedDigest }
  const sent = await request(env, messages, {
    ...identity(member, view), ...forged(forgedDigest), origin: String(env.APP_ORIGIN),
    "x-csrf-token": view.csrfToken, "content-type": "application/json",
  }, body)
  expect(sent.status).toBe(202)
  const { turn } = await sent.json<{ turn: { id: string; acceptedAt: string } }>()
  const expected = [{ reference: reference(key), acceptedAt: turn.acceptedAt, state: "queued" }]
  await list(peer, view, expected)
  const digest = await runInDurableObject(object, async (_, { storage }) =>
    (await new ConversationStore(storage).getTurn(turn.id))?.browserCreator)
  expect(digest).toMatch(/^[a-f0-9]{64}$/)
  if (!digest || digest === forgedDigest) throw new Error("Creator was not bound to the verified session")
  for (const response of [turn, ...await Promise.all(["/turns", "/turns/" + turn.id, ""].map(async suffix => {
    const response = await peer.call(view, path(key) + suffix)
    expect(response.status).toBe(200)
    return response.json()
  }))]) {
    const json = JSON.stringify(response)
    expect(json.includes(digest)).toBe(false)
    expect(json.includes("browserCreator")).toBe(false)
    expect(json.includes(member.userID)).toBe(false)
  }
  for (const other of [host, manager]) {
    const selected = await other.read()
    await list(other, selected)
    for (const route of [messages, messages + "/replay"]) {
      const replay = await other.call(selected, route, body)
      expect(replay.status).toBe(200)
      expect(await replay.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
    }
    await list(other, selected)
  }
  const spoof = await request(env, recent, { ...identity(admin, await manager.read()), ...forged(digest) })
  expect(await spoof.json()).toEqual({ requests: [], limited: false })
  await list(peer, view, expected)
  await checkSelections(env, member, owner, revoke)
}

async function credentialIsolation(env: Env, owner: Bound) {
  const { key, object, messages } = await busy(env, owner)
  const client = browser(env, owner)
  const view = await client.read()
  const tenantToken = await issueTestTenantKey(env, tenantKeyScope(owner.tenantID, owner.agentID), undefined, "recent requests fixture")
  const token = { authorization: "Bearer " + tenantToken, "content-type": "application/json" }
  const legacy = { text: "legacy", delivery: "queue", idempotencyKey: "legacy-key" }
  const digest = await turnDigest(legacy)
  await runInDurableObject(object, async (_, { storage }) => {
    await new ConversationStore(storage).beginTurn(newTurn({ state: "completed", digest, delivery: "queue" }), { key: legacy.idempotencyKey })
  })
  const body = { ...input, user: owner.userID, browserCreator: "c".repeat(64) }
  const first = await request(env, messages, { ...token, ...forged(owner.userID) }, body)
  expect(first.status).toBe(202)
  for (const original of [body, legacy]) {
    for (const route of [messages, messages + "/replay"]) {
      const replay = await client.call(view, route, original)
      expect(await replay.json()).toMatchObject({ replayed: true })
    }
  }
  await runInDurableObject(object, async (_, { storage }) => {
    const state = await new ConversationStore(storage).get()
    expect(state.turns).toHaveLength(2)
    for (const turn of state.turns ?? []) expect(turn).not.toHaveProperty("browserCreator")
  })
  await list(client, view)
  const denied: Record<string, string>[] = [{}, token, { cookie: owner.cookie },
    { ...identity(owner, view), "x-aboiteau-session-id": "other" }]
  for (const headers of denied) {
    const response = await request(env, recent, headers)
    expect([401, 403, 404]).toContain(response.status)
    expect(await response.text()).not.toContain(reference(key))
  }
}

function failIndex() {
  const send = Settings.prototype.fetch
  return vi.spyOn(Settings.prototype, "fetch").mockImplementation(function (this: Settings, request) {
    if (new URL(request.url).pathname === "/recent-request-index") {
      return Promise.resolve(new Response("private-index-diagnostic", { status: 503 }))
    }
    return send.call(this, request)
  })
}

async function retryAfterFailure(env: Env, owner: Bound) {
  const client = browser(env, owner), view = await client.read()
  const key = fixtureKey(env, owner, "work-retry")
  const messages = path(key) + "/messages"
  const object = env.CONVERSATION.getByName(key)
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  const sdk = runtime()
  await runInDurableObject(object, instance => { instance.transport = sdk.transport })
  const submit = () => client.call(view, messages, { text: input.text, idempotencyKey: input.idempotencyKey })
  const failure = failIndex()
  try {
    const refused = await submit()
    expect(refused.status).toBe(503)
    expect(await refused.json()).toEqual({ error: "request_index_unavailable" })
    expect(sdk.count()).toBe(0)
    const usage = await settings.fetch("https://settings/usage/today")
    expect(await usage.json()).toMatchObject({ costUSD: 0, reservedUSD: 0 })
    await runInDurableObject(object, async (_, { storage }) => {
      const state = await new ConversationStore(storage).get()
      expect(state.turns ?? []).toEqual([])
      expect(state.queue).toEqual([])
      expect(state.budgetReservation).toBeUndefined()
    })
  } finally { failure.mockRestore() }
  await list(client, view)
  const accepted = await submit()
  expect(accepted.status).toBe(200)
  const { turn } = await accepted.json<{ turn: { id: string; acceptedAt: string } }>()
  await runInDurableObject(object, (instance, { storage }) => driveConversationJobs(instance, storage, ["turn:observe"]))
  await list(client, view, [{ reference: reference(key), acceptedAt: turn.acceptedAt, state: "completed" }])
  expect(sdk.count()).toBe(1)
}

async function boundedHistory(env: Env, owner: Bound) {
  const { key, object, messages } = await busy(env, owner)
  const client = browser(env, owner), view = await client.read()
  const expected = []
  for (let i = 0; i < 7; i++) {
    const idempotencyKey = "history-" + i
    const response = await client.call(view, messages, { ...input, idempotencyKey })
    expect(response.status).toBe(202)
    const { turn } = await response.json<{ turn: { acceptedAt: string } }>()
    expected.unshift({ reference: reference(key, idempotencyKey), acceptedAt: turn.acceptedAt, state: "queued" })
  }
  await list(client, view, expected)
  for (const query of ["?cursor=other", "?limit=61", "?creator=" + owner.userID]) {
    expect((await client.call(view, recent + query)).status).toBe(400)
  }
  const failure = failIndex()
  try {
    for (const response of [await client.call(view, recent), await client.call(view, messages, input)]) {
      expect(response.status).toBe(503)
      expect(await response.text()).not.toContain("private-")
    }
  } finally { failure.mockRestore() }
  await runInDurableObject(object, async (_, { storage }) => {
    const state = await new ConversationStore(storage).get()
    expect(state.turns).toHaveLength(7)
    expect(state.queue).toHaveLength(7)
  })
  await list(client, view, expected)
}

export function registerRecentRequests(environment: () => Env, login: () => Promise<Bound>, signIn: (email: string) => Promise<Login>) {
  registerRecovery(environment, login, signIn)
  it("isolates recent requests from the workspace owner, admins, spoofed actors and revoked selections", async () => {
    await peerIsolation(environment(), await login(), await login(), await login())
  }, 20_000)
  it("never assigns recent requests to a replaying browser for bearer or legacy admissions", async () => {
    await credentialIsolation(environment(), await login())
  })
  it("rejects recent requests index failure before any dispatch or hold and permits one deliberate retry", async () => {
    await retryAfterFailure(environment(), await login())
  })
  it("returns older recent requests newest first and refuses invalid pagination and index failure", async () => {
    await boundedHistory(environment(), await login())
  })
}
