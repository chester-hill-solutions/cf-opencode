import { expect, test } from "bun:test"
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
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
    expect(await opened.storage.get("late")).toBeUndefined()
    await opened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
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
