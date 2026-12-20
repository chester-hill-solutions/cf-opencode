import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { allocationReceipt, exerciseAccounting } from "./helpers/qualification-ledger"

it("qualifies scoped Settings DO rows through lost acknowledgement and replay", async () => {
  vi.setSystemTime(new Date("2026-12-16T23:59:00Z"))
  try {
    const receipt = await exerciseAccounting(async (name, key) => {
      const stub = () => env.SETTINGS.getByName(name)
      await runInDurableObject(stub(), (_, state) => state.storage.put("settings", { dailyBudgetUSD: 0.1 }))
      return {
        conversationID: env.CONVERSATION.getByName(key).id.toString(),
        settings: { fetch: (input, init) => stub().fetch(input, init) },
        withStorage: run => runInDurableObject(env.CONVERSATION.getByName(key), (_, state) => run(state.storage)),
        rows: () => runInDurableObject(stub(), (_, state) => state.storage.list({ limit: 1000 })),
        async restart() {
          await expect(runInDurableObject(stub(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
        },
      }
    }, at => vi.setSystemTime(at))
    expect(receipt).toEqual(allocationReceipt)
  } finally { vi.useRealTimers() }
})
