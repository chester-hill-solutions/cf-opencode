import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
const today = () => new Date().toISOString().slice(0, 10)

async function post(path: string, body: unknown): Promise<Response> {
  return settings().fetch(`https://settings${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

async function reset(): Promise<void> {
  await runInDurableObject(settings(), async (_instance, state) => state.storage.deleteAll())
  const configured = await post("/put", { dailyBudgetUSD: 0.1 })
  expect(configured.ok).toBe(true)
}

describe("budget admission and actual usage exposure", () => {
  beforeEach(reset)

  it("records sourced actual usage above a hold and rejects the next reservation", async () => {
    const firstHold = await post("/usage/reserve", {
      conversationID: "conversationA",
      reservationID: "hold-a",
      costUSD: 0.1,
    })
    expect(firstHold.status).toBe(200)

    const report = await post("/usage", {
      conversationID: "conversationA",
      sessionID: "session-a",
      sourceID: "synthetic-assistant-message-a",
      date: today(),
      costUSD: 5,
      input: 12,
      output: 4,
    })
    expect(report.status).toBe(200)
    expect(await report.json()).toMatchObject({ ok: true, costUSD: 5 })

    const actual = await settings().fetch("https://settings/usage/today")
    expect(await actual.json()).toMatchObject({ costUSD: 5 })

    const secondHold = await post("/usage/reserve", {
      conversationID: "conversationB",
      reservationID: "hold-b",
      costUSD: 0.1,
    })
    expect(secondHold.status).toBe(429)
  })

  it("tracks catalog-pinned holds and overshoot on the exposure surface", async () => {
    expect((await post("/put", { dailyBudgetUSD: 1 })).ok).toBe(true)
    const pricing = {
      kind: "broker-call", guarantee: "broker-pre-call", model: "openai/gpt-6-luna",
      priceVersion: "spend-catalog-2026-12-18.1/openai/gpt-6-luna", worstCaseUSD: 0.265572,
      basis: "catalog-worst-case-v1",
    }
    const hold = await post("/usage/reserve", {
      conversationID: "provider-call", reservationID: "call-1", costUSD: 0.266, pricing,
    })
    expect(hold.status).toBe(200)
    expect(await hold.json()).toMatchObject({ ok: true, priceVersion: pricing.priceVersion })
    const report = await post("/usage", {
      conversationID: "provider-call", sessionID: "call-1", sourceID: "call-1", date: today(),
      costUSD: 0.5, input: 100, output: 20,
    })
    expect(report.status).toBe(200)
    const exposure = await (await settings().fetch("https://settings/usage/exposure")).json() as Record<string, unknown>
    expect(exposure).toMatchObject({
      reservedUSD: 0.266, worstCaseReservedUSD: 0.265572, overshootCount: 1,
      holds: { total: 1, priced: 1, legacy: 0 }, priceVersions: [pricing.priceVersion],
    })
    expect(exposure.overshootUSD).toBeCloseTo(0.234, 12)
    await post("/usage/release", { conversationID: "provider-call", reservationID: "call-1", date: today() })
    const denied = await post("/usage/reserve", {
      conversationID: "other", reservationID: "hold-2", costUSD: 0.6,
    })
    expect(denied.status).toBe(429)
    expect(await denied.json()).toMatchObject({ ok: false, code: "budget_exceeded", budgetUSD: 1 })
    const invalid = await post("/usage/reserve", {
      conversationID: "other", reservationID: "hold-3", costUSD: 0.1,
      pricing: { ...pricing, model: "bad" },
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: "invalid_reservation_input" })
  })
})
