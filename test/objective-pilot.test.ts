import { env } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { pilot, slots } from "../integrations/harness/objective-spec"
import { admit, client, grant, recover } from "./helpers/objective-branches"
import type { TenancyTestDatabase } from "./helpers/tenancy-schema"

it("recovers both pinned receipts with split grants after eviction and one dropped acknowledgement", async ({ task }) => {
  const db = env.TENANCY as unknown as TenancyTestDatabase
  await db.prepare("INSERT INTO tenants VALUES ('pilot', 'pilot', 'Fixture', 1)").run()
  await db.prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('builder', 'pilot', 'Builder', 1)").run()
  const external = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External traffic blocked"))
  try {
    const [contract, consumer] = await Promise.all([grant("contract"), grant("consumer")])
    const first = await admit("contract", contract, consumer)
    const other = await admit("consumer", consumer, contract)
    const [a, b] = await Promise.all([grant("contract"), grant("consumer")])
    const revoked = await client(contract.token, [a, b]).invoke("branch_status", { slot: "contract" })
    expect(revoked.status).toBe(401)
    const receipts = [await recover(first, a, b), await recover(other, b, a)]
    expect(receipts.map(receipt => receipt.slot)).toEqual([...slots])
    expect(external).not.toHaveBeenCalled()
    const recovered = { slot: "contract", turnID: first.original.turnID, originalAdmissionCount: first.original.count, oldGrantRejected: revoked.status === 401 }
    Object.assign(task.meta, { pilotEvidence: { ...pilot, receipts, recovered, providerCalls: external.mock.calls.length } })
  } finally { external.mockRestore() }
}, 30_000)
