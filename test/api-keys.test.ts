import { env } from "cloudflare:test"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import apiKeysMigration from "../migrations/0004_api_keys.sql?raw"
import {
  API_KEY_CAPABILITIES,
  API_KEY_LAST_USED_THROTTLE_MS,
  ApiKeyError,
  authenticateApiKey,
  capabilitiesCover,
  createApiKey,
  generateApiKeyToken,
  getApiKey,
  hasCapability,
  listApiKeys,
  normalizeApiKeyCapabilities,
  parseApiKeyToken,
  revokeApiKey,
  rotateApiKey,
  scopeCovers,
  validApiKeyScope,
  type ApiKeyCapability,
  type ApiKeyCreator,
  type ApiKeyScope,
  type ApiKeysDatabase,
} from "../src/api-keys"
import { sha256Hex } from "../src/control-auth"
import type { TenancyBoundStatement } from "../src/tenancy"
import { applyMigration } from "./helpers/tenancy-schema"

const NOW = 1_800_000_000_000
const db = () => env.TENANCY as unknown as ApiKeysDatabase
const d1 = () => env.TENANCY as unknown as D1Database

// Test-local scope builders are kept in the test so the public module stays
// free of convenience wrappers that could hide an invalid shape.
function tenantScope(tenantID: string): ApiKeyScope {
  return { kind: "tenant", tenantID, agentID: null, slackTeamID: null, channelID: null }
}
function agentScope(tenantID: string, agentID: string): ApiKeyScope {
  return { kind: "agent", tenantID, agentID, slackTeamID: null, channelID: null }
}
function channelScope(tenantID: string, agentID: string, team: string, channel: string): ApiKeyScope {
  return { kind: "channel", tenantID, agentID, slackTeamID: team, channelID: channel }
}

function creator(
  scope: ApiKeyScope,
  capabilities: readonly ApiKeyCapability[] = API_KEY_CAPABILITIES,
  actorID = "operator:test",
): ApiKeyCreator {
  return { actorID, scope, capabilities }
}

async function cleanup() {
  await d1().prepare("DELETE FROM api_keys").bind().run()
  await d1().prepare("DELETE FROM channel_bindings").bind().run()
  await d1().prepare("DELETE FROM agents").bind().run()
  await d1().prepare("DELETE FROM tenants").bind().run()
}

async function seedTenancy() {
  const statements = [
    ["INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", "tenant-a", "TA", "Tenant A", NOW],
    ["INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", "tenant-b", "TB", "Tenant B", NOW],
    ["INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", "agent-a1", "tenant-a", "Agent A1", NOW],
    ["INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", "agent-a2", "tenant-a", "Agent A2", NOW],
    ["INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", "agent-b1", "tenant-b", "Agent B1", NOW],
    ["INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)", "TA", "CA1", "agent-a1", NOW],
    ["INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)", "TA", "CA2", "agent-a2", NOW],
    ["INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)", "TB", "CB1", "agent-b1", NOW],
  ] as const
  for (const [sql, a, b, c, d] of statements) {
    await d1().prepare(sql).bind(a, b, c, d).run()
  }
}

function rawKey(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "a".repeat(24),
    token_sha256: "b".repeat(64),
    token_prefix: "abo_v1_aaaaaaaaa",
    tenant_id: "tenant-a",
    agent_id: null,
    scope_kind: "tenant",
    slack_team_id: null,
    channel_id: null,
    capabilities: '["conversations:read"]',
    name: "fixture key",
    created_by: "operator:test",
    created_at: NOW,
    expires_at: null,
    revoked_at: null,
    revoked_by: null,
    rotated_from: null,
    last_used_at: null,
    ...overrides,
  }
}

async function insertRaw(overrides: Record<string, unknown> = {}) {
  const row = rawKey(overrides)
  const keys = Object.keys(row)
  await d1().prepare(
    `INSERT INTO api_keys (${keys.join(", ")}) VALUES (${keys.map((_, index) => `?${index + 1}`).join(", ")})`,
  ).bind(...Object.values(row)).run()
}

async function createTenantKey(overrides: Partial<Parameters<typeof createApiKey>[2]> = {}, now = NOW) {
  const input = {
    name: "tenant key",
    scope: tenantScope("tenant-a"),
    capabilities: ["conversations:read", "keys:manage"] as ApiKeyCapability[],
    ...overrides,
  }
  return createApiKey(db(), creator(tenantScope("tenant-a")), input, { now })
}

beforeAll(async () => {
  await applyMigration(d1(), apiKeysMigration)
})

beforeEach(async () => {
  await cleanup()
  await seedTenancy()
})

describe("api_keys migration 0004", () => {
  it("creates the table and lookup/listing/tenant indexes", async () => {
    const columns = await d1().prepare("PRAGMA table_info(api_keys)").all<{ name: string }>()
    const names = columns.results.map(column => column.name)
    expect(names).toEqual(expect.arrayContaining([
      "id", "token_sha256", "token_prefix", "tenant_id", "agent_id",
      "scope_kind", "slack_team_id", "channel_id", "capabilities", "name",
      "created_by", "created_at", "expires_at", "revoked_at", "revoked_by",
      "rotated_from", "last_used_at",
    ]))
    expect(names).not.toContain("token")
    expect(names).not.toContain("secret")
    const indexes = await d1().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'api_keys'",
    ).all<{ name: string }>()
    expect(indexes.results.map(row => row.name)).toEqual(expect.arrayContaining([
      "api_keys_token_sha256",
      "api_keys_tenant_listing",
      "api_keys_tenant_agent_listing",
      "api_keys_tenant_channel",
      "api_keys_rotated_from",
    ]))
  })

  it("accepts one canonical row per scope kind", async () => {
    await insertRaw({ id: "1".repeat(24), token_sha256: "1".repeat(64) })
    await insertRaw({
      id: "2".repeat(24), token_sha256: "2".repeat(64), token_prefix: "abo_v1_bbbbbbbbb",
      agent_id: "agent-a1", scope_kind: "agent",
    })
    await insertRaw({
      id: "3".repeat(24), token_sha256: "3".repeat(64), token_prefix: "abo_v1_ccccccccc",
      agent_id: "agent-a1", scope_kind: "channel", slack_team_id: "TA", channel_id: "CA1",
    })
    const count = await d1().prepare("SELECT COUNT(*) AS count FROM api_keys").first<{ count: number }>()
    expect(count?.count).toBe(3)
  })

  it("rejects scope combinations outside the closed hierarchy", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["tenant with agent", { agent_id: "agent-a1" }],
      ["tenant with slack team", { slack_team_id: "TA" }],
      ["tenant with channel", { channel_id: "CA1" }],
      ["agent without agent_id", { scope_kind: "agent" }],
      ["agent with slack team", { scope_kind: "agent", agent_id: "agent-a1", slack_team_id: "TA" }],
      ["agent with channel", { scope_kind: "agent", agent_id: "agent-a1", channel_id: "CA1" }],
      ["channel without agent_id", { scope_kind: "channel", slack_team_id: "TA", channel_id: "CA1" }],
      ["channel without slack team", { scope_kind: "channel", agent_id: "agent-a1", channel_id: "CA1" }],
      ["channel without channel_id", { scope_kind: "channel", agent_id: "agent-a1", slack_team_id: "TA" }],
      ["unknown scope kind", { scope_kind: "workspace" }],
    ]
    for (const [, overrides] of cases) {
      await expect(insertRaw(overrides)).rejects.toThrow()
    }
    const count = await d1().prepare("SELECT COUNT(*) AS count FROM api_keys").first<{ count: number }>()
    expect(count?.count).toBe(0)
  })

  it("rejects non-canonical or out-of-vocabulary capabilities", async () => {
    const bad = [
      "[]",
      '["admin:all"]',
      '["conversations:read","admin:all"]',
      '["usage:read","conversations:read"]',
      '["usage:read","usage:read"]',
      '["conversations:read", "usage:read"]',
      "conversations:read",
    ]
    for (const capabilities of bad) {
      await expect(insertRaw({ capabilities })).rejects.toThrow()
    }
    await insertRaw({ capabilities: JSON.stringify(API_KEY_CAPABILITIES) })
    const count = await d1().prepare("SELECT COUNT(*) AS count FROM api_keys").first<{ count: number }>()
    expect(count?.count).toBe(1)
  })

  it("enforces tenant/agent foreign keys, unique digests and field checks", async () => {
    await expect(insertRaw({ tenant_id: "missing" })).rejects.toThrow()
    await expect(insertRaw({ agent_id: "missing", scope_kind: "agent" })).rejects.toThrow()
    await insertRaw()
    await expect(insertRaw({ id: "d".repeat(24) })).rejects.toThrow()
    await expect(insertRaw({ id: "A".repeat(24), token_sha256: "e".repeat(64) })).rejects.toThrow()
    await expect(insertRaw({ id: "f".repeat(24), token_sha256: "short" })).rejects.toThrow()
    await expect(insertRaw({
      id: "9".repeat(24), token_sha256: "9".repeat(64), token_prefix: "not-a-key-prefix",
    })).rejects.toThrow()
    await expect(insertRaw({
      id: "8".repeat(24), token_sha256: "8".repeat(64), expires_at: NOW,
    })).rejects.toThrow()
    await expect(insertRaw({
      id: "7".repeat(24), token_sha256: "7".repeat(64), revoked_at: NOW,
    })).rejects.toThrow()
  })

  it("cascades key rows when the tenant or agent is removed", async () => {
    const tenantKey = await createTenantKey()
    const agentKey = await createApiKey(db(), creator(tenantScope("tenant-a")), {
      name: "agent key", scope: agentScope("tenant-a", "agent-a1"),
      capabilities: ["conversations:read"],
    }, { now: NOW })
    await d1().prepare("DELETE FROM agents WHERE id = ?1").bind("agent-a1").run()
    expect(await getApiKey(db(), "tenant-a", agentKey.apiKey.id)).toBeNull()
    expect(await getApiKey(db(), "tenant-a", tenantKey.apiKey.id)).not.toBeNull()
    await d1().prepare("DELETE FROM tenants WHERE id = ?1").bind("tenant-a").run()
    expect(await getApiKey(db(), "tenant-a", tenantKey.apiKey.id)).toBeNull()
  })
})

describe("token format, hashing and verification", () => {
  it("generates abo_v1 tokens with a 32-byte base64url secret and hashes the full token", async () => {
    const material = await generateApiKeyToken()
    expect(material.token).toMatch(/^abo_v1_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/)
    const parsed = parseApiKeyToken(material.token)
    if (!parsed) throw new Error("expected parsable token")
    expect(parsed).toEqual({
      kid: material.kid,
      secret: material.token.slice("abo_v1_".length + material.kid.length + 1),
    })
    expect(material.tokenPrefix).toBe(material.token.slice(0, 16))
    expect(material.tokenPrefix).not.toContain(parsed.secret)
    expect(material.tokenSHA256).toBe(await sha256Hex(material.token))
    expect(material.tokenSHA256).toMatch(/^[0-9a-f]{64}$/)
    const decodedLength = atob(
      parsed.secret.replace(/-/g, "+").replace(/_/g, "/") + "=",
    ).length
    expect(decodedLength).toBe(32)
  })

  it("rejects malformed tokens without touching storage", async () => {
    const good = (await generateApiKeyToken()).token
    const parts = good.split("_")
    const prefix = parts[0] ?? ""
    const kid = parts[1] ?? ""
    const secret = parts[2] ?? ""
    if (!kid || !secret) throw new Error("expected token parts")
    const malformed = [
      "",
      "not-a-token",
      `abo_v2_${kid}_${secret}`,
      `abo_v1_${kid}`,
      `abo_v1_${kid}_${secret}_extra`,
      `abo_v1_${"A".repeat(24)}_${secret}`,
      `abo_v1_${kid}_${secret.slice(0, -1)}`,
      `abo_v1_${kid}_${secret.slice(0, -1)}+`,
      `abo_v1_${kid}_${secret.slice(0, -1)}=`,
      `${prefix}_${kid}_${secret}`,
    ]
    for (const token of malformed) {
      expect(parseApiKeyToken(token), token).toBeNull()
      expect(await authenticateApiKey(db(), token, { now: NOW })).toEqual({ ok: false, reason: "malformed" })
    }
  })

  it("stores only the hash and prefix, and returns the plaintext once", async () => {
    const created = await createTenantKey({ capabilities: ["usage:read", "conversations:read"] })
    const { token } = created
    const parsed = parseApiKeyToken(token)
    if (!parsed) throw new Error("expected parsable token")
    expect(parsed.kid).toBe(created.apiKey.id)
    expect(created.apiKey.capabilities).toEqual(["conversations:read", "usage:read"])
    expect(created.apiKey.tokenPrefix).toBe(token.slice(0, 16))
    expect(JSON.stringify(created.apiKey)).not.toContain(token)
    expect(JSON.stringify(created.apiKey)).not.toContain(parsed.secret)
    const row = await d1().prepare("SELECT * FROM api_keys WHERE id = ?1").bind(created.apiKey.id)
      .first<Record<string, unknown>>()
    expect(row).not.toBeNull()
    const stored = JSON.stringify(row)
    expect(stored).not.toContain(token)
    expect(stored).not.toContain(parsed.secret)
    expect(row?.token_sha256).toBe(await sha256Hex(token))
    expect(row?.token_prefix).toBe(token.slice(0, 16))
    expect(row?.capabilities).toBe('["conversations:read","usage:read"]')
    const auth = await authenticateApiKey(db(), token, { now: NOW })
    expect(auth.ok).toBe(true)
    if (!auth.ok) throw new Error("expected valid key")
    expect(auth.key.id).toBe(created.apiKey.id)
    expect(auth.principal.scope).toEqual(tenantScope("tenant-a"))
    expect(auth.principal.capabilities).toEqual(["conversations:read", "usage:read"])
  })

  it("rejects tampered secrets and unknown kids", async () => {
    const created = await createTenantKey()
    const parsed = parseApiKeyToken(created.token)
    if (!parsed) throw new Error("expected parsable token")
    const flipped = parsed.secret.startsWith("A") ? "B" + parsed.secret.slice(1) : "A" + parsed.secret.slice(1)
    const tampered = `abo_v1_${parsed.kid}_${flipped}`
    expect(parseApiKeyToken(tampered)).not.toBeNull()
    expect(await authenticateApiKey(db(), tampered, { now: NOW })).toEqual({ ok: false, reason: "mismatch" })
    const unknown = `abo_v1_${"0".repeat(24)}_${parsed.secret}`
    expect(await authenticateApiKey(db(), unknown, { now: NOW })).toEqual({ ok: false, reason: "unknown" })
  })
})

describe("expiry and revocation", () => {
  it("accepts a key before expiry and rejects at the expiry boundary without caching", async () => {
    const created = await createTenantKey({ expiresAt: NOW + 1_000 })
    expect(created.apiKey.expiresAt).toBe(NOW + 1_000)
    expect((await authenticateApiKey(db(), created.token, { now: NOW + 999 })).ok).toBe(true)
    expect(await authenticateApiKey(db(), created.token, { now: NOW + 1_000 })).toEqual({
      ok: false, reason: "expired",
    })
  })

  it("rejects non-future expiry values on creation and rotation", async () => {
    await expect(createTenantKey({ expiresAt: NOW })).rejects.toMatchObject({ code: "invalid_expiry" })
    await expect(createTenantKey({ expiresAt: NOW - 1 }, NOW)).rejects.toMatchObject({
      code: "invalid_expiry",
    })
    const created = await createTenantKey({ expiresAt: NOW + 1_000 })
    await expect(rotateApiKey(
      db(), creator(tenantScope("tenant-a")),
      { tenantID: "tenant-a", id: created.apiKey.id, expiresAt: NOW + 2_000 },
      { now: NOW + 2_000 },
    )).rejects.toMatchObject({ code: "invalid_expiry" })
  })

  it("revokes idempotently, preserves the first revocation, and denies immediately", async () => {
    const created = await createTenantKey()
    expect((await authenticateApiKey(db(), created.token, { now: NOW })).ok).toBe(true)
    const revoked = await revokeApiKey(
      db(), creator(tenantScope("tenant-a")), { tenantID: "tenant-a", id: created.apiKey.id }, { now: NOW + 10 },
    )
    expect(revoked).toMatchObject({ revokedAt: NOW + 10, revokedBy: "operator:test" })
    expect(await authenticateApiKey(db(), created.token, { now: NOW + 11 })).toEqual({
      ok: false, reason: "revoked",
    })
    const again = await revokeApiKey(
      db(), creator(tenantScope("tenant-a")), { tenantID: "tenant-a", id: created.apiKey.id }, { now: NOW + 20 },
    )
    expect(again).toMatchObject({ revokedAt: NOW + 10, revokedBy: "operator:test" })
    expect(await revokeApiKey(db(), creator(tenantScope("tenant-a")), {
      tenantID: "tenant-a", id: "0".repeat(24),
    })).toBeNull()
  })
})

describe("scope and capability predicates and subsets", () => {
  it("implements scope containment across tenant, agent and channel", () => {
    const tenant = tenantScope("tenant-a")
    const agentA1 = agentScope("tenant-a", "agent-a1")
    const agentA2 = agentScope("tenant-a", "agent-a2")
    const channelA1 = channelScope("tenant-a", "agent-a1", "TA", "CA1")
    expect(scopeCovers(tenant, tenant)).toBe(true)
    expect(scopeCovers(tenant, agentA1)).toBe(true)
    expect(scopeCovers(tenant, channelA1)).toBe(true)
    expect(scopeCovers(agentA1, agentA1)).toBe(true)
    expect(scopeCovers(agentA1, channelA1)).toBe(true)
    expect(scopeCovers(agentA1, agentA2)).toBe(false)
    expect(scopeCovers(agentA1, tenant)).toBe(false)
    expect(scopeCovers(agentA1, channelScope("tenant-a", "agent-a2", "TA", "CA2"))).toBe(false)
    expect(scopeCovers(channelA1, channelA1)).toBe(true)
    expect(scopeCovers(channelA1, agentA1)).toBe(false)
    expect(scopeCovers(channelA1, channelScope("tenant-a", "agent-a1", "TA", "CA2"))).toBe(false)
    expect(scopeCovers(tenant, tenantScope("tenant-b"))).toBe(false)
    expect(scopeCovers(channelA1, channelScope("tenant-b", "agent-a1", "TA", "CA1"))).toBe(false)
    expect(validApiKeyScope(channelScope("tenant-a", "agent-a1", "", "CA1"))).toBe(false)
  })

  it("implements capability subsets and predicates", () => {
    const all = API_KEY_CAPABILITIES
    expect(capabilitiesCover(["keys:manage", "usage:read"], ["usage:read"])).toBe(true)
    expect(capabilitiesCover(["usage:read"], ["usage:read", "keys:manage"])).toBe(false)
    expect(capabilitiesCover(all, ["conversations:control"])).toBe(true)
    expect(capabilitiesCover(all, ["unknown:cap" as ApiKeyCapability])).toBe(false)
    expect(hasCapability({ capabilities: ["keys:manage"] }, "keys:manage")).toBe(true)
    expect(hasCapability({ capabilities: ["usage:read"] }, "keys:manage")).toBe(false)
    expect(normalizeApiKeyCapabilities(["keys:manage", "conversations:read"])).toEqual([
      "conversations:read", "keys:manage",
    ])
    for (const bad of [[], ["admin:all"], ["usage:read", "usage:read"], ["usage:read", 1]]) {
      expect(() => normalizeApiKeyCapabilities(bad)).toThrow(ApiKeyError)
    }
  })

  it("forbids creating a key outside the creator scope or capabilities", async () => {
    await expect(createApiKey(
      db(), creator(tenantScope("tenant-a"), ["conversations:read", "keys:manage"]),
      { name: "too strong", scope: tenantScope("tenant-a"), capabilities: ["settings:write", "keys:manage"] },
      { now: NOW },
    )).rejects.toMatchObject({ code: "capability_exceeded" })
    await expect(createApiKey(
      db(), creator(tenantScope("tenant-a"), ["conversations:read"]),
      { name: "no manage", scope: tenantScope("tenant-a"), capabilities: ["conversations:read"] },
      { now: NOW },
    )).rejects.toMatchObject({ code: "missing_capability" })
    const agentCreator = creator(agentScope("tenant-a", "agent-a1"), ["conversations:read", "keys:manage"])
    await expect(createApiKey(db(), agentCreator, {
      name: "tenant escape", scope: tenantScope("tenant-a"), capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })).rejects.toMatchObject({ code: "scope_exceeded" })
    await expect(createApiKey(db(), agentCreator, {
      name: "sibling agent", scope: agentScope("tenant-a", "agent-a2"),
      capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })).rejects.toMatchObject({ code: "scope_exceeded" })
    await expect(createApiKey(db(), agentCreator, {
      name: "other tenant", scope: tenantScope("tenant-b"), capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })).rejects.toMatchObject({ code: "scope_exceeded" })
    const channelCreator = creator(channelScope("tenant-a", "agent-a1", "TA", "CA1"), ["conversations:read", "keys:manage"])
    await expect(createApiKey(db(), channelCreator, {
      name: "agent escape", scope: agentScope("tenant-a", "agent-a1"),
      capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })).rejects.toMatchObject({ code: "scope_exceeded" })
    const ownChannel = await createApiKey(db(), agentCreator, {
      name: "channel key", scope: channelScope("tenant-a", "agent-a1", "TA", "CA1"),
      capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })
    expect(ownChannel.apiKey.scopeKind).toBe("channel")
    await expect(createApiKey(db(), agentCreator, {
      name: "other agent's channel", scope: channelScope("tenant-a", "agent-a1", "TA", "CA2"),
      capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })).rejects.toMatchObject({ code: "ownership_unavailable" })
    const sameChannel = await createApiKey(db(), channelCreator, {
      name: "nested channel key", scope: channelScope("tenant-a", "agent-a1", "TA", "CA1"),
      capabilities: ["conversations:read"],
    }, { now: NOW })
    expect(sameChannel.apiKey.scopeKind).toBe("channel")
  })

  it("requires live ownership and valid input when creating a key", async () => {
    await expect(createApiKey(
      db(), creator(tenantScope("tenant-missing")),
      { name: "missing tenant", scope: tenantScope("tenant-missing"), capabilities: ["conversations:read"] },
      { now: NOW },
    )).rejects.toMatchObject({ code: "ownership_unavailable" })
    await expect(createApiKey(
      db(), creator(tenantScope("tenant-a")),
      {
        name: "unbound channel", scope: channelScope("tenant-a", "agent-a1", "TA", "C-unknown"),
        capabilities: ["conversations:read"],
      },
      { now: NOW },
    )).rejects.toMatchObject({ code: "ownership_unavailable" })
    await expect(createTenantKey({ name: "   " })).rejects.toMatchObject({ code: "invalid_name" })
    await expect(createTenantKey({
      scope: { kind: "tenant", tenantID: "tenant-a", agentID: "agent-a1", slackTeamID: null, channelID: null },
    })).rejects.toMatchObject({ code: "invalid_scope" })
  })
})

describe("list/get and live ownership checks", () => {
  it("lists by tenant and agent, hides revoked rows by default and scopes get", async () => {
    const first = await createTenantKey({ name: "first" }, NOW)
    const agentKey = await createApiKey(db(), creator(tenantScope("tenant-a")), {
      name: "agent", scope: agentScope("tenant-a", "agent-a1"), capabilities: ["usage:read"],
    }, { now: NOW + 1 })
    const revoked = await createTenantKey({ name: "revoked" }, NOW + 2)
    await revokeApiKey(db(), creator(tenantScope("tenant-a")), {
      tenantID: "tenant-a", id: revoked.apiKey.id,
    }, { now: NOW + 3 })
    const other = await createApiKey(db(), creator(tenantScope("tenant-b")), {
      name: "other tenant", scope: tenantScope("tenant-b"), capabilities: ["usage:read"],
    }, { now: NOW + 4 })
    const listed = await listApiKeys(db(), { tenantID: "tenant-a" })
    expect(listed.map(key => key.name)).toEqual(["agent", "first"])
    expect(listed.every(key => key.revokedAt === null)).toBe(true)
    const all = await listApiKeys(db(), { tenantID: "tenant-a", includeRevoked: true })
    expect(all.map(key => key.name)).toEqual(["revoked", "agent", "first"])
    const agentOnly = await listApiKeys(db(), { tenantID: "tenant-a", agentID: "agent-a1" })
    expect(agentOnly.map(key => key.id)).toEqual([agentKey.apiKey.id])
    expect(await getApiKey(db(), "tenant-a", first.apiKey.id)).toMatchObject({ name: "first" })
    expect(await getApiKey(db(), "tenant-b", first.apiKey.id)).toBeNull()
    expect(await getApiKey(db(), "tenant-a", "not-an-id")).toBeNull()
    expect((await getApiKey(db(), "tenant-b", other.apiKey.id))?.name).toBe("other tenant")
    await expect(listApiKeys(db(), { tenantID: "bad/id" })).rejects.toMatchObject({ code: "invalid_scope" })
  })

  it("re-checks tenancy and channel bindings on every authentication", async () => {
    const agentKey = await createApiKey(db(), creator(tenantScope("tenant-a")), {
      name: "agent key", scope: agentScope("tenant-a", "agent-a1"), capabilities: ["conversations:read"],
    }, { now: NOW })
    const channelKey = await createApiKey(db(), creator(tenantScope("tenant-a")), {
      name: "channel key", scope: channelScope("tenant-a", "agent-a1", "TA", "CA1"),
      capabilities: ["conversations:read"],
    }, { now: NOW })
    const tenantKey = await createTenantKey()
    expect((await authenticateApiKey(db(), agentKey.token, { now: NOW + 1 })).ok).toBe(true)
    expect((await authenticateApiKey(db(), channelKey.token, { now: NOW + 1 })).ok).toBe(true)
    await d1().prepare("UPDATE channel_bindings SET agent_id = ?1 WHERE slack_team_id = ?2 AND channel_id = ?3")
      .bind("agent-a2", "TA", "CA1").run()
    expect(await authenticateApiKey(db(), channelKey.token, { now: NOW + 2 })).toEqual({
      ok: false, reason: "ownership_unavailable",
    })
    expect((await authenticateApiKey(db(), agentKey.token, { now: NOW + 2 })).ok).toBe(true)
    await d1().prepare("UPDATE channel_bindings SET agent_id = ?1 WHERE slack_team_id = ?2 AND channel_id = ?3")
      .bind("agent-a1", "TA", "CA1").run()
    await d1().prepare("UPDATE tenants SET slack_team_id = ?1 WHERE id = ?2").bind("TNEW", "tenant-a").run()
    expect(await authenticateApiKey(db(), channelKey.token, { now: NOW + 3 })).toEqual({
      ok: false, reason: "ownership_unavailable",
    })
    await d1().prepare("UPDATE tenants SET slack_team_id = ?1 WHERE id = ?2").bind("TA", "tenant-a").run()
    await d1().prepare("UPDATE agents SET tenant_id = ?1 WHERE id = ?2").bind("tenant-b", "agent-a1").run()
    expect(await authenticateApiKey(db(), agentKey.token, { now: NOW + 4 })).toEqual({
      ok: false, reason: "ownership_unavailable",
    })
    expect((await authenticateApiKey(db(), tenantKey.token, { now: NOW + 4 })).ok).toBe(true)
  })

  it("never caches a positive authentication", async () => {
    const created = await createTenantKey()
    let prepares = 0
    const counting: ApiKeysDatabase = {
      prepare(query: string) {
        prepares++
        return db().prepare(query)
      },
      batch(statements: TenancyBoundStatement[]) {
        return db().batch(statements)
      },
    }
    expect((await authenticateApiKey(counting, created.token, { now: NOW })).ok).toBe(true)
    const afterFirst = prepares
    expect((await authenticateApiKey(counting, created.token, { now: NOW })).ok).toBe(true)
    expect(prepares).toBeGreaterThan(afterFirst)
    await d1().prepare("UPDATE api_keys SET revoked_at = ?1, revoked_by = ?2 WHERE id = ?3")
      .bind(NOW + 1, "operator:db", created.apiKey.id).run()
    expect(await authenticateApiKey(db(), created.token, { now: NOW + 1 })).toEqual({
      ok: false, reason: "revoked",
    })
  })
})

describe("rotation and management authorization", () => {
  it("creates a new token, links rotated_from and revokes the old row atomically", async () => {
    const created = await createTenantKey({ expiresAt: NOW + 10_000 })
    const rotated = await rotateApiKey(
      db(), creator(tenantScope("tenant-a")),
      { tenantID: "tenant-a", id: created.apiKey.id },
      { now: NOW + 1_000 },
    )
    expect(rotated).not.toBeNull()
    if (!rotated) throw new Error("expected rotation")
    expect(rotated.token).not.toBe(created.token)
    expect(rotated.apiKey.id).not.toBe(created.apiKey.id)
    expect(rotated.apiKey).toMatchObject({
      name: created.apiKey.name,
      tenantID: "tenant-a",
      scopeKind: "tenant",
      capabilities: created.apiKey.capabilities,
      expiresAt: NOW + 10_000,
      rotatedFrom: created.apiKey.id,
      createdBy: "operator:test",
      revokedAt: null,
    })
    const old = await getApiKey(db(), "tenant-a", created.apiKey.id)
    expect(old).toMatchObject({ revokedAt: NOW + 1_000, revokedBy: "operator:test" })
    expect(await authenticateApiKey(db(), created.token, { now: NOW + 1_001 })).toEqual({
      ok: false, reason: "revoked",
    })
    expect((await authenticateApiKey(db(), rotated.token, { now: NOW + 1_001 })).ok).toBe(true)
    const rows = await d1().prepare("SELECT id, token_sha256, rotated_from, revoked_at FROM api_keys ORDER BY created_at")
      .all<{ id: string; token_sha256: string; rotated_from: string | null; revoked_at: number | null }>()
    expect(rows.results).toHaveLength(2)
    expect(rows.results[0]).toMatchObject({ id: created.apiKey.id, rotated_from: null, revoked_at: NOW + 1_000 })
    expect(rows.results[1]).toMatchObject({ id: rotated.apiKey.id, rotated_from: created.apiKey.id, revoked_at: null })
    expect(rows.results[1]?.token_sha256).toBe(await sha256Hex(rotated.token))
    expect(JSON.stringify(rows.results)).not.toContain(rotated.token)
  })

  it("preserves expiry by default and clears it when explicitly requested", async () => {
    const created = await createTenantKey({ expiresAt: NOW + 10_000 })
    const cleared = await rotateApiKey(
      db(), creator(tenantScope("tenant-a")),
      { tenantID: "tenant-a", id: created.apiKey.id, expiresAt: null },
      { now: NOW + 1_000 },
    )
    expect(cleared?.apiKey.expiresAt).toBeNull()
    const preserved = await createTenantKey({ name: "expiring", expiresAt: NOW + 10_000 }, NOW + 2_000)
    const rotated = await rotateApiKey(
      db(), creator(tenantScope("tenant-a")),
      { tenantID: "tenant-a", id: preserved.apiKey.id },
      { now: NOW + 3_000 },
    )
    expect(rotated?.apiKey.expiresAt).toBe(NOW + 10_000)
  })

  it("enforces creator scope/capabilities and refuses to rotate revoked keys", async () => {
    const strong = await createApiKey(db(), creator(tenantScope("tenant-a")), {
      name: "strong", scope: agentScope("tenant-a", "agent-a1"),
      capabilities: ["conversations:read", "settings:write", "keys:manage"],
    }, { now: NOW })
    const weakAgent = creator(agentScope("tenant-a", "agent-a1"), ["conversations:read", "keys:manage"])
    await expect(rotateApiKey(
      db(), weakAgent, { tenantID: "tenant-a", id: strong.apiKey.id }, { now: NOW + 1 },
    )).rejects.toMatchObject({ code: "capability_exceeded" })
    const tenantKey = await createTenantKey()
    await expect(rotateApiKey(
      db(), weakAgent, { tenantID: "tenant-a", id: tenantKey.apiKey.id }, { now: NOW + 1 },
    )).rejects.toMatchObject({ code: "scope_exceeded" })
    const allowed = await rotateApiKey(
      db(), creator(tenantScope("tenant-a")), { tenantID: "tenant-a", id: strong.apiKey.id },
      { now: NOW + 2 },
    )
    expect(allowed?.apiKey.id).not.toBe(strong.apiKey.id)
    await expect(rotateApiKey(
      db(), creator(tenantScope("tenant-a")), { tenantID: "tenant-a", id: strong.apiKey.id },
      { now: NOW + 3 },
    )).rejects.toMatchObject({ code: "key_revoked" })
    expect(await rotateApiKey(db(), creator(tenantScope("tenant-a")), {
      tenantID: "tenant-a", id: "0".repeat(24),
    })).toBeNull()
    const count = await d1().prepare("SELECT COUNT(*) AS count FROM api_keys").first<{ count: number }>()
    expect(count?.count).toBe(3)
  })

  it("requires manage capability and scope containment to revoke", async () => {
    const created = await createApiKey(db(), creator(tenantScope("tenant-a")), {
      name: "agent key", scope: agentScope("tenant-a", "agent-a1"),
      capabilities: ["conversations:read", "keys:manage"],
    }, { now: NOW })
    await expect(revokeApiKey(db(), creator(tenantScope("tenant-a"), ["conversations:read"]), {
      tenantID: "tenant-a", id: created.apiKey.id,
    }, { now: NOW + 1 })).rejects.toMatchObject({ code: "missing_capability" })
    await expect(revokeApiKey(db(), creator(tenantScope("tenant-b")), {
      tenantID: "tenant-a", id: created.apiKey.id,
    }, { now: NOW + 1 })).rejects.toMatchObject({ code: "scope_exceeded" })
    const revoked = await revokeApiKey(
      db(), creator(agentScope("tenant-a", "agent-a1"), ["conversations:read", "keys:manage"]),
      { tenantID: "tenant-a", id: created.apiKey.id }, { now: NOW + 2 },
    )
    expect(revoked?.revokedAt).toBe(NOW + 2)
  })
})

describe("last_used_at throttling", () => {
  it("stamps last_used_at at most once per throttle window and ignores failures", async () => {
    const created = await createTenantKey()
    expect((await authenticateApiKey(db(), created.token, { now: NOW + 1 })).ok).toBe(true)
    expect((await getApiKey(db(), "tenant-a", created.apiKey.id))?.lastUsedAt).toBe(NOW + 1)
    expect((await authenticateApiKey(db(), created.token, { now: NOW + 1_000 })).ok).toBe(true)
    expect((await getApiKey(db(), "tenant-a", created.apiKey.id))?.lastUsedAt).toBe(NOW + 1)
    const later = NOW + 1 + API_KEY_LAST_USED_THROTTLE_MS
    expect((await authenticateApiKey(db(), created.token, { now: later })).ok).toBe(true)
    expect((await getApiKey(db(), "tenant-a", created.apiKey.id))?.lastUsedAt).toBe(later)
    const noStamp: ApiKeysDatabase = {
      prepare(query: string) {
        if (query.includes("SET last_used_at")) throw new Error("stamp unavailable")
        return db().prepare(query)
      },
      batch(statements: TenancyBoundStatement[]) {
        return db().batch(statements)
      },
    }
    expect((await authenticateApiKey(noStamp, created.token, { now: later + API_KEY_LAST_USED_THROTTLE_MS })).ok)
      .toBe(true)
  })
})
