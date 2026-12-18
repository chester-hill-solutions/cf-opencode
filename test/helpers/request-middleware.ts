import { expect, it } from "vitest"
import { browser } from "./agent-switch"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER } from "../../src/agent-preferences"
import { revokeAuthBinding } from "../../src/auth-session"
import type { Env } from "../../src/env"
import { conversationKey, type AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { BUILT_IN_CATALOG_VERSION } from "../../src/spend-catalog"

type Owner = Parameters<typeof browser>[1] & AgentRef
const suggestion = "/api/agent/name/suggest"
const usage = "/api/usage?include=pricing"
const selection = {
  repository: "https://github.com/example/project", baseBranch: "main",
  workingBranch: "aboiteau/change", expectedBaseCommit: "c".repeat(40),
}

function clients(env: Env, owner: Owner) {
  const flags = (value: unknown) => JSON.stringify({ [owner.tenantID]: { nameSuggestions: value, pinnedStarts: value } })
  const configured = (raw: string, overrides?: Partial<Env>) => browser({ ...env, WORKSPACE_FEATURE_FLAGS: raw, ...overrides }, owner)
  return { enabled: configured(flags(true)), disabled: configured(flags(false)), configured, flags }
}

async function verifyNames(env: Env, owner: Owner) {
  const { enabled, disabled, configured } = clients(env, owner)
  const view = await enabled.read()
  const name = "/api/agent/name"
  const initial = await (await disabled.call(view, name)).json<{ name: string; suggestionAvailable: boolean }>()
  expect(initial.suggestionAvailable).toBe(false)
  expect((await disabled.call(view, name, { name: "Fixture", expectedName: initial.name }, "PUT")).status).toBe(200)
  for (const method of ["GET", "PUT", "POST"]) {
    expect((await disabled.call(view, suggestion, method === "GET" ? undefined : {}, method)).status).toBe(403)
  }
  const other = configured('{"other":{"nameSuggestions":true}}')
  expect((await other.call(view, suggestion)).status).toBe(403)
  expect((await enabled.call({ ...view, csrfToken: "" }, suggestion, {})).status).toBe(403)
  expect((await enabled.call({ ...view, agentScope: "stale" }, suggestion)).status).toBe(409)
  // No provider credential is configured. A rollout can neither invent one nor consume an attempt.
  expect((await enabled.call(view, suggestion, {})).status).toBe(503)
  expect(await (await enabled.call(view, suggestion)).json()).toMatchObject({ used: 0, models: [] })
}

async function verifyPins(env: Env, owner: Owner) {
  // Keep these two synthetic bindings out of the shared account-discovery fixture.
  const isolated = { getByName: (name: string) => name === "global"
    ? { fetch: async () => Response.json({}) } : env.SETTINGS.getByName(name) } as unknown as Env["SETTINGS"]
  const { enabled, disabled, configured, flags } = clients({ ...env, SETTINGS: isolated }, owner)
  const view = await enabled.read()
  const target = (key: string) => "/api/conversations/" + encodeURIComponent(conversationKey(owner, key)) + "/workspace/repository"
  const route = target("work-flags")
  for (const client of [disabled, configured(flags("true")), configured("{}"), configured("malformed"),
    configured(flags(true), { WORKSPACE_PINNED_STARTS: "false" })]) {
    expect((await client.call(view, AGENT_PREFERENCES_PATH)).headers.has(PINNED_STARTS_HEADER)).toBe(false)
    expect((await client.call(view, route, selection, "PUT")).status).toBe(422)
  }
  expect((await enabled.call(view, AGENT_PREFERENCES_PATH)).headers.get(PINNED_STARTS_HEADER)).toBe("1")
  expect((await enabled.call(view, route, selection, "PUT")).status).toBe(201)
  expect(await (await disabled.call(view, route)).json()).toMatchObject({ workspaceRepository: { expectedBaseCommit: selection.expectedBaseCommit } })
  const basic = { ...selection, expectedBaseCommit: undefined }
  expect((await disabled.call(view, target("work-unpinned"), basic, "PUT")).status).toBe(201)
}

async function verifyPricing(env: Env, owner: Owner) {
  const { disabled, configured } = clients({ ...env, PROVIDER_CHANNEL_MODES: undefined }, owner)
  const client = configured("{}", { PROVIDER_CHANNEL_MODES: "model" })
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 3 }) })
  const view = await client.read()
  const current = await client.call(view, usage)
  expect(current.headers.get("cache-control")).toContain("no-store")
  expect(await current.json()).toMatchObject({
    costUSD: 0, reservedUSD: 0, budgetUSD: 3,
    exposure: {
      actualUSD: 0, reservedUSD: 0, worstCaseReservedUSD: 0, admittedUSD: 0,
      overshootUSD: null, overshootCount: 0, holds: { total: 0, priced: 0, legacy: 0 },
      priceVersions: [], exposureStatus: "live",
      unknown: { acknowledgedCount: 0, historicalUsageUnreconciled: false },
      guarantee: { level: "admission-gate", providerSideCap: "not-attested" },
      catalogVersion: BUILT_IN_CATALOG_VERSION,
    },
    pricing: {
      currency: "USD", plan: null, providerChannelPerMillionTokens: { model: "gpt-6-luna", input: 0.1, output: 0.5 },
      priceCatalog: { version: BUILT_IN_CATALOG_VERSION },
    },
  })
  const today = new Date().toISOString().slice(0, 10)
  const pricing = {
    kind: "broker-call", guarantee: "broker-pre-call", model: "openai/gpt-6-luna",
    priceVersion: BUILT_IN_CATALOG_VERSION + "/openai/gpt-6-luna", worstCaseUSD: 0.265572,
    basis: "catalog-worst-case-v1",
  }
  const hold = await settings.fetch("https://settings/usage/reserve", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationID: "provider-exposure", reservationID: "exposure-1", costUSD: 0.266, pricing }),
  })
  expect(hold.status).toBe(200)
  const report = await settings.fetch("https://settings/usage", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      conversationID: "provider-exposure", sessionID: "exposure-1", sourceID: "exposure-1",
      date: today, costUSD: 0.5, input: 100, output: 20,
    }),
  })
  expect(report.status).toBe(200)
  const exposed = await (await client.call(view, usage)).json() as {
    exposure: { overshootUSD: number | null; guarantee: { label: string } }
  }
  expect(exposed).toMatchObject({
    costUSD: 0.5, reservedUSD: 0.266, admittedUSD: 0.766, budgetUSD: 3,
    exposure: {
      actualUSD: 0.5, reservedUSD: 0.266, worstCaseReservedUSD: 0.265572, admittedUSD: 0.766,
      overshootCount: 1, holds: { total: 1, priced: 1, legacy: 0 }, priceVersions: [pricing.priceVersion],
      exposureStatus: "live",
      guarantee: { level: "admission-gate", providerSideCap: "not-attested", label: expect.stringContaining("not a provider spending cap") },
      catalogVersion: BUILT_IN_CATALOG_VERSION,
    },
    pricing: { priceCatalog: { version: BUILT_IN_CATALOG_VERSION, entries: [expect.objectContaining({
      priceVersion: pricing.priceVersion, limits: { contextWindow: 1_050_000, maxOutputTokens: 4096 },
    })] } },
  })
  expect(exposed.exposure.overshootUSD).toBeCloseTo(0.234, 12)
  expect(exposed.exposure.guarantee.label).toContain("Daily admission gate")
  expect(await (await disabled.call(view, usage)).json()).toMatchObject({ pricing: { plan: null, providerChannelPerMillionTokens: null } })
  expect(await (await client.call(view, "/api/usage")).json()).not.toHaveProperty("pricing")
  expect((await client.call(view, suggestion, {})).status).toBe(403)
  await revokeAuthBinding(env, owner, owner.sessionID)
  expect((await client.call(view, usage)).ok).toBe(false)
}

export function registerMiddlewareTests(environment: () => Env, session: () => Promise<Owner>) {
  it("limits optional suggestions without blocking manual names", async () => verifyNames(environment(), await session()))
  it("intersects exact-pin rollout and workspace access while preserving recovery", async () => verifyPins(environment(), await session()))
  it("returns scoped pricing without granting features or consuming a reservation", async () => verifyPricing(environment(), await session()))
}
