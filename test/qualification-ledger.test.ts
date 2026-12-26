import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { allocationReceipt, capacityCases, exerciseAccounting, exerciseCapacityScan } from "./helpers/qualification-ledger"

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

it.each(capacityCases)("enforces the remaining Settings DO budget across %s rows (count %i)", async (kind, count) => {
  vi.setSystemTime(new Date("2026-12-16T23:59:00Z"))
  const stub = env.SETTINGS.getByName(`qualification-capacity-${kind}-${count}`)
  try {
    await runInDurableObject(stub, (_, state) => state.storage.put("settings", { dailyBudgetUSD: 0.1 }))
    await exerciseCapacityScan(kind, count, {
      settings: { fetch: (input, init) => stub.fetch(input, init) },
      seed: rows => runInDurableObject(stub, async (_, { storage }) => {
        const entries = [...rows]
        for (let offset = 0; offset < entries.length; offset += 100) {
          await storage.put(Object.fromEntries(entries.slice(offset, offset + 100)))
        }
      }),
      scan: prefix => runInDurableObject(stub, (_, state) => state.storage.list({ prefix, limit: 1000 })),
    })
  } finally { vi.useRealTimers() }
})
