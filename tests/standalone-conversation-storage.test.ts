import { expect, test } from "bun:test"
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  settingsInventoryPages, SettingsInventoryUnavailable, type SettingsInventoryPage, type SettingsInventoryReader,
} from "../src/settings-inventory-pages"
import { openStandaloneWorkspaceLedger } from "../scripts/standalone-workspace-ledger"
import {
  conversationStorageOwner,
  openStandaloneConversationStorage,
  provisionStandaloneConversationStorage,
  type StandaloneConversationTransaction,
} from "../scripts/standalone-conversation-storage"

async function privateDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "standalone-conversation-storage-"))
}

test("conversation state and wake marker commit or roll back together and survive reopen", async () => {
  const directory = await privateDirectory()
  try {
    await provisionStandaloneConversationStorage(directory)
    const opened = await openStandaloneConversationStorage(directory, "conversation-one")
    await expect(opened.transaction(async tx => {
      await tx.put("state", { turnID: "turn-1" })
      await tx.put("wake", { turnID: "turn-1", at: 123 })
      throw new Error("injected transaction failure")
    })).rejects.toThrow("injected transaction failure")
    expect(await opened.storage.get("state")).toBeUndefined()
    expect(await opened.storage.get("wake")).toBeUndefined()

    await opened.transaction(async tx => {
      await tx.put("state", { turnID: "turn-2" })
      await tx.put("wake", { turnID: "turn-2", at: 456 })
    })
    await opened.close()

    const reopened = await openStandaloneConversationStorage(directory, "conversation-one")
    expect(await reopened.storage.get("state")).toEqual({ turnID: "turn-2" })
    expect(await reopened.storage.get("wake")).toEqual({ turnID: "turn-2", at: 456 })
    await reopened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("scopes isolate keys and concurrent independent transactions both commit", async () => {
  const directory = await privateDirectory()
  try {
    await provisionStandaloneConversationStorage(directory)
    const first = await openStandaloneConversationStorage(directory, "conversation-a")
    const second = await openStandaloneConversationStorage(directory, "conversation-b")
    await Promise.all([
      first.transaction(async tx => {
        await tx.put("shared-key", "first")
        await tx.put("row:a", { owner: "first" })
      }),
      second.transaction(async tx => {
        await tx.put("shared-key", "second")
        await tx.put("row:a", { owner: "second" })
      }),
    ])
    expect(await first.storage.get("shared-key")).toBe("first")
    expect(await second.storage.get("shared-key")).toBe("second")
    expect(await first.transaction(tx => tx.list({ prefix: "row:" }))).toEqual(new Map([["row:a", { owner: "first" }]]))
    expect(await second.transaction(tx => tx.list({ prefix: "row:" }))).toEqual(new Map([["row:a", { owner: "second" }]]))
    await first.close()
    await second.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("literal prefix listing is bounded and fails closed when capped", async () => {
  const directory = await privateDirectory()
  try {
    await provisionStandaloneConversationStorage(directory)
    const opened = await openStandaloneConversationStorage(directory, "conversation-list")
    await opened.transaction(async tx => {
      await tx.put("usage:a", 1)
      await tx.put("usage:b", 2)
      await tx.put("usageX:c", 3)
    })
    await expect(opened.transaction(tx => tx.list({ prefix: "usage:", limit: 1 })))
      .rejects.toThrow("Standalone conversation list cap exceeded (1)")
    expect(await opened.transaction(tx => tx.list({ prefix: "usage:", limit: 2 })))
      .toEqual(new Map([["usage:a", 1], ["usage:b", 2]]))
    await expect(opened.transaction(tx => tx.list({ prefix: "usage:", limit: 1001 })))
      .rejects.toThrow("limit must be between 1 and 1000")
    await opened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("scoped transaction handles expire after callback completion", async () => {
  const directory = await privateDirectory()
  try {
    await provisionStandaloneConversationStorage(directory)
    const opened = await openStandaloneConversationStorage(directory, "conversation-expiry")
    let leaked: StandaloneConversationTransaction | undefined
    await opened.transaction(async tx => { leaked = tx })
    await expect(leaked?.get("late")).rejects.toThrow("transaction has ended")
    await expect(leaked?.put("late", true)).rejects.toThrow("transaction has ended")
    await expect(leaked?.delete("late")).rejects.toThrow("transaction has ended")
    await expect(leaked?.list({ prefix: "late" })).rejects.toThrow("transaction has ended")
    await expect(leaked?.listPage?.({ prefix: "late", limit: 1 })).rejects.toThrow("transaction has ended")
    expect(await opened.storage.get("late")).toBeUndefined()
    await opened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("SQLite pages use scoped exclusive cursors in binary order without changing strict lists", async () => {
  const directory = await privateDirectory()
  try {
    await provisionStandaloneConversationStorage(directory)
    const ledger = await openStandaloneWorkspaceLedger(directory)
    const owner = conversationStorageOwner(ledger)
    try {
      const prefix = "usage:%_"
      // UTF-8 sorts the private-use character before the supplementary character. JS sorts them in reverse.
      const keys = [prefix, prefix + "\uE000", prefix + "\u{10000}"] as const
      await owner.scope("other").storage.put(keys[0], "sibling")
      await owner.scope("settings").transaction(async tx => {
        const { listPage } = { ...tx }
        if (!listPage) throw new Error("Expected SQLite paging")
        for (const [index, key] of keys.entries()) await tx.put(key, index)
        await tx.put("usage:outside", 4)
        const first = await listPage<number>({ prefix, limit: 2 })
        expect([...first]).toEqual([[keys[0], 0], [keys[1], 1]])
        expect([...(await listPage({ prefix, limit: 2, startAfter: keys[1] }))]).toEqual([[keys[2], 2]])
        expect((await listPage({ prefix, limit: 2, startAfter: keys[2] })).size).toBe(0)
        await expect(listPage({ prefix, limit: 2, startAfter: "usage:other" })).rejects.toThrow("prefix")
        await expect(listPage({ prefix, limit: 1001 })).rejects.toThrow("limit")
        await expect(tx.list({ prefix, limit: 2 })).rejects.toThrow("list cap exceeded")
      })
      await ledger.transaction(async tx => {
        if (!tx.listPage) throw new Error("Expected ledger paging")
        const visible = await tx.listPage({ prefix: "", limit: 1000 })
        expect(visible.size).toBe(5)
        expect(visible).toEqual(await tx.list())
      })
    } finally { await owner.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

async function inventoryKeys(reader: SettingsInventoryReader) {
  const keys: string[] = []
  for await (const rows of settingsInventoryPages(reader, "usage:")) keys.push(...rows.keys())
  return keys
}

function scriptedPages(...pages: string[][]): SettingsInventoryReader {
  let expectedCursor: string | undefined
  return {
    list: async () => { throw new Error("Unexpected strict list") },
    async listPage<T>({ startAfter }: SettingsInventoryPage) {
      if (startAfter !== expectedCursor) throw new Error("Wrong continuation key")
      const keys = pages.shift()
      if (!keys) throw new Error("Page read failed")
      expectedCursor = keys.at(-1)
      return new Map(keys.map(key => [key, {} as T] as const))
    },
  }
}

test("short pages require an empty terminal page and must advance in UTF-8 order", async () => {
  const a = "usage:\uE000"
  const b = "usage:\u{10000}"
  expect(await inventoryKeys(scriptedPages([a], [b], []))).toEqual([a, b])
  for (const source of [
    scriptedPages([a]), scriptedPages([a], [a], []), scriptedPages([b], [a], []),
    scriptedPages([b, a], []), scriptedPages(["other:key"], []),
    scriptedPages(Array.from({ length: 257 }, (_, i) => "usage:" + String(i).padStart(3, "0")), []),
  ]) {
    await expect(inventoryKeys(source)).rejects.toBeInstanceOf(SettingsInventoryUnavailable)
  }
})

test("list-only readers accept unsorted inventories but refuse saturation and unrelated keys", async () => {
  const listOnly = (count: number, prefix = "usage:"): SettingsInventoryReader => ({
    async list<T>() {
      return new Map(Array.from({ length: count }, (_, i) => [prefix + (count - i), {} as T] as const))
    },
  })
  expect(await inventoryKeys(listOnly(999))).toHaveLength(999)
  await expect(inventoryKeys(listOnly(1, "other:"))).rejects.toBeInstanceOf(SettingsInventoryUnavailable)
  await expect(inventoryKeys(listOnly(1000))).rejects.toBeInstanceOf(SettingsInventoryUnavailable)
})

test("conversation opener refuses absent ledger and preserves orphan sidecar", async () => {
  const directory = await privateDirectory()
  try {
    await provisionStandaloneConversationStorage(directory)
    const opened = await openStandaloneConversationStorage(directory, "conversation-lost")
    await opened.storage.put("state", { retained: false })
    await opened.close()
    const database = join(directory, "workspace-tools.sqlite")
    await rm(database)
    const sidecar = database + "-journal"
    await writeFile(sidecar, "preserve", { mode: 0o600 })
    await expect(openStandaloneConversationStorage(directory, "conversation-lost")).rejects.toThrow()
    expect(await Bun.file(database).exists()).toBe(false)
    expect(await readFile(sidecar, "utf8")).toBe("preserve")
    expect((await lstat(sidecar)).mode & 0o777).toBe(0o600)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
