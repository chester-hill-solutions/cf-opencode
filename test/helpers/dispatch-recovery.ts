import { runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { AgentProviderStore } from "../../src/agent-provider-store"
import { ensureSessionBinding, revokeAuthBinding } from "../../src/auth-session"
import { Conversation } from "../../src/conversation"
import { sha256Hex } from "../../src/control-auth"
import type { Env } from "../../src/env"
import { objectiveDispatch, objectiveExecution, objectiveResult } from "../../src/objective-execution"
import { channelModel } from "../../src/provider-channel/types"
import { Settings } from "../../src/settings-do"
import { conversationKey, type AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { browser } from "./agent-switch"

type Login = Parameters<typeof browser>[1]
type Owner = Login & AgentRef
const answer = "Synthetic response without a shared Work transcript"
const order = { schemaVersion: 1, expectedRevision: 0, spendCeilingUSD: 1, unresolvedDecisions: [],
  workOrder: { goal: "Report the offline total", acceptanceCriteria: "The total is 7." } }
const dispatch = (expectedRevision: number) => objectiveDispatch.parse({ schemaVersion: 1, expectedRevision, profile: "one-response-v1" })

/** Count actual writes outside the application's recovery transaction. A
 * second fetch commits another row even if it reuses an idempotency key. */
async function provider(env: Env, loseReply: boolean) {
  const db = env.TENANCY
  if (!db) throw new Error("Fixture requires isolated D1")
  const id = crypto.randomUUID()
  await db.prepare("CREATE TABLE IF NOT EXISTS synthetic_effects (attempt TEXT NOT NULL)").bind().run()
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    if (!(input instanceof Request) || input.url !== "https://api.openai.com/v1/chat/completions" || input.method !== "POST") {
      throw new Error("Unexpected fixture transport")
    }
    await db.prepare("INSERT INTO synthetic_effects (attempt) VALUES (?)").bind(id).run()
    if (loseReply) throw new Error("Lost provider response after effect")
    return Response.json({
      choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })
  })
  return async () => {
    const row = await db.prepare("SELECT count(*) AS n FROM synthetic_effects WHERE attempt = ?").bind(id).first<{ n: number }>()
    return { requests: outbound.mock.calls.length, effects: row?.n }
  }
}

function interruptUsage(path: string) {
  const send = Settings.prototype.fetch
  let interrupted = false
  vi.spyOn(Settings.prototype, "fetch").mockImplementation(async function (this: Settings, request) {
    const response = await send.call(this, request)
    if (response.ok && request.method === "POST" && new URL(request.url).pathname === path && !interrupted) {
      await response.arrayBuffer()
      interrupted = true
      return new Response(null, { status: 503 })
    }
    return response
  })
  return () => interrupted
}

async function connect(env: Env, owner: Owner) {
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  const vault = new AgentProviderStore(settings, owner, env.VAULT_MASTER_KEY)
  await vault.save(await vault.load(), "openai", { id: "cred_fixture", active: true, label: "fixture",
    integrationID: "openai", value: { type: "key", key: crypto.randomUUID() } })
  const updated = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ model: "openai/" + channelModel, dailyBudgetUSD: 1 }),
  })
  expect(updated.ok).toBe(true)
}

const balance = async (env: Env, owner: Owner) => {
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  const response = await settings.fetch("https://settings/usage/today")
  expect(response.ok).toBe(true)
  const { costUSD, reservedUSD } = await response.json<{ costUSD: number; reservedUSD: number }>()
  return { costUSD, reservedUSD }
}

async function client(env: Env, login: Login, path: string) {
  const session = browser(env, login)
  const view = await session.read()
  return {
    save: (input: object) => session.call(view, path, input, "PUT"),
    settle: (turnID: string) => session.call(view, path + "/settle", { schemaVersion: 1, turnID }),
    submit: (revision: number) => session.call(view, path + "/dispatch", dispatch(revision)),
    review: (turnID: string, replySHA256: string) => session.call(view, path + "/review", {
      schemaVersion: 1, expectedRevision: 1, turnID, replySHA256, verdict: "accept", rationale: "Fixture",
    }),
    result: () => session.call(view, path + "/result"),
    read: () => session.call(view, path),
  }
}

async function submitOnce(session: Awaited<ReturnType<typeof client>>, status: number) {
  const response = await session.submit(1)
  expect(response.status).toBe(status)
  expect(await response.text()).not.toContain(answer)
}

async function read(clientSession: Awaited<ReturnType<typeof client>>) {
  const response = await clientSession.read()
  expect(response.status).toBe(200)
  const text = await response.text()
  expect(text).not.toContain(answer)
  return objectiveExecution.parse(JSON.parse(text).execution)
}

function interruptTurn(stage: "start" | "finish" | "settle", dropBeforeCommit: boolean) {
  const send = Conversation.prototype.fetch
  let interrupted = false
  vi.spyOn(Conversation.prototype, "fetch").mockImplementation(async function (this: Conversation, request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/objective-turn") return send.call(this, request)
    const action = await request.clone().json<{ operation: string }>()
    if (action.operation !== stage || interrupted) return send.call(this, request)
    if (!dropBeforeCommit) {
      const reply = await send.call(this, request)
      if (!reply.ok) return reply
      await reply.arrayBuffer()
    }
    interrupted = true
    return new Response(null, { status: 503 })
  })
  return () => interrupted
}

async function restart(env: Env, owner: Owner, turnID: string) {
  const turn = env.CONVERSATION.getByName(conversationKey(owner, "/objective-turn-" + turnID))
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  await expect(runInDurableObject(turn, (_, state) => state.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings, (_, state) => state.abort())).rejects.toThrow(/abort/i)
}

type SignIn = (email: string) => Promise<Login>
async function reopen(env: Env, owner: Owner, path: string, signIn: SignIn) {
  const login = await signIn(owner.email)
  expect(login.sessionID).not.toBe(owner.sessionID)
  await ensureSessionBinding(env, { id: login.sessionID, userId: login.userID })
  return client(env, login, path)
}

async function prepare(env: Env, owner: Owner, loseReply = false) {
  const path = "/api/objectives/" + crypto.randomUUID()
  const count = await provider(env, loseReply)
  await connect(env, owner)
  const first = await client(env, owner, path)
  const saved = await first.save(order)
  expect(saved.status).toBe(201)
  expect(await saved.json()).toMatchObject({ execution: null, availability: "ready" })
  expect(await count()).toEqual({ requests: 0, effects: 0 })
  return { first, count, path }
}

const faults = [
  { name: "before private turn admission", install: () => interruptTurn("start", true), effects: 0 },
  { name: "after private turn admission", install: () => interruptTurn("start", false), effects: 0 },
  { name: "after provider effect", effects: 1, loseReply: true },
  { name: "before receipt commit", install: () => interruptTurn("finish", true), effects: 1 },
]
const receipts = [
  { name: "receipt", install: () => interruptTurn("finish", false) },
  { name: "usage", install: () => interruptUsage("/usage") },
  { name: "release", install: () => interruptUsage("/usage/release") },
  { name: "settlement", install: () => interruptTurn("settle", false) },
]

export function registerDispatchRecovery(environment: (overrides?: Partial<Env>) => Env, login: () => Promise<Owner>, signIn: SignIn) {
  const modelEnv = () => environment({ PROVIDER_CHANNEL_MODES: "model" })
  historicalRecovery(modelEnv, login)
  authorityRecovery(modelEnv, login)
  for (const fault of faults) it(`dispatch recovery after loss ${fault.name} keeps the original hold and never redispatches`, async ({ onTestFinished }) => {
    onTestFinished(() => { vi.restoreAllMocks() })
    const env = modelEnv()
    const owner = await login()
    const { first, count, path } = await prepare(env, owner, fault.loseReply)
    const interrupted = fault.install?.()
    await submitOnce(first, fault.loseReply ? 200 : 503)
    if (interrupted) expect(interrupted()).toBe(true)
    const { effects } = fault
    expect(await count()).toEqual({ requests: effects, effects })
    const prior = await read(first)
    expect(prior).toMatchObject({ objectiveRevision: 1, costUSD: null, replySHA256: null, review: null })
    expect(prior.state).toBe(fault.loseReply ? "unknown" : "pending")
    expect(prior.settlement).toBe("held")
    await revokeAuthBinding(env, owner, owner.sessionID)
    await restart(env, owner, prior.turnID)
    expect((await first.submit(1)).ok).toBe(false)
    const fresh = await reopen(env, owner, path, signIn)
    await submitOnce(fresh, 200)
    expect((await fresh.result()).ok).toBe(false)
    expect((await fresh.settle(prior.turnID)).status).toBe(409)
    expect((await fresh.review(prior.turnID, await sha256Hex(answer))).ok).toBe(false)
    expect(await read(fresh)).toEqual(prior)
    expect((await fresh.save({ ...order, expectedRevision: 1, spendCeilingUSD: 2 })).ok).toBe(true)
    expect((await fresh.submit(2)).status).toBe(409)
    const time = vi.spyOn(Date, "now").mockReturnValue(prior.authorizedAt + 121_000)
    expect(await read(fresh)).toEqual({ ...prior, current: false, state: "unknown" })
    time.mockRestore()
    expect(await balance(env, owner)).toEqual({ costUSD: 0, reservedUSD: 0.266 })
    expect(await count()).toEqual({ requests: effects, effects })
  })

  for (const { name, install } of receipts) it(`dispatch recovery after lost ${name} acknowledgement settles once`, async ({ onTestFinished }) => {
    onTestFinished(() => { vi.restoreAllMocks() })
    const env = modelEnv()
    const owner = await login()
    const { first, count, path } = await prepare(env, owner)
    const interrupted = install()
    await submitOnce(first, 503)
    expect(interrupted()).toBe(true)
    const prior = await read(first)
    const replySHA256 = await sha256Hex(answer)
    expect(prior).toMatchObject({ state: "completed", replySHA256, costUSD: 0.00002, review: null })
    await revokeAuthBinding(env, owner, owner.sessionID)
    await restart(env, owner, prior.turnID)
    for (const response of [await first.result(), await first.review(prior.turnID, replySHA256), await first.settle(prior.turnID)]) {
      expect(response.ok).toBe(false)
      expect(await response.text()).not.toContain(answer)
    }
    const fresh = await reopen(env, owner, path, signIn)
    await submitOnce(fresh, 200)
    expect(await read(fresh)).toEqual({ ...prior, settlement: "settled" })
    const result = await fresh.result()
    expect(result.status).toBe(200)
    expect(objectiveResult.parse(await result.json())).toMatchObject({ turnID: prior.turnID, replySHA256, reply: answer })
    expect(await count()).toEqual({ requests: 1, effects: 1 })
    expect(await balance(env, owner)).toEqual({ costUSD: 0.00002, reservedUSD: 0 })
  })
}

function historicalRecovery(modelEnv: () => Env, login: () => Promise<Owner>) {
  it("dispatch recovery reconciles only the exact committed charge after the goal changes", async ({ onTestFinished }) => {
    onTestFinished(() => { vi.restoreAllMocks() })
    const env = modelEnv()
    const owner = await login()
    const { first, count } = await prepare(env, owner)
    const interrupted = interruptTurn("finish", false)
    expect((await first.submit(1)).status).toBe(503)
    expect(interrupted()).toBe(true)
    const prior = await read(first)
    expect(prior).toMatchObject({ state: "completed", settlement: "held", costUSD: 0.00002, review: null })
    const digest = await sha256Hex(answer)
    expect((await first.review(prior.turnID, digest)).status).toBe(409)
    expect((await first.save({ ...order, expectedRevision: 1, spendCeilingUSD: 2 })).ok).toBe(true)
    await restart(env, owner, prior.turnID)
    expect((await first.submit(2)).status).toBe(409)
    expect((await first.settle("turn_" + crypto.randomUUID())).status).toBe(409)
    expect(await balance(env, owner)).toEqual({ costUSD: 0, reservedUSD: 0.266 })
    const results = await Promise.all([first.settle(prior.turnID), first.settle(prior.turnID)])
    for (const response of results) {
      expect(response.status).toBe(200)
      expect(await response.text()).not.toContain(answer)
    }
    expect(await read(first)).toEqual({ ...prior, current: false, settlement: "settled" })
    expect((await first.review(prior.turnID, digest)).status).toBe(409)
    expect(await balance(env, owner)).toEqual({ costUSD: 0.00002, reservedUSD: 0 })
    expect(await count()).toEqual({ requests: 1, effects: 1 })
  })
}

function authorityRecovery(modelEnv: () => Env, login: () => Promise<Owner>) {
  it("dispatch recovery cannot transfer a held receipt or amend its goal to a replacement agent", async ({ onTestFinished }) => {
    onTestFinished(() => { vi.restoreAllMocks() })
    const env = modelEnv()
    const owner = await login()
    const { first, count } = await prepare(env, owner)
    const interrupted = interruptTurn("finish", false)
    await submitOnce(first, 503)
    expect(interrupted()).toBe(true)
    const prior = await read(first)
    const db = env.TENANCY
    if (!db) throw new Error("Missing fixture tenancy")
    const replace = (offset: number) => db.prepare("UPDATE agents SET created_at=created_at+? WHERE tenant_id=? AND id=?")
      .bind(offset, owner.tenantID, owner.agentID).run()
    await restart(env, owner, prior.turnID)
    await replace(1)
    try {
      for (const response of [await first.read(), await first.submit(1), await first.settle(prior.turnID), await first.result(),
        await first.save({ ...order, expectedRevision: 1, spendCeilingUSD: 2 })]) {
        expect(response.status).toBe(403)
        expect(await response.text()).not.toContain(answer)
      }
    } finally {
      await replace(-1)
    }
    expect(await read(first)).toEqual(prior)
    expect(await balance(env, owner)).toEqual({ costUSD: 0, reservedUSD: 0.266 })
    expect(await count()).toEqual({ requests: 1, effects: 1 })
  })
}
