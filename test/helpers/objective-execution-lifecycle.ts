import { env } from "cloudflare:test"
import { expect, vi } from "vitest"
import { pilot, slots } from "../../integrations/harness/objective-spec"
import { pilotHost } from "./objective-host"
import { cancelQueued, client, grant, recover } from "./objective-branches"
import type { TenancyTestDatabase } from "./tenancy-schema"
import { verifiedWitness, type Witness } from "../../integrations/harness/objective-proof"
import type { ObjectiveDeliveryReceipt } from "../../src/objective-mailbox"

export type ObjectiveHandoff = { witness: Witness; delivery: { text: string; receipt: ObjectiveDeliveryReceipt } }

/** Explicitly retain the queued turns until the trusted host has finished with their identities. */
export async function runObjectiveLifecycle(beforeCancel?: (handoff: ObjectiveHandoff & { markIncorporated(): Promise<ObjectiveDeliveryReceipt> }) => Promise<void>) {
  const db = env.TENANCY as unknown as TenancyTestDatabase
  await db.prepare("INSERT INTO tenants VALUES ('pilot', 'pilot', 'Fixture', 1)").run()
  await db.prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('builder', 'pilot', 'Builder', 1)").run()
  const external = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External traffic blocked"))
  try {
    const [contract, consumer] = await Promise.all([grant("contract"), grant("consumer")])
    const expiresAt = Date.now() + 180_000
    const host = await pilotHost({ contract, consumer }, expiresAt)
    const accepted = await host.control(c => c.admit())
    const [first, other] = await Promise.all([host.queue("contract"), host.queue("consumer")])
    const original = await host.recover("consumer")
    const mailbox = await host.message(original.turnID)
    const pending = await mailbox.accept()
    await mailbox.abort()
    await host.abort()
    const [a, b] = await Promise.all([grant("contract"), grant("consumer")])
    const revoked = await client(contract.token, [a, b]).invoke("branch_status", { slot: "contract" })
    expect(revoked.status).toBe(401)
    const resumed = await pilotHost({ contract: a, consumer: b }, expiresAt)
    const taskA = await resumed.recover("contract")
    const taskB = await resumed.recover("consumer")
    expect(taskB).toEqual(original)
    await expect(resumed.queue("contract")).rejects.toThrow("Slot already claimed")
    const cold = await resumed.message(taskB.turnID)
    expect(await cold.accept()).toEqual(pending)
    await cold.abort() // Make delivery the first operation on the restored recipient.
    const delivery = await cold.deliver()
    if (!delivery.text) throw new Error("Expected the first cold delivery")
    await cold.abort()
    expect(await cold.deliver()).toEqual({ receipt: delivery.receipt })
    let active = true
    try {
      const receipts = [await recover(first, a, b), await recover(other, b, a)]
      expect(receipts.map(receipt => receipt.slot)).toEqual([...slots])
      expect(receipts.map(receipt => receipt.turnID)).toEqual([taskA.turnID, taskB.turnID])
      const inputs = await resumed.control(c => c.reviewInputs())
      expect(inputs.planSHA256).toBe(accepted.fingerprint)
      const coordination = {
        ...inputs,
        message: { turnID: delivery.receipt.turnID, digest: delivery.receipt.digest, deliveries: 1,
          incorporation: delivery.receipt.incorporation, modelConsumption: delivery.receipt.modelConsumption },
      }
      const recovered = { slot: "contract", turnID: first.original.turnID, originalAdmissionCount: first.original.count, oldGrantRejected: revoked.status === 401 }
      const witness = await verifiedWitness({ ...pilot, receipts, recovered, coordination, providerCalls: external.mock.calls.length })
      const handoff = { witness, delivery: { ...delivery, text: delivery.text } }
      if (beforeCancel) await beforeCancel({
        ...structuredClone(handoff),
        markIncorporated: async () => {
          if (!active) throw new Error("The scoped handoff has ended.")
          return cold.incorporate()
        },
      })
      return handoff
    } finally {
      active = false
      const cancelled = await Promise.allSettled([
        cancelQueued({ slot: "contract", turnID: taskA.turnID }, a, b),
        cancelQueued({ slot: "consumer", turnID: taskB.turnID }, b, a),
      ])
      expect(cancelled.map(result => result.status)).toEqual(["fulfilled", "fulfilled"])
      expect(external).not.toHaveBeenCalled()
    }
  } finally { external.mockRestore() }
}
