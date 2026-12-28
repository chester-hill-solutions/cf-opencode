import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { isDeepStrictEqual } from "node:util"
import { expect, it, vi } from "vitest"
import { Settings } from "../src/settings-do"
import { settingsReservationTransaction } from "../src/settings-reservations"
import {
  expectInventoryRefusal, filler, grantInventoryHold, inventoryHold as hold, inventoryPrefixes as prefixes,
  inventorySeed, readInventory, settingsParityRows, settingsParityScope, verifyInventory, verifySettingsParity,
  type InventoryPrefix as Prefix,
} from "../tests/accountability-settings-parity"

async function seed(storage: DurableObjectStorage, prefix: Prefix, alarm: number) {
  const { rows, fillers, matchingKey } = inventorySeed(prefix)
  await storage.transaction(tx => grantInventoryHold(settingsReservationTransaction(tx)))
  await storage.put(rows)
  for (let offset = 0; offset < fillers.length; offset += 100) {
    await storage.put(Object.fromEntries(fillers.slice(offset, offset + 100)))
  }
  await storage.setAlarm(alarm)
  const keys = await storage.list({ prefix, limit: 1000 })
  expect(keys.size).toBe(999)
  expect([...keys.keys()].at(-1)).toBe(matchingKey)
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
  expect(await storage.get("reservation:" + hold.conversationID)).toEqual(hold)
  expect(await storage.getAlarm()).toBe(alarm)
}

async function readBundle(storage: DurableObjectStorage, fail?: Prefix) {
  const attempts: string[] = []
  function reject(effect: string): never {
    attempts.push(effect)
    throw new Error("Unexpected read effect")
  }
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() => reject("outbound"))
  const accounting = vi.spyOn(Settings.prototype, "fetch").mockImplementation(() => reject("Settings request"))
  try {
    const settings = await storage.transaction(tx => readInventory(tx, fail))
    return await verifyInventory(settings)
  } finally {
    outbound.mockRestore()
    accounting.mockRestore()
    expect(attempts).toEqual([])
  }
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
    const original = await readBundle(storage)
    await unchanged(storage, rows, alarm)

    const [key, value] = filler(prefix, 998)
    await storage.put(key, value)
    expect((await storage.list({ prefix, limit: 1000 })).size).toBe(1000)
    await expectInventoryRefusal(readBundle(storage))
    await unchanged(storage, new Map(rows).set(key, value), alarm)
    await storage.delete(key)
    expect(await readBundle(storage) === original).toBe(true)
    await expectInventoryRefusal(readBundle(storage, prefix))
    await unchanged(storage, rows, alarm)
    return { rows, original }
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, { storage }) => {
    await unchanged(storage, rows, alarm)
    expect(await readBundle(storage) === original).toBe(true)
    await unchanged(storage, rows, alarm)
  })
})
