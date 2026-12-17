import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { exerciseAccounting } from "./helpers/qualification-ledger"

it("qualifies scoped Settings DO rows through lost acknowledgement and replay", async () => {
  await exerciseAccounting(async (name, key) => {
    const stub = () => env.SETTINGS.getByName(name)
    await runInDurableObject(stub(), (_, state) => state.storage.put("settings", { dailyBudgetUSD: 1 }))
    return {
      conversationID: env.CONVERSATION.getByName(key).id.toString(),
      settings: { fetch: (input, init) => stub().fetch(input, init) },
      withStorage: run => runInDurableObject(env.CONVERSATION.getByName(key), (_, state) => run(state.storage)),
      rows: () => runInDurableObject(stub(), (_, state) => state.storage.list({ limit: 1000 })),
      async restart() {
        await expect(runInDurableObject(stub(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
      },
    }
  })
})
