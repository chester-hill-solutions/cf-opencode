import { randomBytes } from "node:crypto"
import type { D1Like } from "./d1"
import type { HttpClient } from "./http"

export const FULL_CAPABILITIES = [
  "conversations:read",
  "conversations:submit",
  "conversations:control",
  "settings:write",
  "usage:read",
  "keys:manage",
] as const

export interface AgentRef {
  tenantID: string
  agentID: string
}

export interface SeedKey {
  keyID: string
  token: string
  tenantID: string
  agentID: string | null
  scopeKind: "tenant" | "agent" | "channel"
  capabilities: string[]
}

export interface QuotaPolicySeed {
  account?: { maxContainers: number; updatedAt?: number }
  tenants?: Array<{
    tenantID: string
    maxContainers: number
    containerMinutesDaily?: number | null
    storageBytes?: number | null
    storageObjects?: number | null
    usageUSDaily?: number | null
    updatedAt?: number
  }>
  agents?: Array<{ tenantID: string; agentID: string; maxContainers: number; updatedAt?: number }>
}

export class SeedError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = "SeedError"
    this.code = code
  }
}

export function conversationKey(agent: AgentRef, suffix: string): string {
  return `tenant:${agent.tenantID}:agent:${agent.agentID}:${suffix}`
}

export function createUnknownKeyToken(): string {
  const kid = randomBytes(12).toString("hex")
  const secret = randomBytes(32).toString("base64url")
  return `ska_v1_${kid}_${secret}`
}

function expectCreated(status: number, code: string | undefined, allowConflict?: boolean): void {
  if (status === 200 || status === 201) return
  if (allowConflict && status === 409) return
  throw new SeedError(code ?? `seed_http_${status}`)
}

export async function seedTenant(
  client: HttpClient,
  operatorToken: string,
  input: { id: string; slackTeamID: string; name: string },
): Promise<void> {
  const result = await client.post("/api/tenants", input, { token: operatorToken })
  expectCreated(result.status, result.code)
}

export async function seedAgent(
  client: HttpClient,
  operatorToken: string,
  input: { id: string; tenantID: string; name: string },
): Promise<void> {
  const result = await client.post("/api/agents", input, { token: operatorToken })
  expectCreated(result.status, result.code)
}

export async function bindChannel(
  client: HttpClient,
  operatorToken: string,
  input: { agentID: string; channelID: string },
): Promise<void> {
  const result = await client.put(`/api/agents/${encodeURIComponent(input.agentID)}/channels`,
    { channelID: input.channelID }, { token: operatorToken })
  expectCreated(result.status, result.code)
}

function keyView(apiKey: unknown, token: unknown): { keyID: string; tenantID: string; capabilities: string[] } {
  if (typeof token !== "string" || token.length < 20) throw new SeedError("invalid_key_response")
  if (!apiKey || typeof apiKey !== "object" || Array.isArray(apiKey)) throw new SeedError("invalid_key_response")
  const record = apiKey as { id?: unknown; tenantID?: unknown; capabilities?: unknown }
  const validCapabilities = Array.isArray(record.capabilities) && record.capabilities.every(item => typeof item === "string")
  if (typeof record.id !== "string" || typeof record.tenantID !== "string" || !validCapabilities) {
    throw new SeedError("invalid_key_response")
  }
  return { keyID: record.id, tenantID: record.tenantID, capabilities: record.capabilities as string[] }
}

export async function mintKey(
  client: HttpClient,
  operatorToken: string,
  input: {
    tenantID: string
    name: string
    scope: { kind: "tenant" } | { kind: "agent"; agentID: string } | { kind: "channel"; agentID: string; slackTeamID: string; channelID: string }
    capabilities?: readonly string[]
  },
): Promise<SeedKey> {
  const result = await client.post(`/api/tenants/${encodeURIComponent(input.tenantID)}/keys`, {
    name: input.name,
    scope: input.scope,
    capabilities: [...(input.capabilities ?? FULL_CAPABILITIES)],
  }, { token: operatorToken })
  if (result.status !== 201) throw new SeedError(result.code ?? `seed_http_${result.status}`)
  const body = result.json as { apiKey?: unknown; token?: unknown } | undefined
  const view = keyView(body?.apiKey, body?.token)
  const scopeKind = input.scope.kind
  const agentID = "agentID" in input.scope ? input.scope.agentID : null
  return {
    keyID: view.keyID,
    token: body?.token as string,
    tenantID: view.tenantID,
    agentID,
    scopeKind,
    capabilities: view.capabilities,
  }
}

export async function revokeKey(
  client: HttpClient,
  operatorToken: string,
  input: { tenantID: string; keyID: string },
): Promise<void> {
  const result = await client.post(
    `/api/tenants/${encodeURIComponent(input.tenantID)}/keys/${encodeURIComponent(input.keyID)}/revoke`,
    {}, { token: operatorToken },
  )
  if (result.status !== 200) throw new SeedError(result.code ?? `revoke_http_${result.status}`)
}

async function applyAccountPolicy(db: D1Like, account: NonNullable<QuotaPolicySeed["account"]>, now: number): Promise<void> {
  await db.prepare(
    `INSERT INTO account_quota_policies (id, max_containers, updated_at)
     VALUES ('account', ?1, ?2)
     ON CONFLICT(id) DO UPDATE SET max_containers = excluded.max_containers, updated_at = excluded.updated_at`,
  ).bind(account.maxContainers, account.updatedAt ?? now).run()
}

async function applyTenantPolicies(db: D1Like, tenants: NonNullable<QuotaPolicySeed["tenants"]>, now: number): Promise<void> {
  for (const tenant of tenants) {
    await db.prepare(
      `INSERT INTO tenant_quota_policies
         (tenant_id, max_containers, container_minutes_daily, storage_bytes, storage_objects, usage_usd_daily, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(tenant_id) DO UPDATE SET
         max_containers = excluded.max_containers,
         container_minutes_daily = excluded.container_minutes_daily,
         storage_bytes = excluded.storage_bytes,
         storage_objects = excluded.storage_objects,
         usage_usd_daily = excluded.usage_usd_daily,
         updated_at = excluded.updated_at`,
    ).bind(
      tenant.tenantID, tenant.maxContainers, tenant.containerMinutesDaily ?? null,
      tenant.storageBytes ?? null, tenant.storageObjects ?? null, tenant.usageUSDaily ?? null,
      tenant.updatedAt ?? now,
    ).run()
  }
}

async function applyAgentPolicies(db: D1Like, agents: NonNullable<QuotaPolicySeed["agents"]>, now: number): Promise<void> {
  for (const agent of agents) {
    await db.prepare(
      `INSERT INTO agent_quota_policies (agent_id, tenant_id, max_containers, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(agent_id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         max_containers = excluded.max_containers,
         updated_at = excluded.updated_at`,
    ).bind(agent.agentID, agent.tenantID, agent.maxContainers, agent.updatedAt ?? now).run()
  }
}

export async function applyQuotaPolicies(db: D1Like, input: QuotaPolicySeed): Promise<void> {
  const now = Date.now()
  if (input.account) await applyAccountPolicy(db, input.account, now)
  await applyTenantPolicies(db, input.tenants ?? [], now)
  await applyAgentPolicies(db, input.agents ?? [], now)
}

export async function deleteQuotaPolicy(db: D1Like, sql: string, ...values: unknown[]): Promise<void> {
  await db.prepare(sql).bind(...values).run()
}

export async function deleteAccountQuotaPolicy(db: D1Like): Promise<void> {
  await deleteQuotaPolicy(db, "DELETE FROM account_quota_policies WHERE id = 'account'")
}

export async function resetQuotaSeed(db: D1Like): Promise<void> {
  for (const sql of [
    "DELETE FROM quota_storage_objects",
    "DELETE FROM quota_usage_holds",
    "DELETE FROM quota_usage_daily",
    "DELETE FROM container_minute_intervals",
    "DELETE FROM quota_leases",
    "DELETE FROM agent_quota_policies",
    "DELETE FROM tenant_quota_policies",
    "DELETE FROM account_quota_policies",
  ]) await db.prepare(sql).bind().run()
}

export async function insertStagingLease(
  db: D1Like,
  input: { leaseID: string; tenantID: string; agentID: string; now?: number; ttlMs?: number },
): Promise<void> {
  const now = Math.floor(input.now ?? Date.now())
  const ttlMs = Math.max(60_000, Math.floor(input.ttlMs ?? 600_000))
  await db.prepare(
    `INSERT INTO quota_leases (lease_id, tenant_id, agent_id, acquired_at, renewed_at, expires_at, metered_until)
     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?4)`,
  ).bind(input.leaseID, input.tenantID, input.agentID, now, now + ttlMs).run()
}

export interface CoreFixture {
  runID: string
  tenants: { a: { id: string; slackTeamID: string }; b: { id: string; slackTeamID: string } }
  agents: { a1: AgentRef; a2: AgentRef; b1: AgentRef; b2: AgentRef }
  channels: { a1: string; a2: string; b1: string }
  conversations: { a1: string; a2: string; b1: string; b2Missing: string; legacy: string }
  keys: {
    tenantA: SeedKey
    tenantB: SeedKey
    agentA1: SeedKey
    channelA1: SeedKey
    revocableA1: SeedKey
  }
  unknownKeyToken: string
  markers: { a1: string; a2: string; b1: string; b2: string }
  secretScan: { secrets: string[]; markers: string[] }
}

export function baseQuotaPolicySeed(
  tenants: { a: { id: string }; b: { id: string } },
  agents: { a1: AgentRef },
): QuotaPolicySeed {
  return {
    account: { maxContainers: 4 },
    tenants: [
      { tenantID: tenants.a.id, maxContainers: 2, containerMinutesDaily: 120, storageBytes: 1_048_576, storageObjects: 64, usageUSDaily: 1 },
      { tenantID: tenants.b.id, maxContainers: 2, containerMinutesDaily: 120, storageBytes: 1_048_576, storageObjects: 64, usageUSDaily: 1 },
    ],
    agents: [{ tenantID: tenants.a.id, agentID: agents.a1.agentID, maxContainers: 2 }],
  }
}

export async function seedCoreFixture(input: {
  client: HttpClient
  operatorToken: string
  db: D1Like
  runID: string
}): Promise<CoreFixture> {
  const { client, operatorToken, db, runID } = input
  const tenantA = "g1a"
  const tenantB = "g1b"
  const agents = {
    a1: { tenantID: tenantA, agentID: "a1" },
    a2: { tenantID: tenantA, agentID: "a2" },
    b1: { tenantID: tenantB, agentID: "b1" },
    b2: { tenantID: tenantB, agentID: "b2" },
  } as const
  const channels = { a1: "CG1A1", a2: "CG1A2", b1: "CG1B1" }
  await seedTenant(client, operatorToken, { id: tenantA, slackTeamID: "TG1A", name: "G1 Synthetic A" })
  await seedTenant(client, operatorToken, { id: tenantB, slackTeamID: "TG1B", name: "G1 Synthetic B" })
  for (const [index, agent] of Object.values(agents).entries()) {
    await seedAgent(client, operatorToken, {
      id: agent.agentID, tenantID: agent.tenantID,
      name: `G1 Synthetic ${agent.tenantID}/${agent.agentID} ${index}`,
    })
  }
  await bindChannel(client, operatorToken, { agentID: agents.a1.agentID, channelID: channels.a1 })
  await bindChannel(client, operatorToken, { agentID: agents.a2.agentID, channelID: channels.a2 })
  await bindChannel(client, operatorToken, { agentID: agents.b1.agentID, channelID: channels.b1 })
  const keys = {
    tenantA: await mintKey(client, operatorToken, { tenantID: tenantA, name: "g1q tenant a", scope: { kind: "tenant" } }),
    tenantB: await mintKey(client, operatorToken, { tenantID: tenantB, name: "g1q tenant b", scope: { kind: "tenant" } }),
    agentA1: await mintKey(client, operatorToken, {
      tenantID: tenantA, name: "g1q agent a1", scope: { kind: "agent", agentID: agents.a1.agentID },
    }),
    channelA1: await mintKey(client, operatorToken, {
      tenantID: tenantA, name: "g1q channel a1",
      scope: { kind: "channel", agentID: agents.a1.agentID, slackTeamID: "TG1A", channelID: channels.a1 },
    }),
    revocableA1: await mintKey(client, operatorToken, {
      tenantID: tenantA, name: "g1q revocable a1", scope: { kind: "agent", agentID: agents.a1.agentID },
    }),
  }
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, baseQuotaPolicySeed({ a: { id: tenantA }, b: { id: tenantB } }, { a1: agents.a1 }))
  const unknownKeyToken = createUnknownKeyToken()
  const markers = {
    a1: `G1Q_${runID}_A1`,
    a2: `G1Q_${runID}_A2`,
    b1: `G1Q_${runID}_B1`,
    b2: `G1Q_${runID}_B2`,
  }
  const secretList = Object.values(keys).map(key => key.token)
  return {
    runID,
    tenants: { a: { id: tenantA, slackTeamID: "TG1A" }, b: { id: tenantB, slackTeamID: "TG1B" } },
    agents,
    channels,
    conversations: {
      a1: conversationKey(agents.a1, `${channels.a1}:g1q`),
      a2: conversationKey(agents.a2, `${channels.a2}:g1q`),
      b1: conversationKey(agents.b1, `${channels.b1}:g1q`),
      b2Missing: conversationKey(agents.b2, `${channels.b1}:missing`),
      legacy: "CISOA1:legacy",
    },
    keys,
    unknownKeyToken,
    markers,
    secretScan: { secrets: [...secretList, unknownKeyToken], markers: Object.values(markers) },
  }
}
