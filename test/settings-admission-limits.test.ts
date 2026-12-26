import { env, runInDurableObject, SELF } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import type { AgentPreferences } from "../src/agent-preferences"
import { liveModelHeader, providerRevisionHeader } from "../src/agent-provider-route"
import { buildPermissionRules, DENY_COMMANDS } from "../src/permissions"
import { MAX_PERMISSION_PATTERNS } from "../src/settings"
import { agentSettingsName } from "../src/vault"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../migrations/0006_quota_integration.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { setAccountQuotaPolicy, setTenantQuotaPolicy } from "../src/tenancy-quota"
import type { QuotaDatabase } from "../src/tenancy-quota-integration"

function authority() {
  const agent = { tenantID: "limit-tests", agentID: crypto.randomUUID() }
  const stub = env.SETTINGS.getByName(agentSettingsName(agent))
  const post = (path: string, body: object) => stub.fetch("https://settings/" + path, { method: "POST", body: JSON.stringify(body) })
  const get = (path: string) => stub.fetch("https://settings/" + path)
  const read = async () => (await get("preferences")).json<AgentPreferences>()
  const save = (current: AgentPreferences, dailyBudgetUSD: number, maxContainers: number, headers?: Record<string, string>) => {
    const { workspaceRepo, workspaceBranch, model, pollSeconds, streaming, version, permissions } = current
    return stub.fetch("https://settings/preferences", {
      method: "PUT",
      headers,
      body: JSON.stringify({ workspaceRepo, workspaceBranch, model, pollSeconds, streaming, expectedVersion: version,
        policy: { dailyBudgetUSD, maxContainers, permissions } }),
    })
  }
  return {
    agent,
    stub,
    get,
    post,
    read,
    save,
    owner: async (dailyBudgetUSD: number, maxContainers: number) => {
      const saved = await save(await read(), dailyBudgetUSD, maxContainers)
      expect(saved.status).toBe(200)
    },
    operator: async (limits: object) => expect((await post("put", limits)).status).toBe(200),
    reserve: (id: string) => post("usage/reserve", { conversationID: id, reservationID: "hold-" + id, costUSD: 0.1 }),
    charge: (costUSD: number) => post("usage", { conversationID: "settled", date: new Date().toISOString().slice(0, 10), costUSD }),
    acquire: (id: string) => post("leases/acquire", { id }),
    release: (id: string) => post("leases/release", { id }),
  }
}

async function seedLeaseAuthority(agent: { tenantID: string; agentID: string }, maxContainers: number) {
  const d1 = env.TENANCY as unknown as D1Database
  await applyMigration(d1 as unknown as Parameters<typeof applyMigration>[0], quotaMigration)
  await applyMigration(d1 as unknown as Parameters<typeof applyMigration>[0], quotaIntegrationMigration)
  const now = Date.now()
  await d1.prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent.tenantID, "TLIMITS", "Limits", now).run()
  await d1.prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent.agentID, agent.tenantID, "Agent", now).run()
  const db = env.TENANCY as unknown as QuotaDatabase
  await d1.prepare("DELETE FROM quota_leases WHERE tenant_id = ?1").bind(agent.tenantID).run()
  await setAccountQuotaPolicy(db, { maxContainers: 10 }, { now })
  await setTenantQuotaPolicy(db, agent.tenantID, { maxContainers }, { now })
}

describe("effective agent admission limits", () => {
  it("reserves only the remaining owner budget and keeps sibling agents independent", async () => {
    const agent = authority()
    const sibling = authority()
    await agent.owner(0.2, 1)
    expect((await agent.charge(0.1)).status).toBe(200)
    const attempts = await Promise.all([agent.reserve("first"), agent.reserve("second")])
    expect(attempts.map(response => response.status).sort()).toEqual([200, 429])
    expect(await attempts.find(response => response.status === 429)?.json()).toMatchObject({
      spentUSD: 0.1, reservedUSD: 0.1, budgetUSD: 0.2,
    })
    expect((await sibling.charge(10)).status).toBe(200)
    expect((await sibling.reserve("first")).status).toBe(200)
  })

  it("preserves accepted work above a lowered cap and refuses new admissions", async () => {
    const agent = authority()
    const first = await agent.reserve("first")
    expect(first.status).toBe(200)
    await agent.owner(0.05, 1)
    expect(await (await agent.reserve("first")).json()).toEqual(await first.json())
    expect((await agent.reserve("second")).status).toBe(429)
    expect((await agent.charge(2)).status).toBe(200)
    expect((await agent.reserve("third")).status).toBe(429)
    await agent.owner(0, 1)
    expect((await agent.reserve("third")).status).toBe(200)
  })

  it("re-checks lowered authority caps on renewal and waits for a free slot", async () => {
    const agent = authority()
    await seedLeaseAuthority(agent.agent, 2)
    expect((await agent.acquire("a")).ok).toBe(true)
    expect((await agent.acquire("b")).ok).toBe(true)
    await agent.owner(0, 1)
    await setTenantQuotaPolicy(env.TENANCY as unknown as QuotaDatabase, agent.agent.tenantID, { maxContainers: 1 }, { now: Date.now() })
    expect(await (await agent.get("leases")).json()).toMatchObject({ cap: 1, active: [{ id: "a" }, { id: "b" }] })
    expect((await agent.acquire("a")).status).toBe(429)
    expect((await agent.acquire("c")).status).toBe(429)
    expect((await agent.release("a")).ok).toBe(true)
    expect((await agent.acquire("c")).status).toBe(429)
    expect((await agent.release("b")).ok).toBe(true)
    expect((await agent.acquire("c")).status).toBe(200)
    expect((await agent.release("c")).ok).toBe(true)
  })

  it("rejects a stale owner save and keeps tighter operator limits across unrelated edits", async () => {
    const agent = authority()
    await agent.owner(0.5, 3)
    const stale = await agent.read()
    await agent.operator({ dailyBudgetUSD: 0.05, maxContainers: 1 })
    await seedLeaseAuthority(agent.agent, 1)
    expect((await agent.save(stale, 0, 2)).status).toBe(409)
    expect((await agent.reserve("new")).status).toBe(429)
    expect((await agent.acquire("a")).status).toBe(200)
    expect((await agent.acquire("b")).status).toBe(429)
    expect((await agent.post("onboarding", { completedAt: Date.now() })).status).toBe(200)
    await agent.operator({ pollSeconds: 4 })
    expect(await (await agent.get("get")).json()).toMatchObject({ dailyBudgetUSD: 0.05, maxContainers: 1 })
    expect((await agent.reserve("new")).status).toBe(429)
    expect((await agent.acquire("b")).status).toBe(429)
    await agent.operator({ dailyBudgetUSD: 0, maxContainers: 4 })
    expect(await agent.read()).toMatchObject({
      dailyBudgetUSD: 0.5, maxContainers: 3, policyBounds: { dailyBudgetUSD: 0, maxContainers: 4 },
    })
    expect((await agent.reserve("new")).status).toBe(200)
    await setTenantQuotaPolicy(env.TENANCY as unknown as QuotaDatabase, agent.agent.tenantID, { maxContainers: 2 }, { now: Date.now() })
    expect((await agent.acquire("b")).status).toBe(200)
    expect((await agent.release("a")).ok).toBe(true)
    expect((await agent.release("b")).ok).toBe(true)
  })

  it("rejects zero and higher limits when the operator imposes a cap", async () => {
    const agent = authority()
    await agent.operator({ dailyBudgetUSD: 1, maxContainers: 2 })
    const view = await agent.read()
    expect((await agent.save(view, 0, 1)).status).toBe(400)
    expect((await agent.save(view, 1.1, 1)).status).toBe(400)
    expect((await agent.save(view, 0.5, 3)).status).toBe(400)
    expect((await agent.save(view, 0.5, 0)).status).toBe(400)
    expect(await agent.read()).toEqual(view)
  })

  it("distinguishes an operator ceiling from a tighter owner budget without exposing policy", async () => {
    const agent = authority()
    const { tenantID, agentID } = agent.agent
    const admin = (path: string, method: string, body?: object) => SELF.fetch("https://harness.test/api/" + path, {
      method, headers: { authorization: "Bearer test-token", "content-type": "application/json" }, body: JSON.stringify(body),
    })
    expect((await admin("tenants", "POST", { id: tenantID, slackTeamID: "TLIMITS", name: "Limits" })).ok).toBe(true)
    expect((await admin("agents", "POST", { id: agentID, tenantID, name: "Agent" })).ok).toBe(true)
    await agent.owner(0.5, 1)
    const path = `tenants/${tenantID}/agents/${agentID}/budget`
    const expected = { tenantID, agentID, dailyBudgetUSD: 0.5, operatorDailyBudgetUSD: 1 }
    expect(await (await admin(path, "PUT", { dailyBudgetUSD: 1 })).json()).toEqual(expected)
    expect(await (await admin(path, "GET")).json()).toEqual(expected)
  })

  it("keeps legacy agent ceilings through partial writes and leaves global settings unchanged", async () => {
    const agent = authority()
    const limits = { dailyBudgetUSD: 0.4, maxContainers: 1, permissions: { allow: ["pwd"], ask: ["ls"], deny: ["cd *"] } }
    await runInDurableObject(agent.stub, async (_instance, state) => state.storage.put("settings", limits))
    await agent.operator({ pollSeconds: 5 })
    const view = await agent.read()
    expect(view.policyBounds).toMatchObject(limits)
    expect((await agent.save(view, 1, 2)).status).toBe(400)
    const global = await env.SETTINGS.getByName("global").fetch("https://settings/get")
    expect(await global.json()).not.toHaveProperty("policyBounds")
  })

  it("permits operator budget changes after a verified live catalogue selection", async () => {
    const agent = authority()
    const model = "novel/v2/model#high"
    const headers = { [providerRevisionHeader]: "0", [liveModelHeader]: model }
    expect((await agent.save({ ...await agent.read(), model }, 0, 2, headers)).ok).toBe(true)
    await agent.operator({ dailyBudgetUSD: 0.05 })
    expect(await agent.read()).toMatchObject({ model, dailyBudgetUSD: 0.05 })
    expect((await agent.reserve("next")).status).toBe(429)
    expect((await agent.post("put", { model: "other/nested/model" })).status).toBe(400)
  })
})

describe("effective command policy", () => {
  it("preserves mandatory safety rules when owners clear their own denials", async () => {
    const agent = authority()
    const permissions = { allow: ["*"], ask: [], deny: [] }
    const saved = await agent.save({ ...await agent.read(), permissions }, 0, 2)
    const view = await agent.read()
    expect(await saved.json()).toEqual(view)
    expect(view.permissions).toEqual(permissions)
    expect(view.policyBounds?.mandatoryDeny).toEqual(DENY_COMMANDS)
    const runtime = await (await agent.get("get")).json<AgentPreferences>()
    expect(runtime.permissions).toEqual(permissions)
    const rules = buildPermissionRules(runtime.permissions).reverse()
    for (const resource of DENY_COMMANDS) {
      expect(rules.find(rule => rule.action === "shell" && (rule.resource === resource || rule.resource === "*"))?.effect).toBe("deny")
    }
    expect(rules).toContainEqual({ action: "read", resource: "**/.env*", effect: "deny" })
  })

  it("limits allowed commands and keeps required ask and deny rules across saves", async () => {
    const agent = authority()
    const locks = { allow: ["pwd", "ls"], ask: ["git add *"], deny: ["git clean *"] }
    await agent.operator({ permissions: locks })
    const view = await agent.read()
    const invalid = { ...view, permissions: { ...locks, allow: ["*"] } }
    expect((await agent.save(invalid, 0, 2)).status).toBe(400)
    const permissions = { allow: ["pwd"], ask: ["git log"], deny: ["git status"] }
    const saved = await agent.save({ ...view, permissions }, 0, 2)
    const effective = { allow: ["pwd"], ask: ["git log", "git add *"], deny: ["git status", "git clean *"] }
    expect(await saved.json()).toMatchObject({ permissions: effective, policyBounds: { permissions: locks } })
    await agent.operator({ dailyBudgetUSD: 2 })
    expect(await agent.read()).toMatchObject({ permissions: effective, policyBounds: { permissions: locks } })
    expect(await (await agent.get("get")).json()).toMatchObject({ permissions: effective })
    await agent.operator({ permissions: { allow: ["ls"] } })
    expect((await agent.read()).permissions).toEqual({ ...effective, allow: [] })
  })

  it("rejects a merged list exceeding the limit before it blocks unrelated writes", async () => {
    const agent = authority()
    const ask = Array.from({ length: MAX_PERMISSION_PATTERNS }, (_, i) => "tool " + i)
    const permissions = { allow: [], ask, deny: [] }
    expect((await agent.save({ ...await agent.read(), permissions }, 0, 2)).ok).toBe(true)
    const before = await agent.read()
    expect((await agent.post("put", { permissions: { ask: ["another tool"] } })).status).toBe(400)
    expect(await agent.read()).toEqual(before)
    await agent.operator({ dailyBudgetUSD: 1 })
    expect(await agent.read()).toMatchObject({ permissions, dailyBudgetUSD: 1 })
  })
})
