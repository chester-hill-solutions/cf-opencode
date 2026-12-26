import { env } from "cloudflare:test"
import { beforeAll, describe, expect, it } from "vitest"
import { resolveAgentForChannel, resolveChannelAgent, type TenancyDatabase } from "../src/tenancy"
import { applyTenancySchema, type TenancyTestDatabase } from "./helpers/tenancy-schema"

/**
 * R1-5 S1: the TENANCY D1 binding exists in test config and the shipped
 * migration schema applies to it (vitest setup applies it for every worker
 * test file). Resolver against a real (miniflare) D1: bound rows resolve,
 * unknown channels stay legacy (undefined), invalid ids never resolve.
 */
const db = () => env.TENANCY as unknown as TenancyTestDatabase
const now = 1_700_000_000_000

async function insertBinding(tenant: string, agent: string, team: string, channel: string) {
  await db().prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(tenant, team, tenant, now).run()
  await db().prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent, tenant, agent, now).run()
  await db().prepare("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(team, channel, agent, now).run()
}

describe("tenancy D1 test binding (R1-5 S1)", () => {
  beforeAll(async () => { await applyTenancySchema(env.TENANCY) })

  it("resolves a bound Slack channel to its agent", async () => {
    await insertBinding("tenant-1", "agent-1", "T1", "C1")
    expect(await resolveAgentForChannel(env, "T1", "C1")).toEqual({ tenantID: "tenant-1", agentID: "agent-1" })
  })

  it("rejects a stale channel binding when its tenant no longer owns the Slack team", async () => {
    await insertBinding("tenant-old", "agent-old", "TOLD", "COLD")
    await db().prepare("UPDATE tenants SET slack_team_id = 'TNEW' WHERE id = 'tenant-old'").bind().run()
    expect(await resolveChannelAgent(env, "TOLD", "COLD")).toMatchObject({ state: "invalid" })
  })

  it("returns no agent for unknown channels and teams, and fails closed without D1", async () => {
    expect(await resolveAgentForChannel(env, "T1", "C-unknown")).toBeUndefined()
    expect(await resolveAgentForChannel(env, "T-unknown", "C1")).toBeUndefined()
    await expect(resolveAgentForChannel({}, "T1", "C1")).rejects.toThrow(/TENANCY binding is missing/)
  })

  it("never resolves rows whose ids fail validation", async () => {
    await insertBinding("Bad/../x", "agent-2", "T2", "C2")
    expect(await resolveAgentForChannel(env, "T2", "C2")).toBeUndefined()
  })

  it("propagates database errors instead of silently falling back", async () => {
    const broken: TenancyDatabase = { prepare() { throw new Error("d1 unavailable") } }
    await expect(resolveAgentForChannel({ TENANCY: broken }, "T1", "C1")).rejects.toThrow(/d1 unavailable/)
  })
})
