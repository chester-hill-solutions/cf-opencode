import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { isDeepStrictEqual } from "node:util"
import { expect, it, vi } from "vitest"
import { canonicalJson } from "../src/accountability/canonical"
import { AccountabilityExportError } from "../src/accountability/errors"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readSettingsAccountabilitySource, type SettingsReadStorage } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { operatorReceiptKey } from "../src/operator-reconciliation"
import { Settings } from "../src/settings-do"
import { reservationRetirementKey, reserveUsageHold, settingsReservationTransaction } from "../src/settings-reservations"
import { accountabilityFixture, ACCOUNTABILITY_ID as conversationID, ACCOUNTABILITY_T0 } from "../tests/accountability-fixture"
import { settingsParityRows, settingsParityScope, verifySettingsParity } from "../tests/accountability-settings-parity"

const prefixes = ["usage:", "usage-source:", "reservation-retired:", "operator-reconciliation:receipt:"] as const
type Prefix = typeof prefixes[number]
const now = ACCOUNTABILITY_T0 + 300_000
const date = new Date(now).toISOString().slice(0, 10)
const hold = { conversationID, reservationID: "active-hold", date, costUSD: 0.5 }
const holdKey = "reservation:" + conversationID
const canary = "CANARY_INVENTORY"

// Other conversations sort before the scoped row. Only their ownership matters to this scan.
function filler(prefix: Prefix, index: number): [string, unknown] {
  const owner = "0-" + canary + "-" + index
  const amounts = { costUSD: 0, input: 0, output: 0 }
  switch (prefix) {
    case "usage:": return [prefix + date + ":" + owner, amounts]
    case "usage-source:": return [prefix + JSON.stringify([owner, "ses", "call"]), { date, ...amounts }]
    case "reservation-retired:": return [reservationRetirementKey(owner, "old"), {
      conversationID: owner, reservationID: "old", retiredAt: now, reason: "released", released: true,
    }]
    case "operator-reconciliation:receipt:": return [operatorReceiptKey(owner), { conversationID: owner, receiptID: owner }]
  }
}

function matchingFixture() {
  const { policy, usageRows, usageSources, retirements, reconciliations } = accountabilityFixture().settings
  const aggregate = usageRows?.[0], source = usageSources?.[0], retirement = retirements?.[0], receipt = reconciliations?.[0]
  if (!policy || !aggregate || !source || !retirement || !receipt) throw new Error("Missing Settings fixture")
  return { policy, aggregate, source, retirement, receipt }
}

async function seed(storage: DurableObjectStorage, prefix: Prefix, alarm: number) {
  const { policy, aggregate, source, retirement, receipt } = matchingFixture()
  const grant = await storage.transaction(tx => reserveUsageHold(settingsReservationTransaction(tx), {
    ...hold, now, budgetUSD: policy.dailyBudgetUSD,
  }))
  expect(grant).toEqual({ kind: "granted", reservationID: hold.reservationID, date })
  const matching = {
    "usage:": "usage:" + date + ":" + conversationID,
    "usage-source:": "usage-source:" + JSON.stringify([conversationID, source.sessionID, source.sourceID]),
    "reservation-retired:": reservationRetirementKey(conversationID, retirement.reservationID),
    "operator-reconciliation:receipt:": operatorReceiptKey(receipt.receiptID),
  }
  await storage.put({
    settings: policy, [matching["usage:"]]: aggregate.row, [matching["usage-source:"]]: source.row,
    [matching["reservation-retired:"]]: retirement, [matching["operator-reconciliation:receipt:"]]: receipt,
  })
  const fillers = Array.from({ length: 998 }, (_, index) => filler(prefix, index))
  for (let offset = 0; offset < fillers.length; offset += 100) {
    await storage.put(Object.fromEntries(fillers.slice(offset, offset + 100)))
  }
  await storage.setAlarm(alarm)
  const keys = await storage.list({ prefix, limit: 1000 })
  expect(keys.size).toBe(999)
  expect([...keys.keys()].at(-1)).toBe(matching[prefix])
}

// The whole DO exceeds a single inventory page even before adding the thousandth row.
async function allRows(storage: DurableObjectStorage) {
  const rows = new Map<string, unknown>()
  let startAfter: string | undefined
  for (;;) {
    const page: Map<string, unknown> = await storage.list({ limit: 500, ...(startAfter ? { startAfter } : {}) })
    for (const [key, value] of page) rows.set(key, value)
    if (page.size < 500) return rows
    startAfter = [...page.keys()].at(-1)
  }
}

async function unchanged(storage: DurableObjectStorage, rows: Map<string, unknown>, alarm: number) {
  expect(isDeepStrictEqual(await allRows(storage), rows)).toBe(true)
  expect(await storage.get(holdKey)).toEqual(hold)
  expect(await storage.getAlarm()).toBe(alarm)
}

async function readBundle(storage: DurableObjectStorage, fail?: Prefix) {
  const attempts: string[] = []
  let failures = 0
  function reject(effect: string): never {
    attempts.push(effect)
    throw new Error("Unexpected read effect")
  }
  function guard(tx: SettingsReadStorage) {
    return new Proxy(tx, {
      get(target, key) {
        if (key === "get") return target.get.bind(target)
        if (key !== "list") return reject(String(key))
        return async (options?: { prefix?: string; limit?: number }) => {
          if (fail && options?.prefix === fail) {
            failures++
            throw new Error(canary + " list failure")
          }
          return target.list(options)
        }
      },
    })
  }
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() => reject("outbound"))
  const accounting = vi.spyOn(Settings.prototype, "fetch").mockImplementation(() => reject("Settings request"))
  try {
    const settings = await storage.transaction(tx => readSettingsAccountabilitySource(guard(tx), { conversationID, now }))
    const { scope, exportID } = accountabilityFixture()
    return await exportAccountabilityBundle({
      scope: { ...scope, contentMode: "metadata" }, exportID, now, settings,
      conversation: {
        state: { phase: "running", seen: [], pending: {}, budgetReservation: { date, reservationID: hold.reservationID, dispatched: true } },
        decisionReceipts: [], checks: [], publications: [], reviewEvidence: [],
      },
    })
  } finally {
    outbound.mockRestore()
    accounting.mockRestore()
    expect(attempts).toEqual([])
    expect(failures).toBe(fail ? 1 : 0)
  }
}

async function verified(storage: DurableObjectStorage) {
  const envelope = await readBundle(storage)
  const result = await verifyAccountabilityBundle(envelope, { expected: { accountingConversationID: conversationID }, canaries: ["CANARY_"] })
  expect(result.ok).toBe(true)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.bundle.unknowns.unresolvedHoldCount).toBe(1)
  const records = envelope.records.filter(record => record.source.store === "settings")
  expect(records.map(record => record.kind).sort()).toEqual([
    "policy.snapshot", "usage.aggregate", "usage.hold", "usage.model_call", "usage.reconciliation", "usage.retirement",
  ])
  expect(records.find(record => record.kind === "usage.hold")?.payload).toEqual({ ...hold, state: "held" })
  expect(records.find(record => record.kind === "usage.aggregate")?.payload).toMatchObject({ date, costUSD: 1.25 })
  expect(records.find(record => record.kind === "usage.model_call")?.payload).toMatchObject({ sourceID: "source-1" })
  expect(records.find(record => record.kind === "usage.retirement")?.payload).toMatchObject({ reservationID: "res-old" })
  expect(records.find(record => record.kind === "usage.reconciliation")?.payload).toMatchObject({ reservationID: "res-1" })
  return canonicalJson(envelope)
}

async function refused(storage: DurableObjectStorage, fail?: Prefix) {
  try {
    await readBundle(storage, fail)
  } catch (error) {
    if (!(error instanceof AccountabilityExportError)) throw error
    expect(error.name).toBe("AccountabilityExportError")
    expect(error.code).toBe("inventory_unavailable")
    expect(error.message).toBe("Accountability export refused")
    expect(Object.keys(error).sort()).toEqual(["code", "name"])
    expect(error.cause).toBeUndefined()
    expect(JSON.stringify(error).includes("CANARY_")).toBe(false)
    return
  }
  throw new Error("Expected inventory refusal instead of a bundle")
}

it("preserves the Settings parity export, peer rows and alarm across Worker eviction", async () => {
  const stub = env.SETTINGS.getByName(settingsParityScope)
  const rows = settingsParityRows()
  const alarm = Date.now() + 3_600_000
  async function checkSnapshot(storage: DurableObjectStorage) {
    expect(isDeepStrictEqual(await allRows(storage), rows)).toBe(true)
    expect(await storage.getAlarm()).toBe(alarm)
  }
  async function read(storage: DurableObjectStorage) {
    await checkSnapshot(storage)
    const envelope = await storage.transaction(verifySettingsParity)
    await checkSnapshot(storage)
    return envelope
  }
  const original = await runInDurableObject(stub, async (_, { storage }) => {
    expect((await allRows(storage)).size).toBe(0)
    expect(await storage.getAlarm()).toBeNull()
    await storage.transaction(async tx => {
      for (const [key, value] of rows) await tx.put(key, value)
    })
    await storage.setAlarm(alarm)
    return read(storage)
  })
  await evictDurableObject(stub)
  const reopened = env.SETTINGS.getByName(settingsParityScope)
  const repeated = await runInDurableObject(reopened, (_, { storage }) => read(storage))
  expect(repeated === original).toBe(true)
})

it.each(prefixes)("refuses saturated or failed %s inventory reads and recovers without effects", async prefix => {
  const stub = env.SETTINGS.getByName("accountability-inventory-" + prefix)
  const alarm = Date.now() + 3_600_000
  const { rows, original } = await runInDurableObject(stub, async (_, { storage }) => {
    await seed(storage, prefix, alarm)
    const rows = await allRows(storage)
    expect(rows.size).toBe(1004)
    const original = await verified(storage)
    await unchanged(storage, rows, alarm)

    const [key, value] = filler(prefix, 998)
    await storage.put(key, value)
    expect((await storage.list({ prefix, limit: 1000 })).size).toBe(1000)
    await refused(storage)
    await unchanged(storage, new Map(rows).set(key, value), alarm)
    await storage.delete(key)
    expect(await verified(storage) === original).toBe(true)
    await refused(storage, prefix)
    await unchanged(storage, rows, alarm)
    return { rows, original }
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, { storage }) => {
    await unchanged(storage, rows, alarm)
    expect(await verified(storage) === original).toBe(true)
    await unchanged(storage, rows, alarm)
  })
})
