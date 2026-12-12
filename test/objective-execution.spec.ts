import { expect, it } from "vitest"
import { runObjectiveLifecycle } from "./helpers/objective-execution-lifecycle"

declare const __OBJECTIVE_LOOPBACK__: string

it("holds both queued turns until the isolated harness observes the consumer handoff", async ({ task }) => {
  const bridge = globalThis.fetch.bind(globalThis)
  const { witness } = await runObjectiveLifecycle(async ({ witness, delivery, markIncorporated }) => {
    const response = await bridge(__OBJECTIVE_LOOPBACK__, {
      method: "POST", redirect: "manual", body: JSON.stringify({ witness, delivery }),
      headers: { "content-type": "application/json" },
    })
    expect(response.ok).toBe(true)
    expect(await response.text()).toBe(delivery.receipt.digest)
    expect(await markIncorporated()).toMatchObject({
      turnID: delivery.receipt.turnID, digest: delivery.receipt.digest, incorporation: "confirmed", modelConsumption: "unknown",
    })
  })
  Object.assign(task.meta, { pilotEvidence: witness })
}, 160_000)
