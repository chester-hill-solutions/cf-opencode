import { expect, test } from "bun:test"
import { channelChargeBoundUSD, channelCostUSD } from "../src/provider-channel/pricing"
import { requestPricing } from "../src/request-pricing"
import { BUILT_IN_CATALOG_VERSION } from "../src/spend-catalog"
import { workspaceFeatures } from "../src/workspace-features"

test("channel charges preserve cache rates and the exact long-context boundary", () => {
  expect(channelCostUSD(272_000, 20, 100, 10)).toBe((271890 * 0.1 + 100 * 0.01 + 10 * 0.125 + 20 * 0.5) / 1_000_000)
  expect(channelCostUSD(272_001, 20, 100, 10)).toBe(((271891 * 0.1 + 100 * 0.01 + 10 * 0.125) * 2 + 20 * 0.75) / 1_000_000)
})

test("the fixed reservation covers the largest published rate-card combination", () => {
  const bound = channelChargeBoundUSD()
  expect(bound).toBe(0.265572)
  expect(channelCostUSD(1_045_904, 4096, 0, 1_045_904)).toBeLessThanOrEqual(bound)
  expect(bound).toBeLessThanOrEqual(0.266)
})

test("workspace flags narrow deployment defaults and never accept truthy lookalikes", () => {
  const all = { WORKSPACE_PINNED_STARTS: "true" }
  const disabled = { nameSuggestions: false, pinnedStarts: false }
  expect(workspaceFeatures(all, "x")).toEqual({ nameSuggestions: true, pinnedStarts: true })
  for (const raw of ["", "x", "[]", "null", '{"x":{}}', '{"x":{"pinnedStarts":1,"nameSuggestions":"true"}}']) {
    expect(workspaceFeatures({ ...all, WORKSPACE_FEATURE_FLAGS: raw }, "x")).toEqual(disabled)
  }
  const flags = { WORKSPACE_FEATURE_FLAGS: '{"x":{"pinnedStarts":true},"y":{"nameSuggestions":true}}' }
  expect(workspaceFeatures(flags, "x")).toEqual(disabled)
  expect(workspaceFeatures({ ...all, ...flags }, "y")).toEqual({ nameSuggestions: true, pinnedStarts: false })
  expect(workspaceFeatures({ ...all, ...flags }, "x")).toEqual({ nameSuggestions: false, pinnedStarts: true })
  expect(workspaceFeatures({ ...all, ...flags })).toEqual(disabled)
})

type ReadPath = "/usage/today" | "/get" | "/usage/exposure"

function mockRead(handlers: Partial<Record<ReadPath, () => Response>>, calls: string[] = []) {
  return async (path: ReadPath) => {
    calls.push(path)
    return handlers[path]?.() ?? Response.json({}, { status: 404 })
  }
}

const usageEnv = { PROVIDER_CHANNEL_MODES: "model" }
const liveTotals = {
  date: "2026-12-18", costUSD: 1.25, reservedUSD: 0.25, admittedUSD: 1.5, input: 100, output: 20,
  conversations: 1, unknownReconciliationCount: 1, historicalUsageUnreconciled: true,
}
const liveExposure = {
  date: "2026-12-18", reservedUSD: 0.25, worstCaseReservedUSD: 0.24, overshootUSD: 0.5, overshootCount: 1,
  holds: { total: 2, priced: 2, legacy: 0 }, priceVersions: ["catalog-2026-12-18/openai/model-a"],
}

type UsageExposureBody = {
  exposure: {
    exposureStatus: string
    worstCaseReservedUSD: number
    overshootUSD: number | null
    guarantee: { label: string }
    catalogVersion: string
  }
  pricing: { priceCatalog: { version: string; entries: unknown[] } }
}

test("usage exposes live exposure, honest guarantee labels, catalog and optional pricing", async () => {
  const calls: string[] = []
  const client = requestPricing(usageEnv, mockRead({
    "/usage/today": () => Response.json(liveTotals),
    "/get": () => Response.json({ dailyBudgetUSD: 5 }),
    "/usage/exposure": () => Response.json(liveExposure),
  }, calls))
  const response = await client.usage(new URL("https://harness.test/api/usage?include=pricing"))
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("private, no-store")
  const body = await response.json() as UsageExposureBody
  expect(body).toMatchObject({
    ...liveTotals,
    budgetUSD: 5,
    exposure: {
      actualUSD: 1.25, reservedUSD: 0.25, worstCaseReservedUSD: 0.24, admittedUSD: 1.5,
      overshootUSD: 0.5, overshootCount: 1, holds: { total: 2, priced: 2, legacy: 0 },
      priceVersions: ["catalog-2026-12-18/openai/model-a"], exposureStatus: "live",
      unknown: { acknowledgedCount: 1, historicalUsageUnreconciled: true },
      guarantee: { level: "admission-gate", providerSideCap: "not-attested" },
      catalogVersion: BUILT_IN_CATALOG_VERSION,
    },
    pricing: {
      currency: "USD", plan: null,
      providerChannelPerMillionTokens: { model: "gpt-6-luna", input: 0.1, output: 0.5 },
      priceCatalog: { version: BUILT_IN_CATALOG_VERSION },
    },
  })
  expect(body.exposure.guarantee.label).toContain("Daily admission gate")
  expect(body.exposure.guarantee.label).toContain("not a provider spending cap")
  expect(body.pricing.priceCatalog.entries).toEqual([
    expect.objectContaining({
      providerID: "openai", modelID: "gpt-6-luna",
      priceVersion: BUILT_IN_CATALOG_VERSION + "/openai/gpt-6-luna",
      limits: { contextWindow: 1_050_000, maxOutputTokens: 4096 },
    }),
  ])
  expect(calls.sort()).toEqual(["/get", "/usage/exposure", "/usage/today"])
  const bare = await (await client.usage(new URL("https://harness.test/api/usage"))).json() as Record<string, unknown>
  expect(bare).not.toHaveProperty("pricing")
  expect(bare).toHaveProperty("exposure")
})

test("usage falls back to unavailable exposure for 503 or unparseable exposure responses", async () => {
  for (const exposureHandler of [
    () => Response.json({ error: "unavailable" }, { status: 503 }),
    () => new Response("not-json", { status: 200 }),
  ]) {
    const client = requestPricing(usageEnv, mockRead({
      "/usage/today": () => Response.json(liveTotals),
      "/get": () => Response.json({ dailyBudgetUSD: 5 }),
      "/usage/exposure": exposureHandler,
    }))
    const response = await client.usage(new URL("https://harness.test/api/usage"))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      costUSD: 1.25, budgetUSD: 5,
      exposure: {
        actualUSD: 1.25, reservedUSD: 0.25, worstCaseReservedUSD: 0.25, admittedUSD: 1.5,
        overshootUSD: null, overshootCount: null, holds: null, priceVersions: [],
        exposureStatus: "unavailable",
        guarantee: { level: "admission-gate", providerSideCap: "not-attested" },
        catalogVersion: BUILT_IN_CATALOG_VERSION,
      },
    })
  }
})

test("usage rejects invalid exposure payloads without trusting partial fields", async () => {
  for (const invalid of [
    {},
    { worstCaseReservedUSD: "0.24" },
    { worstCaseReservedUSD: -1 },
    { worstCaseReservedUSD: 0.24, overshootUSD: "bad" },
    { worstCaseReservedUSD: 0.24, overshootUSD: null, overshootCount: -1 },
    { worstCaseReservedUSD: 0.24, overshootUSD: null, overshootCount: 0, holds: { total: "1" } },
    { worstCaseReservedUSD: 0.24, overshootUSD: null, overshootCount: 0, priceVersions: "not-array" },
  ]) {
    const client = requestPricing(usageEnv, mockRead({
      "/usage/today": () => Response.json(liveTotals),
      "/get": () => Response.json({ dailyBudgetUSD: 5 }),
      "/usage/exposure": () => Response.json(invalid),
    }))
    const body = await (await client.usage(new URL("https://harness.test/api/usage"))).json() as UsageExposureBody
    expect(body.exposure.exposureStatus).toBe("unavailable")
    expect(body.exposure.worstCaseReservedUSD).toBe(0.25)
    expect(body.exposure.overshootUSD).toBeNull()
  }
})

test("usage keeps zero unlimited budget and rejects unavailable totals or negative budget", async () => {
  const zero = requestPricing({}, mockRead({
    "/usage/today": () => Response.json({ date: "2026-12-18", costUSD: 0, reservedUSD: 0, admittedUSD: 0 }),
    "/get": () => Response.json({ dailyBudgetUSD: 0 }),
    "/usage/exposure": () => Response.json({
      reservedUSD: 0, worstCaseReservedUSD: 0, overshootUSD: null, overshootCount: 0,
      holds: { total: 0, priced: 0, legacy: 0 }, priceVersions: [],
    }),
  }))
  const zeroResponse = await zero.usage(new URL("https://harness.test/api/usage?include=pricing"))
  expect(zeroResponse.status).toBe(200)
  expect(await zeroResponse.json()).toMatchObject({
    budgetUSD: 0,
    exposure: { actualUSD: 0, reservedUSD: 0, worstCaseReservedUSD: 0, overshootUSD: null, exposureStatus: "live" },
    pricing: { providerChannelPerMillionTokens: null, priceCatalog: { version: BUILT_IN_CATALOG_VERSION } },
  })
  for (const responses of [
    { "/usage/today": () => Response.json({ error: "down" }, { status: 503 }), "/get": () => Response.json({ dailyBudgetUSD: 5 }) },
    { "/usage/today": () => Response.json(liveTotals), "/get": () => Response.json({ dailyBudgetUSD: -1 }) },
    { "/usage/today": () => new Response("not-json"), "/get": () => Response.json({ dailyBudgetUSD: 5 }) },
  ] as Array<Partial<Record<ReadPath, () => Response>>>) {
    const client = requestPricing(usageEnv, mockRead(responses))
    expect((await client.usage(new URL("https://harness.test/api/usage"))).status).toBe(503)
  }
})
