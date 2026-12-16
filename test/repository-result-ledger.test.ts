import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error SQL text fixture loaded by Vite
import migration from "../migrations/0002_auth_identity.sql?raw"
import { confirmedRepositoryCosts } from "../src/provider-channel/repository-result-ledger"
import { hashOperatorQuiescence, operatorOwnerKey, operatorReceiptKey } from "../src/operator-reconciliation"
import { readSession, recoverRepositoryCall, type Session } from "../src/provider-channel/repository-broker-calls"
import { reservationRetirementKey } from "../src/settings-reservations"
import { agentSettingsName } from "../src/vault"
import { repositoryFixture } from "./helpers/repository-fixture"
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

it("verifies three scoped settlements after both stores restart without writes, sends or caller data", async () => {
  const { host, stub, session } = await run()
  const expected = await costs(session)
  expect(expected).toEqual({
    settledCalls: 3, knownUSD: expect.closeTo(0.00006, 10), costUSD: expect.closeTo(0.00006, 10),
    heldUSD: 0, ledgerSHA256: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  await expect(runInDurableObject(stub(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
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
  const res = await settings().fetch("https://settings/usage/release", { method: "POST", body: JSON.stringify(hold) })
  expect(res.ok).toBe(true)
  const before = await records()
  expect(await costs(session)).toEqual({ ...expected, heldUSD: 0 })
  expect(await records()).toEqual(before)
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
