import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error SQL text fixture loaded by Vite
import migration from "../migrations/0002_auth_identity.sql?raw"
import type { ModelHold } from "../src/provider-channel/model"
import { confirmedRepositoryCosts } from "../src/provider-channel/repository-result-ledger"
import { hashOperatorQuiescence, operatorOwnerKey, operatorReceiptKey } from "../src/operator-reconciliation"
import { brokerState, readSession, recoverRepositoryCall, settleCall, type Session } from "../src/provider-channel/repository-broker-calls"
import { reservationRetirementKey } from "../src/settings-reservations"
import { agentSettingsName } from "../src/vault"
import { repositoryFixture } from "./helpers/repository-fixture"
import { assertNoAccountingWrite } from "./helpers/qualification-ledger"
import { db, prepareTenant } from "./helpers/repository-runtime"
import { applyMigration } from "./helpers/tenancy-schema"

const actor = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(actor))
const costs = (session: Session) => confirmedRepositoryCosts(env, actor, session)
const unavailable = /Repository accounting unavailable/
const records = () => runInDurableObject(settings(), (_, ctx) => ctx.storage.list())

beforeAll(async () => { await applyMigration(db, migration); await prepareTenant() })
beforeEach(async () => { await runInDurableObject(settings(), (_, ctx) => ctx.storage.deleteAll()) })
afterEach(() => { vi.unstubAllGlobals() })

async function run(unknown = false) {
  const f = await repositoryFixture(actor)
  const { confirm, call } = await f.start()
  await confirm()
  for (const step of ["read", "edit", "finish"]) {
    const lost = unknown && step === "finish"
    if (lost) vi.mocked(fetch).mockRejectedValueOnce(new Error("lost provider reply"))
    else vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      choices: [{ message: { role: "assistant", content: "Synthetic" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }))
    expect((await call(step)).status).toBe(lost ? 502 : 200)
  }
  return { session: await readSession(f.host), ...f }
}

async function restart(stub: Awaited<ReturnType<typeof run>>["stub"]) {
  await expect(runInDurableObject(stub(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
}

function releaseHold(hold: ModelHold) {
  return settings().fetch("https://settings/usage/release", { method: "POST", body: JSON.stringify(hold) })
}

it("verifies three scoped settlements after both stores restart without writes, sends or caller data", async () => {
  const { host, stub, session } = await run()
  const expected = await costs(session)
  expect(expected).toEqual({
    settledCalls: 3, knownUSD: expect.closeTo(0.00006, 10), costUSD: expect.closeTo(0.00006, 10),
    heldUSD: 0, ledgerSHA256: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  await restart(stub)
  const before = await records()
  expect(await costs(await readSession(host))).toEqual(expected)
  expect(await records()).toEqual(before)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("rejects replay, substitutions from a second settled grant, truncation and amount changes", async () => {
  const { session } = await run()
  const before = await costs(session)
  const sibling = (await run()).session
  expect(await costs(session)).toEqual(before)
  expect((await costs(sibling)).ledgerSHA256).not.toBe(before.ledgerSHA256)
  const [first, second, last] = session.calls
  if (!first?.charge || !second || !last) throw new Error("Expected three calls")
  for (const calls of [
    sibling.calls, [first, first, last], [second, first, last], [first, second],
    [first, second, { ...last, digest: first.digest }],
    [{ ...first, charge: { ...first.charge, costUSD: 0 } }, second, last],
  ]) await expect(costs({ ...session, calls })).rejects.toThrow(unavailable)
  await expect(costs({ ...session, fingerprint: "a".repeat(64) })).rejects.toThrow(unavailable)
  await expect(costs({ ...session, allocation: sibling.allocation })).rejects.toThrow(unavailable)
  await expect(confirmedRepositoryCosts(env, { ...actor, agentID: "other" }, session)).rejects.toThrow(unavailable)
})

it("requires matching source, aggregate and release evidence in Settings for each charge", async () => {
  const { session } = await run()
  const hold = session.calls[0]?.hold
  if (!hold) throw new Error("Missing hold")
  const { conversationID, reservationID, date } = hold
  const source = "usage-source:" + JSON.stringify([conversationID, reservationID, reservationID])
  const aggregate = `usage:${date}:${conversationID}`
  const release = reservationRetirementKey(conversationID, reservationID)
  for (const key of [source, aggregate, release]) {
    const original = (await records()).get(key)
    if (typeof original !== "object" || !original) throw new Error("Missing evidence")
    await runInDurableObject(settings(), (_, { storage }) => storage.delete(key))
    await expect(costs(session)).rejects.toThrow(unavailable)
    const mismatch = key === release ? { reservationID: crypto.randomUUID() } : { costUSD: 0 }
    await runInDurableObject(settings(), (_, { storage }) => storage.put(key, { ...original, ...mismatch }))
    await expect(costs(session)).rejects.toThrow(unavailable)
    await runInDurableObject(settings(), (_, { storage }) => storage.put(key, original))
  }
  expect((await costs(session)).settledCalls).toBe(3)
  const duplicate = "usage-source:" + JSON.stringify([conversationID, reservationID, "replay"])
  await runInDurableObject(settings(), (_, { storage }) => storage.put(duplicate, { costUSD: 0 }))
  await expect(costs(session)).rejects.toThrow(unavailable)
})

it("preserves an unknown liability after release and refuses a missing, altered or truncated hold", async () => {
  const { session } = await run(true)
  const hold = session.calls[2]?.hold
  if (!hold) throw new Error("Missing hold")
  const expected = await costs(session)
  expect(expected).toMatchObject({ knownUSD: 0.00004, costUSD: null, heldUSD: 0.266, settledCalls: 2 })
  await expect(costs({ ...session, calls: session.calls.slice(0, 2) })).rejects.toThrow(unavailable)
  const key = "reservation:" + hold.conversationID
  await runInDurableObject(settings(), (_, { storage }) => storage.delete(key))
  await expect(costs(session)).rejects.toThrow(unavailable)
  await runInDurableObject(settings(), (_, { storage }) => storage.put(key, { ...hold, costUSD: 0 }))
  await expect(costs(session)).rejects.toThrow(unavailable)
  await runInDurableObject(settings(), (_, { storage }) => storage.put(key, { ...hold, costUSD: 0.266 }))
  const res = await releaseHold(hold)
  expect(res.ok).toBe(true)
  const before = await records()
  expect(await costs(session)).toEqual({ ...expected, heldUSD: 0 })
  expect(await records()).toEqual(before)
})

it("rejects an active unknown hold with mismatched, malformed or inconsistent pinned pricing", async () => {
  const { session } = await run(true)
  const hold = session.calls[2]?.hold
  if (!hold) throw new Error("Missing hold")
  const pending = await costs(session)
  expect(pending.heldUSD).toBe(0.266)
  const key = "reservation:" + hold.conversationID
  const stored = (await records()).get(key) as Record<string, unknown> | undefined
  const pricing = stored?.pricing as Record<string, unknown> | undefined
  if (!stored || !pricing) throw new Error("Missing pinned pricing")
  expect(pricing).toMatchObject({
    kind: "broker-call", guarantee: "broker-pre-call", model: "openai/gpt-6-luna",
    basis: "catalog-worst-case-v1", worstCaseUSD: 0.265572,
  })
  for (const mutation of [
    { priceVersion: "other/catalog" }, { model: "openai/other" }, { kind: "aux" },
    { guarantee: "admission-ceiling" }, { basis: "legacy-fixed-hold" }, { worstCaseUSD: 0.5 },
    { worstCaseUSD: 0.265571 }, { worstCaseUSD: "0.265572" }, { extra: true },
  ]) {
    await runInDurableObject(settings(), (_, { storage }) =>
      storage.put(key, { ...stored, pricing: { ...pricing, ...mutation } }))
    await expect(costs(session)).rejects.toThrow(unavailable)
  }
  await runInDurableObject(settings(), (_, { storage }) => storage.put(key, stored))
  expect(await costs(session)).toEqual(pending)
})

it.each([false, true])("does not infer a native charge from an operator decision (unknown=%s)", async unknown => {
  const { host, session } = await run(true)
  const pending = await costs(session)
  const hold = session.calls[2]?.hold
  if (!hold) throw new Error("Expected unresolved reservation")
  const { reservationID, conversationID, date } = hold
  expect(reservationID).toMatch(/^[0-9a-f]{128}$/)
  const route = "https://settings/usage/reconciliation"
  const owner = { conversationID, reservationID, sessionID: reservationID }
  const preview = await settings().fetch(route + "?" + new URLSearchParams(owner))
  const { snapshotID } = await preview.json<{ snapshotID: string }>()
  const quiescence = { sessionID: reservationID, runtimeGeneration: "fixture", contextDigest: "d".repeat(64),
    waited: true, inboxEmpty: true, permissionsEmpty: true, formsEmpty: true } as const
  const decision = unknown
    ? { kind: "acknowledged_unknown", usageDate: null, actualCostUSD: null, input: null, output: null, acceptUnknownRisk: true }
    : { kind: "observed_actual", usageDate: date, actualCostUSD: 0.01, input: 12, output: 5, assistantMessageID: "observed" }
  const receiptID = crypto.randomUUID()
  const body = JSON.stringify({
    ...owner, ...decision, originDate: date, receiptID, expectedLedgerSnapshotID: snapshotID,
    expectedLocalSnapshotID: "a".repeat(64), quiescence, quiescenceDigest: await hashOperatorQuiescence(quiescence),
    evidenceReference: "fixture", evidenceSHA256: "e".repeat(64), operator: "tester", approvalReference: "test",
  })
  expect((await settings().fetch(route, { method: "POST", body })).ok).toBe(true)
  expect((await recoverRepositoryCall(host))?.phase).toBe("reconciled")
  const current = await readSession(host)
  if (!unknown) {
    await expect(costs(current)).rejects.toThrow(unavailable)
    return
  }
  expect(await costs(current)).toEqual({ ...pending, heldUSD: 0 })
  const evidence = await records()
  for (const key of [operatorOwnerKey(conversationID, reservationID), operatorReceiptKey(receiptID)]) {
    const original = evidence.get(key)
    if (original === undefined) throw new Error("Missing operator evidence")
    await runInDurableObject(settings(), (_, { storage }) => storage.delete(key))
    await expect(costs(current)).rejects.toThrow(unavailable)
    await runInDurableObject(settings(), (_, { storage }) => storage.put(key, original))
  }
  expect(await costs(current)).toEqual({ ...pending, heldUSD: 0 })
})

it("keeps a restarted uncertain send unpriced across competing reads, recovery and release", async () => {
  const { host, stub, session } = await run(true)
  const hold = session.calls[2]?.hold
  const first = session.calls[0]
  if (!hold || !first) throw new Error("Missing attempts")
  const pending = await costs(session)
  await restart(stub)
  expect((await releaseHold({ ...hold, reservationID: first.id })).status).toBe(409)
  expect(await costs(await readSession(host))).toEqual(pending)
  const [observed, released, recovered] = await Promise.all([
    costs(session), releaseHold(hold), recoverRepositoryCall(host),
  ])
  expect(released.ok).toBe(true)
  expect(recovered).toMatchObject({ id: hold.reservationID, phase: "uncertain" })
  const unpriced = { ...pending, heldUSD: 0 }
  expect([pending, unpriced]).toContainEqual(observed)
  await restart(stub)
  const before = await records()
  const current = await readSession(host)
  expect(await Promise.all([costs(current), costs(session)])).toEqual([unpriced, unpriced])
  expect(unpriced).toMatchObject({ costUSD: null, knownUSD: 0.00004, settledCalls: 2 })
  expect(await records()).toEqual(before)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("keeps the restarted unknown hold intact when another tenant requests release", async () => {
  const { host, stub, session } = await run(true)
  const hold = session.calls[2]?.hold
  if (!hold) throw new Error("Missing uncertain hold")
  const pending = await costs(session)
  await restart(stub)

  const otherTenant = { tenantID: "other-runtime", agentID: actor.agentID }
  const otherSettings = env.SETTINGS.getByName(agentSettingsName(otherTenant))
  const before = await records()
  expect((await otherSettings.fetch("https://settings/usage/release", {
    method: "POST", body: JSON.stringify(hold),
  })).status).toBe(200)
  await expect(confirmedRepositoryCosts(env, otherTenant, session)).rejects.toThrow(unavailable)
  expect(await records()).toEqual(before)
  expect(await costs(await readSession(host))).toEqual(pending)
  expect(fetch).toHaveBeenCalledTimes(3)
})

function compareRecovery(committed: Map<string, unknown>, before: Map<string, unknown>, hold: ModelHold) {
  const recovered = new Map(before)
  // Successful duplicate reports refresh only these two timestamps.
  const sourceKey = "usage-source:" + JSON.stringify([hold.conversationID, hold.reservationID, hold.reservationID])
  for (const key of [sourceKey, "usage:" + hold.date + ":" + hold.conversationID]) {
    for (const rows of [committed, recovered]) {
      const row = rows.get(key) as { updatedAt: number }
      expect(row.updatedAt).toBeGreaterThan(0)
      rows.set(key, { ...row, updatedAt: 0 })
    }
  }
  assertNoAccountingWrite(committed, recovered)
}

it("replays late usage once after release and a failed final broker write, without moving cost between attempts", async () => {
  const { host, stub, session } = await run(true)
  const hold = session.calls[2]?.hold
  if (!hold) throw new Error("Missing uncertain hold")
  const release = await releaseHold(hold)
  expect(release.ok).toBe(true)
  const pending = await costs(session)
  expect(pending.costUSD).toBeNull()
  const originalFetch = fetch
  const sibling = await run(true)
  const siblingFetch = fetch
  const liability = await costs(sibling.session)
  expect(liability).toMatchObject({ costUSD: null, heldUSD: 0.266 })
  const charge = { input: 12, output: 5, costUSD: 0.01 }
  const interrupted = {
    ...host.storage,
    transaction: <T>(fn: (txn: DurableObjectTransaction) => Promise<T>) => host.storage.transaction(async txn => {
      const value = await fn(txn)
      if ((await txn.get<Session>(brokerState))?.calls.at(-1)?.phase === "settled") throw new Error("Final write failed")
      return value
    }),
  }
  await expect(settleCall({ ...host, storage: interrupted }, actor, hold, charge)).rejects.toThrow("Final write failed")
  await restart(stub)
  const attempt = { id: hold.reservationID, hold, charge }
  expect((await readSession(host)).calls.at(-1)).toMatchObject({ ...attempt, phase: "settling" })
  const committed = await records()
  await expect(costs(session)).rejects.toThrow(unavailable)
  await expect(costs(await readSession(host))).rejects.toThrow(unavailable)
  const today = async () => (await settings().fetch("https://settings/usage/today")).json()
  const billed = { reservedUSD: 0.266, admittedUSD: expect.closeTo(0.27608, 10) }
  expect(await today()).toMatchObject(billed)

  // Let both recoveries read the durable settling phase before either
  // replays Settings. A serialized second read would skip the replay.
  let readers = 0
  let resume!: () => void
  const both = new Promise<void>(resolve => { resume = resolve })
  const storage = {
    ...host.storage,
    async get<T>(key: string) {
      const value = await host.storage.get<T>(key)
      if (key === brokerState && ++readers === 2) resume()
      await both
      return value
    },
  }
  const recover = () => recoverRepositoryCall({ ...host, storage })
  const results = await Promise.allSettled([recover(), recover()])
  expect(results.some(result => result.status === "fulfilled")).toBe(true)
  for (const result of results) {
    if (result.status === "fulfilled") expect(result.value).toMatchObject({ phase: "settled", charge })
    else expect(result.reason).toMatchObject({ message: "Repository broker unavailable" })
  }
  await restart(stub)
  const current = await readSession(host)
  const [first, second, last] = current.calls
  if (!first?.charge || !second || !last?.charge) throw new Error("Missing settlements")
  const before = await records()
  expect(last).toMatchObject({ ...attempt, phase: "settled" })
  compareRecovery(committed, before, hold)
  await restart(sibling.stub)
  expect(await costs(await readSession(sibling.host))).toEqual(liability)
  expect(siblingFetch).toHaveBeenCalledTimes(3)
  const final = await costs(current)
  const original = expect.closeTo(0.01004, 10)
  expect(final).toMatchObject({ settledCalls: 3, heldUSD: 0, knownUSD: original, costUSD: original })
  expect(final.ledgerSHA256).not.toBe(pending.ledgerSHA256)
  const swapped = [{ ...first, charge: last.charge }, second, { ...last, charge: first.charge }]
  await expect(costs({ ...current, calls: swapped })).rejects.toThrow(unavailable)
  expect(await costs(current)).toEqual(final)
  expect(await records()).toEqual(before)
  expect(await today()).toMatchObject(billed)
  expect(originalFetch).toHaveBeenCalledTimes(3)
})
