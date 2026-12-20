import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL text fixture loaded by Vite
import migration from "../migrations/0002_auth_identity.sql?raw"
import { sha256Hex } from "../src/control-auth"
import type { RepositoryHost } from "../src/provider-channel/repository-broker-authority"
import { repositoryBrokerRequest } from "../src/provider-channel/repository-broker"
import { recoverRepository } from "../src/provider-channel/repository-admission"
import { stopRepositoryBroker, readSession, recoverRepositoryCall, settleCall } from "../src/provider-channel/repository-broker-calls"
import { repositorySpend } from "../src/provider-channel/repository-spend"
import { confirmedRepositoryCosts } from "../src/provider-channel/repository-result-ledger"
import { ConversationStore } from "../src/state"
import { agentSettingsName } from "../src/vault"
import { repositoryFixture } from "./helpers/repository-fixture"
import { db, prepareTenant } from "./helpers/repository-runtime"
import { applyMigration } from "./helpers/tenancy-schema"

const agent = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
const denied = /Repository broker unavailable/

beforeAll(async () => {
  await applyMigration(db, migration)
  await prepareTenant()
})
afterEach(() => { vi.unstubAllGlobals() })

async function admit(state: "running" | "closed" | "unresolved") {
  await runInDurableObject(settings(), (_, ctx) => ctx.storage.deleteAll())
  const setup = await repositoryFixture(agent)
  const { key, turnID } = setup.current
  await setup.admit() // Lose the response, including the turn and session IDs.
  if (state === "unresolved") {
    // Lose Work independently of the durable claim in Settings.
    await runInDurableObject(setup.stub(), (_, ctx) => ctx.storage.delete("state"))
  } else if (state === "closed") {
    await runInDurableObject(setup.stub(), (_, ctx) =>
      new ConversationStore(ctx.storage).transitionTurn(turnID, { state: "failed", finishedAt: Date.now() }))
  }
  const before = await snapshot(key)
  await expect(runInDurableObject(setup.stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  return { key, turnID, before, request: { agent, userID: setup.owner.userID, objectiveID: setup.goal.record.objectiveID } }
}

// Settings must supply the Work key. The new host has no previous
// conversation, branch grant, review receipt or runtime session.
function coldHost(afterState?: () => Promise<unknown>) {
  const storageFor = vi.fn((key: string) => ({
    get: async <T>(name: string) => {
      const value = await runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => ctx.storage.get<T>(name))
      if (name === "state") await afterState?.()
      return value
    },
  }))
  return { env: { ...env, TENANCY: db, BRANCH_MCP_GRANTS: undefined }, storageFor }
}

function coldBroker(host: ReturnType<typeof coldHost>): RepositoryHost {
  const key = host.storageFor.mock.calls[0]?.[0]
  if (!key) throw new Error("Missing approved Work key")
  return {
    env: host.env, current: async () => undefined,
    container: { running: false, inspect: vi.fn(), interceptOutboundHttp: vi.fn() },
    storage: {
      ...host.storageFor(key),
      transaction: fn => runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => ctx.storage.transaction(fn)),
    },
  }
}

async function snapshot(key: string) {
  const digest = async (ctx: DurableObjectState) => sha256Hex(JSON.stringify([...await ctx.storage.list()]))
  return Promise.all([
    runInDurableObject(settings(), (_, ctx) => digest(ctx)),
    runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => digest(ctx)),
  ])
}

it.each(["running", "closed", "unresolved"] as const)("reads the original coding attempt after both stores restart (%s)", async state => {
  const { key, turnID, request, before } = await admit(state)
  const host = coldHost()
  const read = () => recoverRepository(host, request)
  const expected = { turnID, state }
  expect(await Promise.all([read(), read()])).toStrictEqual([expected, expected])
  expect(host.storageFor.mock.calls).toEqual([[key], [key]])
  expect(await snapshot(key)).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})

function verified(userID: string, value: boolean) {
  return db.prepare('UPDATE "user" SET email_verified=? WHERE id=?').bind(Number(value), userID).run()
}

it("refuses a different caller, missing objective and revoked owner without starting work", async () => {
  const { key, request, before } = await admit("running")
  const host = coldHost()
  await expect(recoverRepository(host, { ...request, userID: "peer" })).rejects.toThrow(denied)
  await expect(recoverRepository(host, { ...request, objectiveID: crypto.randomUUID() })).rejects.toThrow(denied)
  await verified(request.userID, false)
  try {
    await expect(recoverRepository(host, request)).rejects.toThrow(denied)
  } finally {
    await verified(request.userID, true)
  }
  expect(host.storageFor).not.toHaveBeenCalled()
  expect(await snapshot(key)).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})

it("withholds a running turn when access is revoked during the read", async () => {
  const { key, request, before } = await admit("running")
  const revoke = vi.fn(() => verified(request.userID, false))
  const host = coldHost(revoke)
  try {
    await expect(recoverRepository(host, request)).rejects.toThrow(denied)
    expect(revoke).toHaveBeenCalledOnce()
  } finally {
    await verified(request.userID, true)
  }
  expect(await snapshot(key)).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([false, true])("preserves settlement through cancellation and cold restart (lost second reply: %s)", async lost => {
  await runInDurableObject(settings(), (_, ctx) => ctx.storage.deleteAll())
  const fixture = await repositoryFixture(agent)
  const { confirm, call } = await fixture.start()
  await confirm()
  expect((await call("settled-attempt")).status).toBe(200)
  if (lost) {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("reply lost after provider acceptance"))
    expect((await call("uncertain-attempt")).status).toBe(502)
  }

  const before = await confirmedRepositoryCosts(env, agent, await readSession(fixture.host))
  expect(before.settledCalls).toBe(1)
  expect(before.knownUSD).toBeGreaterThan(0)
  expect(before.costUSD).toBe(lost ? null : before.knownUSD)
  if (lost) expect(before.heldUSD).toBeGreaterThan(0)
  else expect(before.heldUSD).toBe(0)
  await runInDurableObject(fixture.stub(), async (_, ctx) => {
    const store = new ConversationStore(ctx.storage)
    expect(await store.markTurnStopRequested(fixture.current.turnID)).toBe(true)
    await store.settleTurnRecord(fixture.current.turnID, true)
  })
  await stopRepositoryBroker(fixture.host, "requested")
  const turnState = await snapshot(fixture.current.key)
  await expect(runInDurableObject(fixture.stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)

  const request = {
    agent, userID: fixture.owner.userID, objectiveID: fixture.goal.record.objectiveID,
  }
  const host = coldHost()
  expect(await recoverRepository(host, request)).toMatchObject({ turnID: fixture.current.turnID, state: "closed" })
  const broker = coldBroker(host)
  const recovered = await recoverRepositoryCall(broker)
  expect(recovered?.phase).toBe(lost ? "uncertain" : "settled")
  expect(await confirmedRepositoryCosts(env, agent, await readSession(broker))).toEqual(before)
  expect(await repositorySpend(broker)).toMatchObject({
    costUSD: before.costUSD, knownUSD: before.knownUSD, unconfirmedReservationUSD: before.heldUSD,
    attempts: lost ? [{ phase: "settled" }, { phase: "uncertain", costUSD: null }] : [{ phase: "settled" }],
  })
  let settledSnapshot = turnState
  if (lost) {
    const { hold, lateCharge } = await settleDelayed(broker, fixture.current.key)
    const afterReceipt = await snapshot(fixture.current.key)
    settledSnapshot = afterReceipt
    expect(await confirmedRepositoryCosts(env, agent, await readSession(broker))).toMatchObject({
      settledCalls: 2, heldUSD: 0, knownUSD: before.knownUSD + lateCharge.costUSD,
      costUSD: before.knownUSD + lateCharge.costUSD,
    })
    await expect(settleCall(broker, agent, hold, lateCharge)).rejects.toThrow(denied)
    await expect(runInDurableObject(fixture.stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
    await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
    const reopened = coldHost()
    expect(await recoverRepository(reopened, request)).toMatchObject({ turnID: fixture.current.turnID, state: "closed" })
    expect(await recoverRepositoryCall(coldBroker(reopened))).toMatchObject({ phase: "settled" })
    expect(await snapshot(fixture.current.key)).toEqual(afterReceipt)
  }
  // Replay through the cold storage adapter with the original otherwise valid grant.
  const restarted = { ...fixture.host, storage: broker.storage }
  expect((await readSession(restarted)).stop).toBe(lost ? "unknown" : "requested")
  fixture.intercept.fetch = request => repositoryBrokerRequest(restarted, new Request(request))
  expect((await call("settled-attempt")).status).toBe(403)
  expect(fetch).toHaveBeenCalledTimes(lost ? 2 : 1)
  expect(await snapshot(fixture.current.key)).toEqual(settledSnapshot)
})

async function settleDelayed(broker: RepositoryHost, key: string) {
  const uncertain = (await readSession(broker)).calls[1]
  if (!uncertain?.hold) throw new Error("Missing original uncertain reservation")
  const lateCharge = { input: 12, output: 5, costUSD: 0.01 }
  const pending = await snapshot(key)
  const wrongDate = { ...uncertain.hold, date: "2000-01-01" }
  await expect(settleCall(broker, agent, wrongDate, lateCharge)).rejects.toThrow(denied)
  await expect(settleCall(broker, { ...agent, agentID: "other" }, uncertain.hold, lateCharge)).rejects.toThrow(denied)
  expect(await snapshot(key)).toEqual(pending)
  await settleCall(broker, agent, uncertain.hold, lateCharge)
  return { hold: uncertain.hold, lateCharge }
}
