import { prepareRepositoryBroker } from "../src/provider-channel/repository-broker"
import { newTurn, publicTurn, turnDigest } from "../src/turns"
import { ConversationStore } from "../src/state"
import { ConversationDeliveryControls } from "../src/conversation/delivery-controls"
import { WORK_RUN_TRANSFER_SOURCE_PATH } from "../src/work-run-transfer"
import { cancelTurn, passiveReadRoute, turnStatusReceipt } from "../src/conversation/turn-replies"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { repositoryFixture, secret } from "./helpers/repository-fixture"
// @ts-expect-error SQL file loaded as raw text by Vite.
import migration from "../migrations/0002_auth_identity.sql?raw"
import { exerciseSpend } from "./helpers/repository-spend"
import { repositorySpend } from "../src/provider-channel/repository-spend"
import { applyMigration } from "./helpers/tenancy-schema"
import { hashOperatorQuiescence } from "../src/operator-reconciliation"
import { beginCall, readSession, recoverRepositoryCall, update } from "../src/provider-channel/repository-broker-calls"
import { settleModel } from "../src/provider-channel/model"
import { brokerConfig } from "../src/provider-proxy-config"
import { agentSettingsName } from "../src/vault"

const actor = { tenantID: "repo", agentID: "runner" }
const db = env.TENANCY as D1Database
const settings = env.SETTINGS.getByName(agentSettingsName(actor))

beforeAll(async () => {
  await applyMigration(db, migration)
  await db.prepare('INSERT INTO "user" (id,name,email,email_verified) VALUES (?,?,?,1)').bind("owner", "Owner", "owner@example.test").run()
  await db.prepare("INSERT INTO tenants (id,name,created_at,owner_user_id) VALUES ('repo','Home',1,'owner')").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('runner','repo','Runner',1)").run()
})
afterEach(() => vi.unstubAllGlobals())

async function exercise(run: (context: Awaited<ReturnType<typeof repositoryFixture>>) => Promise<void>) {
  await runInDurableObject(settings, (_instance, state) => state.storage.deleteAll())
  return run(await repositoryFixture(actor))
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
  exercise(async ({ host, start, stub, current }) => {
    const { call, confirm } = await start()
    await confirm()
    vi.mocked(fetch).mockRejectedValueOnce(new Error(secret))
    expect((await call()).status).toBe(502)
    expect((await call("retry")).status).toBe(403)
    const pending = await recoverRepositoryCall(host)
    if (!pending?.hold) throw new Error("expected hold")
    expect(pending.phase).toBe("uncertain")
    const closure = () => runInDurableObject(stub(), async (_, ctx) => {
      const turn = await new ConversationStore(ctx.storage).getTurn(current.turnID)
      return turn && publicTurn(turn)
    })
    await runInDurableObject(stub(), async (_, ctx) => {
      const store = new ConversationStore(ctx.storage)
      await store.markTurnStopRequested(current.turnID)
      await store.settleTurnRecord(current.turnID, true)
    })
    expect(await closure()).toMatchObject({ accounting: { state: "unknown" }, cancellation: { settled: false } })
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
    expect(await closure()).toMatchObject({
      accounting: { state: unknown ? "unknown" : "settled" }, cancellation: { settled: true, observedStop: false },
    })
    expect(await repositorySpend(host)).toMatchObject({
      ledgerConfirmed: true, knownUSD: unknown ? 0 : 0.01, costUSD: unknown ? null : 0.01, overEnvelope: unknown ? null : false,
      attempts: [{ receiptID: proposal.receiptID }],
    })
    expect((await call("other")).status).toBe(403)
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0, admittedUSD: unknown ? 0 : 0.01 })
    expect(fetch).toHaveBeenCalledTimes(1)
  }))

async function closedWorkStatus(stub: Awaited<ReturnType<typeof repositoryFixture>>["stub"], id: string) {
  return runInDurableObject(stub(), async (_, ctx) => {
    const store = new ConversationStore(ctx.storage)
    await store.markTurnStopRequested(id)
    await store.settleTurnRecord(id, true)
    return (await turnStatusReceipt(store, id)).json()
  })
}

it("keeps a pending admission distinct from a billable send during Work closure", () =>
  exercise(async ({ host, start, stub, current }) => {
    await (await start()).confirm()
    await update(host, saved => saved.calls.push({ id: crypto.randomUUID(), digest: "c".repeat(64), phase: "reserving" }))
    expect(await closedWorkStatus(stub, current.turnID)).toMatchObject({ turn: { cancellation: { settled: false } } })
    expect(await repositorySpend(host)).toMatchObject({ costUSD: 0, ledgerConfirmed: false })
    await recoverRepositoryCall(host)
    expect(await closedWorkStatus(stub, current.turnID)).toMatchObject({ turn: { cancellation: { settled: true } } })
    expect(fetch).not.toHaveBeenCalled()
  }))

it.each(["usage", "release"])("recovers a lost %s acknowledgement without repeating inference", stage =>
  exercise(async ({ host, start, stub, current }) => {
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
    expect(await closedWorkStatus(stub, current.turnID)).toMatchObject({ turn: {
      cancellation: { settled: false }, accounting: { state: "unknown" },
    } })
    expect((await recoverRepositoryCall(host))?.phase).toBe("settled")
    expect((await recoverRepositoryCall(host))?.phase).toBe("settled")
    expect(await closedWorkStatus(stub, current.turnID)).toMatchObject({ turn: {
      cancellation: { settled: true }, accounting: { state: "settled" },
    } })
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
      method: "POST", body: JSON.stringify({ reservationID: "sibling", conversationID: "other", costUSD: 0.8 }),
    })).ok).toBe(true)
    expect((await call()).status).toBe(429)
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0.8 })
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

it("refuses to allocate a broker after cancellation, even with a current grant", () =>
  exercise(async ({ stub, current, admit, host, intercept }) => {
    await admit()
    await runInDurableObject(stub(), async (_instance, ctx) => {
      const store = new ConversationStore(ctx.storage)
      expect(await store.markTurnStopRequested(current.turnID)).toBe(true)
    })
    await expect(prepareRepositoryBroker(host, "fixture@sha256:" + "a".repeat(64), intercept)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  }))

it("refuses a stale grant after a different Work session replaces the same turn", () =>
  exercise(async ({ stub, start }) => {
    const { confirm, call } = await start()
    await confirm()
    await runInDurableObject(stub(), (_instance, ctx) =>
      new ConversationStore(ctx.storage).patch({ sessionID: "ses_successor" }))
    expect((await call()).status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  }))

it("rechecks cancellation at the provider effect boundary and sends nothing", () =>
  exercise(async ({ host, stub, current, start }) => {
    const { confirm, call } = await start()
    await confirm()
    const original = host.current
    let stopped = false
    host.current = async () => {
      if (!stopped && (await readSession(host)).calls.length === 1) {
        stopped = await runInDurableObject(stub(), (_instance, ctx) =>
          new ConversationStore(ctx.storage).markTurnStopRequested(current.turnID))
      }
      return original()
    }
    expect((await call()).status).toBe(502)
    expect(stopped).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0 })
  }))

it.each([true, false])("rolls back a failed deferred stop but retains an ambiguous sent stop (warm=%s)", warm =>
  exercise(async ({ stub, current, start, host }) => {
    const { confirm, call } = await start()
    await confirm()
    await runInDurableObject(stub(), async (_instance, ctx) => {
      const store = new ConversationStore(ctx.storage)
      const controls = new ConversationDeliveryControls({
        storage: ctx.storage, store, withLock: task => task(), runtimeAvailable: () => warm,
        admitting: () => false, unavailable: async () => false, queueLimit: 10, steer: async () => {},
        interrupt: async () => { throw new Error("lost acknowledgement") },
        schedule: async () => { throw new Error("alarm unavailable") }, cancelAdmission: async () => {}, event: async () => {},
      })
      const cancel = () => cancelTurn(controls, current.turnID)
      expect((await cancel()).status).toBe(warm ? 502 : 503)
      const turn = await store.getTurn(current.turnID)
      const intent = await ctx.storage.get("interruptIntent")
      if (warm) {
        expect((await cancel()).status).toBe(409)
        expect(turn?.cancellation).toMatchObject({ requested: true, observedStop: false, settled: false })
        expect(intent).toMatchObject({ status: "ambiguous" })
      } else {
        expect(turn?.cancellation).toBeUndefined()
        expect(intent).toBeUndefined()
      }
    })
    expect((await readSession(host)).stop).toBe(warm ? "requested" : undefined)
    expect((await call()).status).toBe(warm ? 403 : 200)
    expect(fetch).toHaveBeenCalledTimes(warm ? 0 : 1)
  }))

it("rejects a grant for a different checkout of the same branch", () =>
  exercise(async ({ current, prepare }) => {
    current.repository.bindingID = crypto.randomUUID()
    await expect(prepare()).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  }))

it("keeps missing provider usage visible on an otherwise completed turn and refuses transfer", () =>
  exercise(async ({ stub, current, start }) => {
    const { confirm, call } = await start()
    await confirm()
    vi.mocked(fetch).mockRejectedValueOnce(new Error("unknown usage"))
    expect((await call()).status).toBe(502)
    const id = current.turnID
    await runInDurableObject(stub(), async (_, ctx) => {
      const store = new ConversationStore(ctx.storage)
      await store.settleTurnRecord(id, false)
      const status = await turnStatusReceipt(store, id)
      expect(await status.json()).toMatchObject({ turn: {
        state: "completed", accounting: { state: "unknown" }, cancellation: { requested: false },
      } })
      const unused = async () => { throw new Error("unexpected action") }
      const result = await passiveReadRoute(new Request("https://conversation" + WORK_RUN_TRANSFER_SOURCE_PATH + id),
        store, { cancel: unused, questions: unused, answer: unused })
      expect(await result?.json()).toEqual({ error: "transfer_source_not_settled" })
    })
  }))

it("refuses a running Work turn with no persisted coding admission", () =>
  exercise(async ({ host, current, review, goal, intercept }) => {
    // A matching order and a synthetic running turn alone used to suffice.
    const { workOrder } = goal.record.current
    const digest = await turnDigest({ delivery: "queue", text: workOrder.goal, workOrder })
    const turn = newTurn({ delivery: "queue", state: "running", digest })
    await host.storage.transaction(async txn => {
      const store = new ConversationStore(txn)
      await store.beginTurn({ ...turn, id: current.turnID, sessionID: review.sessionID }, { active: true, workOrder })
      await store.patch({ phase: "running", sessionID: review.sessionID })
    })
    const prepared = prepareRepositoryBroker(host, "fixture@sha256:" + "a".repeat(64), intercept)
    await expect(prepared.then(() => true)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  }))

it("does not send when the durable stop wins after verification but before the dispatch claim", () =>
  exercise(async ({ host, start, current, stub }) => {
    const { confirm, call } = await start()
    await confirm()
    const transaction = host.storage.transaction
    let stopped = false
    host.storage.transaction = async task => {
      if (!stopped && (await readSession(host)).calls.at(-1)?.phase === "uncertain") {
        stopped = await runInDurableObject(stub(), (_, ctx) =>
          new ConversationStore(ctx.storage).markTurnStopRequested(current.turnID))
      }
      return transaction(task)
    }
    expect((await call()).status).toBe(502)
    expect(stopped).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ reservedUSD: 0 })
  }))
