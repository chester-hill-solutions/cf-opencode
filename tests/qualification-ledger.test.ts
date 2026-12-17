import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { exerciseAccounting, qualificationLedger } from "../test/helpers/qualification-ledger"

test("qualifies shared Settings transitions over scoped SQLite through close/reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "accounting-"))
  const stores = new Set<StandaloneConversationStorage>()
  try {
    await provisionStandaloneConversationStorage(directory)
    const receipt = await exerciseAccounting(async (name, conversationID) => {
      const open = () => openStandaloneConversationStorage(directory, name)
      let store = await open()
      stores.add(store)
      await store.storage.put("settings", { dailyBudgetUSD: 1 })
      return {
        conversationID,
        settings: {
          async fetch(input, init) {
            const response = await handleSettingsAccountingRequest(new Request(String(input), init), {
              transaction: run => store.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
            }, {})
            if (!response) throw new Error("Missing Settings handler")
            return response
          },
        },
        async withStorage(run) {
          const conversation = await openStandaloneConversationStorage(directory, conversationID)
          try { await run(conversation.storage) } finally { await conversation.close() }
        },
        rows: () => store.transaction(tx => tx.list({ limit: 1000 })),
        async restart() {
          await store.close()
          stores.delete(store)
          store = await open()
          stores.add(store)
        },
      }
    })
    expect(receipt).toMatchObject([
      { phase: "settled", costUSD: 0.01, heldUSD: 0 },
      { phase: "held", costUSD: null, heldUSD: 0.1 },
    ])
  } finally {
    for (const store of stores) await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("blocks missing authority, a success-only Settings substitute and unexpected sources", () => {
  const owner = { conversationID: "private", reservationID: "operation", date: "2026-12-17" }
  expect(() => qualificationLedger(undefined, owner, "held")).toThrow("Missing or incomplete Settings inventory")
  expect(() => qualificationLedger(new Map(), owner, "held")).toThrow("Missing Settings evidence")
  const rows = new Map<string, unknown>([
    ["reservation:private", { ...owner, costUSD: 0.1 }],
    ["usage-source:unexpected", { costUSD: 0 }],
  ])
  expect(() => qualificationLedger(rows, owner, "held")).toThrow("Extra Settings evidence")
})
