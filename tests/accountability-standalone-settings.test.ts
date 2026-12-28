import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { settingsInventoryPages } from "../src/settings-inventory-pages"
import { settingsReservationTransaction } from "../src/settings-reservations"
import {
  expectInventoryRefusal, filler, grantInventoryHold, inventoryHold, inventoryPrefixes, inventorySeed,
  readInventory, settingsParityRows, settingsParityScope, verifyInventory, verifySettingsParity, type InventoryPrefix,
} from "./accountability-settings-parity"

async function withSettings<T>(directory: string, run: (store: StandaloneConversationStorage) => Promise<T>) {
  const store = await openStandaloneConversationStorage(directory, settingsParityScope)
  try { return await run(store) } finally { await store.close() }
}

async function withDirectory(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "accountability-settings-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("reopened SQLite Settings exports the same accountability bundle twice without changing any scoped rows", async () => {
  const seed = settingsParityRows()
  async function expectUnchanged(store: StandaloneConversationStorage) {
    const rows = await store.transaction(tx => tx.list({ prefix: "", limit: 1000 }))
    expect(isDeepStrictEqual(rows, seed)).toBe(true)
  }

  await withDirectory(async directory => {
    await withSettings(directory, async store => {
      await store.transaction(async tx => {
        for (const [key, value] of seed) await tx.put(key, value)
      })
      await expectUnchanged(store)
    })
    await withSettings(directory, async store => {
      await expectUnchanged(store)
      const first = await store.transaction(verifySettingsParity)
      await expectUnchanged(store)
      const second = await store.transaction(verifySettingsParity)
      await expectUnchanged(store)
      expect(second).toBe(first)
    })
  })
})

// The full ledger exceeds the strict list cap. Page only the independent passivity check.
async function checkRows(store: StandaloneConversationStorage, expected: Map<string, unknown>) {
  const actual = await store.transaction(async tx => {
    const rows = new Map<string, unknown>()
    for await (const page of settingsInventoryPages(tx, "")) {
      for (const [key, value] of page) rows.set(key, value)
    }
    return rows
  })
  expect(isDeepStrictEqual(actual, expected)).toBe(true)
}

async function readBundle(
  store: StandaloneConversationStorage,
  expected: Map<string, unknown>,
  options: { fail?: InventoryPrefix; missing?: InventoryPrefix } = {},
) {
  await checkRows(store, expected)
  try {
    const settings = await store.transaction(tx => readInventory(tx, options.fail))
    return await verifyInventory(settings, options.missing)
  } finally {
    await checkRows(store, expected)
  }
}

async function inventoryBoundary(directory: string, prefix: InventoryPrefix) {
  const { rows, fillers, matchingKey } = inventorySeed(prefix)
  const expected = new Map<string, unknown>([...Object.entries(rows), ...fillers])
  expected.set("reservation:" + inventoryHold.conversationID, inventoryHold)
  const [extraKey, extra] = filler(prefix, 998)
  const [overflowKey, overflow] = filler(prefix, 999)
  const original = await withSettings(directory, async store => {
    const list = () => store.transaction(tx => tx.list({ prefix, limit: 1000 }))
    await store.transaction(async tx => {
      await grantInventoryHold(settingsReservationTransaction(tx))
      for (const [key, value] of Object.entries(rows)) await tx.put(key, value)
      for (const [key, value] of fillers) await tx.put(key, value)
    })
    const scoped = await list()
    expect(scoped.size).toBe(999)
    expect([...scoped.keys()].at(-1)).toBe(matchingKey)
    const first = await readBundle(store, expected)

    // An exact page is returned, but cannot establish a complete inventory.
    await store.storage.put(extraKey, extra)
    const saturated = new Map(expected).set(extraKey, extra)
    expect((await list()).size).toBe(1000)
    await expectInventoryRefusal(readBundle(store, saturated))

    // At 1001 SQLite itself refuses the list. Neither route may expose a partial export.
    await store.storage.put(overflowKey, overflow)
    await expect(list()).rejects.toThrow("list cap exceeded")
    await expectInventoryRefusal(readBundle(store, new Map(saturated).set(overflowKey, overflow)))

    await store.transaction(async tx => {
      await tx.delete(overflowKey)
      await tx.delete(matchingKey)
    })
    // The same 999-row scan with peers only is complete, unlike a failed list.
    const peers = new Map(saturated)
    peers.delete(matchingKey)
    expect((await list()).size).toBe(999)
    await readBundle(store, peers, { missing: prefix })
    await store.transaction(async tx => {
      await tx.delete(extraKey)
      await tx.put(matchingKey, expected.get(matchingKey))
    })
    await expectInventoryRefusal(readBundle(store, expected, { fail: prefix }))
    return first
  })
  const recovered = await withSettings(directory, store => readBundle(store, expected))
  expect(recovered).toBe(original)
}

for (const prefix of inventoryPrefixes) {
  test(`SQLite Settings distinguishes complete, saturated, overflowing and failed ${prefix} scans across reopen`, () =>
    withDirectory(directory => inventoryBoundary(directory, prefix)))
}
