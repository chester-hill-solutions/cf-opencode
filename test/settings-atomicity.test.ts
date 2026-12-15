import { describe, expect, it } from "vitest"
import { assertNoStaleVaultRecords } from "../src/vault-records"
import { env, runInDurableObject } from "cloudflare:test"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../migrations/0006_quota_integration.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { setAccountQuotaPolicy, setTenantQuotaPolicy } from "../src/tenancy-quota"
import type { QuotaDatabase } from "../src/tenancy-quota-integration"

/**
 * The Settings Durable Object is a singleton shared by every conversation.
 * Two requests can arrive together and both read the same record before either
 * writes, so the object must serialize its read-modify-write routes.
 */

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")

function put(body: unknown): Promise<Response> {
  return settings().fetch("https://settings/put", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

async function reset(): Promise<void> {
  await runInDurableObject(settings(), async (_instance, state) => {
    await state.storage.deleteAll()
  })
}

describe("settings atomicity", () => {
  it("reports a count and one sample key when old vault records exist", () => {
    const keys = [
      "vault:default:github.token",
      "vault:default:github.login",
    ]

    const message = (() => {
      try {
        assertNoStaleVaultRecords(keys)
        return ""
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })()

    expect(message).toContain("2 vault record(s)")
    expect(message).toContain("vault:default:github.token")
    expect(message).toContain("predate the package swap")
    expect(message).toContain("Delete them or re-enter the credential")
    expect(message).not.toContain("github.login")
  })

  it("accepts records written in the package's own format", () => {
    expect(() =>
      assertNoStaleVaultRecords([
        JSON.stringify(["vault:", "default", "github.token"]),
      ]),
    ).not.toThrow()
  })

  it("bumps the version once per concurrent save without losing one", async () => {
    await reset()
    const before = (await (await settings().fetch("https://settings/get")).json()) as {
      version: number
    }

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) => put({ pollSeconds: 2 + index })),
    )
    expect(responses.every((response) => response.ok)).toBe(true)

    const after = (await (await settings().fetch("https://settings/get")).json()) as {
      version: number
    }
    expect(after.version).toBe(before.version + 10)
  })

  it("grants at most maxContainers leases when callers acquire together", async () => {
    await reset()
    const d1 = env.TENANCY as unknown as D1Database
    await applyMigration(d1 as unknown as Parameters<typeof applyMigration>[0], quotaMigration)
    await applyMigration(d1 as unknown as Parameters<typeof applyMigration>[0], quotaIntegrationMigration)
    const now = Date.now()
    await d1.prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES ('default', 'TDEFAULT', 'Default', ?1)").bind(now).run()
    await d1.prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES ('default', 'default', 'Default', ?1)").bind(now).run()
    const db = env.TENANCY as unknown as QuotaDatabase
    await setAccountQuotaPolicy(db, { maxContainers: 2 }, { now })
    await setTenantQuotaPolicy(db, "default", { maxContainers: 2 }, { now })
    expect((await put({ maxContainers: 2 })).ok).toBe(true)

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        settings().fetch("https://settings/leases/acquire", {
          method: "POST",
          body: JSON.stringify({ id: `conversation-${index}` }),
        }),
      ),
    )

    const statuses = responses.map((response) => response.status)
    expect(statuses.filter((status) => status === 200)).toHaveLength(2)
    expect(statuses.filter((status) => status === 429)).toHaveLength(18)
  })
})
