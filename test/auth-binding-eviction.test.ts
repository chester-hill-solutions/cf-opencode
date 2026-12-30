import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { readAuthBinding } from "../src/auth-session"
import type { Env } from "../src/env"
import { agentSettingsName } from "../src/vault"

const agent = { tenantID: "binding-tests", agentID: crypto.randomUUID() }
const missing = "missing-session"

it("allows graceful Settings eviction after a missing binding read without changing stored state", async () => {
  const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
  const snapshot = () => runInDurableObject(settings(), async (_, { storage }) => ({
    rows: await storage.list(), alarm: await storage.getAlarm(),
  }))
  const stub = settings()
  await runInDurableObject(stub, (_, { storage }) => storage.put("sentinel", "retained"))
  const before = await snapshot()
  expect(before.rows.get("sentinel")).toBe("retained")
  expect(await readAuthBinding(env, agent, missing)).toBeNull()
  expect(await snapshot()).toEqual(before)

  await evictDurableObject(stub)
  expect(await snapshot()).toEqual(before)
})

async function readMissing(response: Response) {
  const fetch = vi.fn(async () => response)
  const SETTINGS = { getByName: () => ({ fetch }) } as unknown as Env["SETTINGS"]
  expect(await readAuthBinding({ SETTINGS }, agent, missing)).toBeNull()
  expect(fetch).toHaveBeenCalledOnce()
}

it("releases the missing binding response even when stream cancellation rejects", async () => {
  const cancel = vi.fn(async () => { throw new Error("cleanup failed") })
  const response = new Response(new ReadableStream({ cancel }), { status: 404 })
  await readMissing(response)
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
})

it("returns null for a missing binding response without a body", async () => {
  await readMissing(new Response(null, { status: 404 }))
})
