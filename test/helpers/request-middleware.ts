import { expect, it } from "vitest"
import { browser } from "./agent-switch"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER } from "../../src/agent-preferences"
import { revokeAuthBinding } from "../../src/auth-session"
import type { Env } from "../../src/env"
import { conversationKey, type AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"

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
  expect(await current.json()).toMatchObject({ costUSD: 0, reservedUSD: 0, budgetUSD: 3, pricing: {
    currency: "USD", plan: null, providerChannelPerMillionTokens: { model: "gpt-6-luna", input: 0.1, output: 0.5 },
  } })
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
