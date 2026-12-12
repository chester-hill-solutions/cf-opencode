import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { objective, slots } from "../integrations/harness/objective-spec"
import { prepareObjective } from "../src/objective-plan"
import { ConversationStore } from "../src/state"
import { runObjectiveLifecycle } from "./helpers/objective-execution-lifecycle"

async function queues() {
  const { tasks } = await prepareObjective(objective)
  return Promise.all(slots.map(slot => runInDurableObject(env.CONVERSATION.getByName(tasks[slot].target.key), async (_, state) => {
    const snapshot = await new ConversationStore(state.storage).get()
    return { count: snapshot.queue?.length, turnID: snapshot.branchTask?.turnID }
  })))
}

it("retains both original turns until the scoped driver returns, even on failure", async () => {
  let stale: (() => Promise<unknown>) | undefined
  await expect(runObjectiveLifecycle(async ({ witness, delivery, markIncorporated }) => {
    expect(await queues()).toEqual(witness.receipts.map(row => ({ count: 1, turnID: row.turnID })))
    expect(delivery.receipt.incorporation).toBe("unknown")
    expect(delivery.receipt.turnID).toBe(witness.receipts[1].turnID)
    expect(delivery.text).toBe("Recheck the consumer after changing the contract.")
    const receipt = await markIncorporated()
    expect(receipt.incorporation).toBe("confirmed")
    expect(receipt.modelConsumption).toBe("unknown")
    expect(await markIncorporated()).toEqual(receipt)
    stale = markIncorporated
    throw new Error("driver stopped")
  })).rejects.toThrow("driver stopped")
  expect((await queues()).map(row => row.count)).toEqual([0, 0])
  if (!stale) throw new Error("No handoff")
  await expect(stale()).rejects.toThrow("handoff has ended")
}, 30_000)
