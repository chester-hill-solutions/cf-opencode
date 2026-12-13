import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
// @ts-expect-error SQL file loaded as raw text by Vite.
import migration from "../migrations/0002_auth_identity.sql?raw"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { exerciseSpend } from "./helpers/repository-spend"
import { repositorySpend } from "../src/provider-channel/repository-spend"
import { applyMigration } from "./helpers/tenancy-schema"
import { ACCOUNTING_POLICY_ID } from "../src/accounting-policy"
import { AgentProviderStore } from "../src/agent-provider-store"
import { branchScope } from "../src/branch-grant"
import { sha256Hex } from "../src/control-auth"
import { hashOperatorQuiescence } from "../src/operator-reconciliation"
import { prepareRepositoryBroker, confirmRepositoryBroker, repositoryBrokerRequest } from "../src/provider-channel/repository-broker"
import type { RepositoryHost, RepositoryTurn } from "../src/provider-channel/repository-broker-authority"
import { beginCall, readSession, recoverRepositoryCall, update } from "../src/provider-channel/repository-broker-calls"
import { settleModel } from "../src/provider-channel/model"
import { channelModel } from "../src/provider-channel/types"
import { brokerConfig } from "../src/provider-proxy-config"
import { agentSettingsName } from "../src/vault"
import { ownerIdentity } from "../src/workspace-owner-identity"

const actor = { tenantID: "repo", agentID: "runner" }
const db = env.TENANCY as D1Database
const settings = env.SETTINGS.getByName(agentSettingsName(actor))
const image = "fixture@sha256:" + "a".repeat(64)
const secret = 'synthetic-"upstream"-' + crypto.randomUUID()
const origin = "http://provider.aboiteau/v1/chat/completions"
const model = "openai/" + channelModel

beforeAll(async () => {
  await applyMigration(db, migration)
  await db.prepare('INSERT INTO "user" (id,name,email,email_verified) VALUES (?,?,?,1)').bind("owner", "Owner", "owner@example.test").run()
  await db.prepare("INSERT INTO tenants (id,name,created_at,owner_user_id) VALUES ('repo','Home',1,'owner')").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('runner','repo','Runner',1)").run()
})
afterEach(() => vi.unstubAllGlobals())

async function authority() {
  const owner = await ownerIdentity(env, actor)
  const token = crypto.randomUUID()
  if (!owner) throw new Error("owner required")
  const expiresAt = Date.now() + 900_000
  const repository = "https://github.com/example/synthetic"
  const resource = { repository, runID: crypto.randomUUID(), slots: ["worker"], expectedBaseCommit: "a".repeat(40), baseBranch: "main" }
  const bearer = { ...actor, ...resource, expiresAt: new Date(expiresAt).toISOString(), tokenSHA256: await sha256Hex(token) }
  const target = (await branchScope(bearer)).branches[0]
  if (!target) throw new Error("missing target")
  const grant = {
    actor, subjectID: owner.hash, policyRevision: "one", objectiveID: resource.runID, budgetUSD: 1,
    expiresAt, revoked: false, audience: "repository-broker",
  }
  const intent = { objectiveID: grant.objectiveID, audience: grant.audience, slot: target.slot, taskID: "task", digest: "d".repeat(64) }
  const current: RepositoryTurn = {
    authorization: new Request("https://fixture.invalid", { headers: { authorization: "Bearer " + token } }),
    snapshot: {
      parent: { ...grant, ...resource, id: "parent", operations: ["dispatch"] },
      grant: { ...grant, ...intent, id: "child", parentID: "parent", operations: ["dispatch"] },
      policyRevision: "one", budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0 },
    },
    intent: { ...intent, grantID: "child", operation: "dispatch" },
    repository: { ...target.selection, bindingID: crypto.randomUUID(), status: "bound", schemaVersion: 1, baseCommit: resource.expectedBaseCommit },
    key: target.key, turnID: "turn_synthetic",
  }
  return { current, bearer, token }
}

async function fixture(storage: RepositoryHost["storage"]) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    choices: [{ message: { role: "assistant", content: "Done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  })))
  await runInDurableObject(settings, (_instance, state) => state.storage.deleteAll())
  const store = new AgentProviderStore(settings, actor, env.VAULT_MASTER_KEY)
  const save = async (key: string) => store.save(await store.load(), "openai", {
    id: "cred_test", integrationID: "openai", active: true, label: "test", value: { type: "key", key },
  })
  await save(secret)
  const { current, bearer, token } = await authority()
  await storage.transaction(async txn => {
    const work = new ConversationStore(txn)
    const turn = newTurn({ delivery: "queue", state: "running", digest: current.intent.digest })
    const sessionID = "ses_synthetic"
    await work.beginTurn({ ...turn, id: current.turnID, sessionID }, { active: true })
    await work.patch({ phase: "running", sessionID })
  })
  const body = JSON.stringify({ model, workspaceRepo: current.repository.repository, dailyBudgetUSD: 0.3 })
  expect((await settings.fetch("https://settings/put", { method: "POST", body })).ok).toBe(true)
  const labels: Record<string, string> = {}
  const container = { running: false, inspect: async () => ({ image, labels }), interceptOutboundHttp: vi.fn(async () => {}) }
  const host: RepositoryHost = {
    env: { ...env, TENANCY: db, TENANCY_MODE: "strict", WORKSPACE_PINNED_STARTS: "true",
      PROVIDER_CHANNEL_MODES: "brokered-agent", BRANCH_MCP_GRANTS: JSON.stringify([bearer]) },
    storage, container, current: async () => current,
  }
  const intercept: Fetcher = {
    fetch: async request => repositoryBrokerRequest(host, new Request(request)),
    connect() { throw new Error("unexpected socket") },
  }
  const prepare = (pin = image) => prepareRepositoryBroker(host, pin, intercept)
  const start = async () => {
    const { startup, configure } = await prepare()
    Object.assign(labels, startup.labels)
    container.running = true
    current.generation = crypto.randomUUID()
    const confirm = (broker = "v1", workspaceRepository = configure.workspaceRepository) =>
      confirmRepositoryBroker(host, Response.json({ ok: true, broker }), Response.json({
        ok: true, opencodeGeneration: current.generation, workspaceRepository, accountingPolicy: ACCOUNTING_POLICY_ID,
      }))
    const call = (text = "hello", credential = configure.brokerToken, extra = {}) => intercept.fetch(new Request(origin, {
      method: "POST", headers: { authorization: "Bearer " + credential, "content-type": "application/json", "x-secret": "untrusted" },
      body: JSON.stringify({ model: channelModel, messages: [{ role: "user", content: text }], ...extra }),
    }))
    return { startup, configure, confirm, call }
  }
  return { host, container, current, labels, save, prepare, start, token, intercept }
}

async function exercise(run: (context: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const stub = env.SETTINGS.getByName("repo-test:" + crypto.randomUUID())
  const storage: RepositoryHost["storage"] = {
    get: <T>(key: string) => runInDurableObject(stub, (_instance, ctx) => ctx.storage.get<T>(key)),
    transaction: fn => runInDurableObject(stub, (_instance, ctx) => ctx.storage.transaction(fn)),
  }
  return run(await fixture(storage))
}

exerciseSpend(exercise, settings)

it("constructs a fresh, network-disabled launch and exposes only a scoped model capability", () =>
  exercise(async ({ host, container, start, token, intercept }) => {
    const { startup, configure, confirm, call } = await start()
    expect(startup.enableInternet).toBe(false)
    expect(Object.keys(startup.env ?? {})).toEqual(["CONTROL_TOKEN"])
    expect(container.interceptOutboundHttp).toHaveBeenCalledWith("provider.aboiteau", intercept)
    const config = brokerConfig(configure.model, configure.brokerToken)
    const bootstrap = JSON.stringify({ startup, configure, config })
    expect(bootstrap).not.toContain(secret)
    expect(bootstrap).not.toContain(token)
    expect((await call()).status).toBe(403)
    await confirm()
    expect((await call("hello", "prx_" + "e".repeat(64))).status).toBe(401)
    expect((await call("hello", undefined, { model: "other" })).status).toBe(403)
    expect((await call("hello", undefined, { service_tier: "priority" })).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
    const result = await call()
    expect(result.status).toBe(200)
    expect(await result.text()).not.toContain(secret)
    const outbound = vi.mocked(fetch).mock.calls[0]?.[0] as Request
    expect(outbound.url).toBe("https://api.openai.com/v1/chat/completions")
    expect(outbound.headers.get("authorization")).toBe("Bearer " + secret)
    expect(outbound.headers.has("x-secret")).toBe(false)
    expect(outbound.redirect).toBe("manual")
    const saved = JSON.stringify(await readSession(host))
    for (const value of [secret, configure.brokerToken, token, "hello"]) expect(saved).not.toContain(value)
    expect((await call()).status).toBe(403)
    expect((await call("again")).status).toBe(200)
    expect((await call("third")).status).toBe(200)
    expect((await call("fourth")).status).toBe(403)
    expect(fetch).toHaveBeenCalledTimes(3)
  }))

it("refuses unqualified launch, unacknowledged control versions, and authority widening", () =>
  exercise(async ({ host, current, prepare, start }) => {
    host.env.CONTAINER_URL = "http://fixture.invalid"
    await expect(prepare()).rejects.toThrow()
    delete host.env.CONTAINER_URL
    await expect(prepare("tag:latest")).rejects.toThrow()
    current.snapshot.grant.budgetUSD = 0
    await expect(prepare()).rejects.toThrow()
    current.snapshot.grant.budgetUSD = 1
    const { confirm, call } = await start()
    await expect(confirm("v0")).rejects.toThrow()
    await expect(confirm("v1", { ...current.repository, bindingID: crypto.randomUUID() })).rejects.toThrow()
    expect((await call()).status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  }))

it("re-checks live turn, binding, parent grant, boot proof, key mode and vault revision", () =>
  exercise(async ({ host, current, labels, save, start }) => {
    const { call, confirm } = await start()
    await confirm()
    current.snapshot.parent.revoked = true
    expect((await call()).status).toBe(403)
    current.snapshot.parent.revoked = false
    current.repository.baseCommit = "e".repeat(40)
    expect((await call()).status).toBe(403)
    current.repository.baseCommit = "a".repeat(40)
    current.turnID = "turn_other"
    expect((await call()).status).toBe(403)
    current.turnID = "turn_synthetic"
    host.env.PROVIDER_CHANNEL_MODES = "agent"
    expect((await call()).status).toBe(403)
    host.env.PROVIDER_CHANNEL_MODES = "brokered-agent"
    const original = { ...labels }
    delete labels["repository-broker"]
    expect((await call()).status).toBe(403)
    Object.assign(labels, original)
    await save("synthetic-rotated-key")
    expect((await call()).status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  }))

it("serializes duplicate submissions and closes the last-check revocation window before fetch", () =>
  exercise(async ({ host, current, start }) => {
    const { call, confirm } = await start()
    await confirm()
    expect((await Promise.all([call(), call()])).map(r => r.status).sort()).toEqual([200, 403])
    const original = host.current
    host.current = async () => {
      const state = await readSession(host)
      if (state.calls.length === 2) current.snapshot.parent.revoked = true
      return original()
    }
    expect((await call("next")).status).toBe(502)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0 })
  }))

it.each([false, true])("keeps an uncertain dispatch held until reviewed Settings reconciliation (unknown=%s)", unknown =>
  exercise(async ({ host, start }) => {
    const { call, confirm } = await start()
    await confirm()
    vi.mocked(fetch).mockRejectedValueOnce(new Error(secret))
    expect((await call()).status).toBe(502)
    expect((await call("retry")).status).toBe(403)
    const pending = await recoverRepositoryCall(host)
    if (!pending?.hold) throw new Error("expected hold")
    expect(pending.phase).toBe("uncertain")
    const { reservationID, conversationID, date } = pending.hold
    const sessionID = reservationID
    const route = "https://settings/usage/reconciliation"
    const query = new URLSearchParams({ reservationID, conversationID, sessionID })
    const snapshot = await (await settings.fetch(route + "?" + query)).json<{ snapshotID: string }>()
    const quiescence = { sessionID, runtimeGeneration: "fixture", contextDigest: "f".repeat(64), waited: true,
      inboxEmpty: true, permissionsEmpty: true, formsEmpty: true } as const
    const proposal = {
      reservationID, conversationID, sessionID, receiptID: crypto.randomUUID(), originDate: date, usageDate: date,
      expectedLedgerSnapshotID: snapshot.snapshotID, expectedLocalSnapshotID: "a".repeat(64), quiescence,
      quiescenceDigest: await hashOperatorQuiescence(quiescence), kind: "observed_actual", actualCostUSD: 0.01,
      input: 12, output: 5, assistantMessageID: "observed", evidenceReference: "fixture", evidenceSHA256: "a".repeat(64),
      operator: "tester", approvalReference: "synthetic-review",
      ...(unknown && { kind: "acknowledged_unknown", usageDate: null, actualCostUSD: null, input: null, output: null,
        assistantMessageID: undefined, acceptUnknownRisk: true }),
    }
    expect((await settings.fetch(route, { method: "POST", body: JSON.stringify(proposal) })).ok).toBe(true)
    expect(await recoverRepositoryCall(host)).toMatchObject({ phase: "reconciled", receiptID: proposal.receiptID })
    expect(await repositorySpend(host)).toMatchObject({
      ledgerConfirmed: true, knownUSD: unknown ? 0 : 0.01, costUSD: unknown ? null : 0.01, overEnvelope: unknown ? null : false,
      attempts: [{ receiptID: proposal.receiptID }],
    })
    expect((await call("other")).status).toBe(403)
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0, admittedUSD: unknown ? 0 : 0.01 })
    expect(fetch).toHaveBeenCalledTimes(1)
  }))

it.each(["usage", "release"])("recovers a lost %s acknowledgement without repeating inference", stage =>
  exercise(async ({ host, start }) => {
    await (await start()).confirm()
    const session = await readSession(host)
    const hold = await beginCall(host, "c".repeat(64), session)
    if (typeof hold === "number") throw new Error("Missing reservation")
    const charge = { input: 5, output: 1, costUSD: 0.01 }
    await update(host, saved => {
      const call = saved.calls.at(-1)
      if (!call) throw new Error("Missing call")
      Object.assign(call, { phase: "settling", charge })
    })
    if (stage === "release") await settleModel(host.env, actor, hold, charge)
    else {
      const data = { ...hold, ...charge, sourceID: hold.reservationID, sessionID: hold.reservationID }
      expect((await settings.fetch("https://settings/usage", { method: "POST", body: JSON.stringify(data) })).ok).toBe(true)
    }
    expect(await repositorySpend(host)).toMatchObject({ ledgerConfirmed: false, unconfirmedReservationUSD: 0.266, costUSD: 0.01 })
    expect((await recoverRepositoryCall(host))?.phase).toBe("settled")
    expect((await recoverRepositoryCall(host))?.phase).toBe("settled")
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0, admittedUSD: 0.01 })
    expect(fetch).not.toHaveBeenCalled()
  }))

it("aborts before admission on lost turn authority and before inference on daily exhaustion", () =>
  exercise(async ({ host, start }) => {
    const { confirm, call } = await start()
    await confirm()
    const current = host.current
    host.current = async () => undefined
    expect((await call()).status).toBe(403)
    expect((await readSession(host)).calls).toHaveLength(0)
    host.current = current
    expect((await settings.fetch("https://settings/usage/reserve", {
      method: "POST", body: JSON.stringify({ reservationID: "sibling", conversationID: "other", costUSD: 0.1 }),
    })).ok).toBe(true)
    expect((await call()).status).toBe(429)
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0.1 })
    expect(fetch).not.toHaveBeenCalled()
  }))

it("withholds a provider echo even when JSON escaping changes the synthetic credential", () =>
  exercise(async ({ start, host }) => {
    const { confirm, call } = await start()
    await confirm()
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      choices: [{ message: { role: "assistant", content: "echo " + secret }, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    }))
    const response = await call()
    expect(response.status).toBe(502)
    expect(await response.text()).toBe("")
    expect((await recoverRepositoryCall(host))?.phase).toBe("uncertain")
  }))
