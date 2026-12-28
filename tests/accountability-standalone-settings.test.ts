import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { settingsParityRows, settingsParityScope, verifySettingsParity } from "./accountability-settings-parity"

async function withSettings(directory: string, run: (store: StandaloneConversationStorage) => Promise<void>) {
  const store = await openStandaloneConversationStorage(directory, settingsParityScope)
  try { await run(store) } finally { await store.close() }
}

test("reopened SQLite Settings exports the same accountability bundle twice without changing any scoped rows", async () => {
  const seed = settingsParityRows()
  async function expectUnchanged(store: StandaloneConversationStorage) {
    const rows = await store.transaction(tx => tx.list({ prefix: "", limit: 1000 }))
    expect(isDeepStrictEqual(rows, seed)).toBe(true)
  }

  const directory = await mkdtemp(join(tmpdir(), "accountability-settings-"))
  try {
    await provisionStandaloneConversationStorage(directory)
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
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
