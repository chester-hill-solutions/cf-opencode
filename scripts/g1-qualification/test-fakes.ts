import { randomBytes } from "node:crypto"
import type { D1BoundStatementLike, D1Like, D1StatementLike } from "./d1"

export interface FakeAccountPolicy { maxContainers: number; updatedAt: number }
export interface FakeTenantPolicy {
  tenantID: string
  maxContainers: number
  containerMinutesDaily: number | null
  storageBytes: number | null
  storageObjects: number | null
  usageUSDaily: number | null
  updatedAt: number
}
export interface FakeAgentPolicy { agentID: string; tenantID: string; maxContainers: number; updatedAt: number }
export interface FakeLeaseRow {
  lease_id: string
  tenant_id: string
  agent_id: string
  acquired_at: number
  renewed_at: number
  expires_at: number
  metered_until: number
}
export interface FakeStorageObject {
  object_key: string
  tenant_id: string
  agent_id: string
  bytes: number
  updated_at: number
}
export interface FakeUsageDay {
  tenant_id: string
  day: string
  actual_usd: number
  unknown: boolean
  unknown_sources: string | null
}
export interface FakeUsageHold {
  hold_id: string
  tenant_id: string
  agent_id: string
  amount_usd: number
}
export interface FakeMinuteInterval {
  tenant_id: string
  started_at: number
  ended_at: number
}

/** In-memory D1 subset for seed, quota policy and cleanup state tests. */
export class FakeD1 implements D1Like {
  account: FakeAccountPolicy | undefined
  readonly tenants = new Map<string, FakeTenantPolicy>()
  readonly agents = new Map<string, FakeAgentPolicy>()
  leases: FakeLeaseRow[] = []
  storageObjects = new Map<string, FakeStorageObject>()
  usageDays = new Map<string, FakeUsageDay>()
  usageHolds = new Map<string, FakeUsageHold>()
  minuteIntervals: FakeMinuteInterval[] = []
  migrations: string[] = []
  tables = new Set<string>(["tenants", "agents", "channel_bindings", "api_keys", "quota_leases"])
  readonly statements: Array<{ sql: string; values: unknown[] }> = []
  failOn: ((sql: string) => boolean) | undefined

  prepare(sql: string): D1StatementLike {
    return { bind: (...values: unknown[]): D1BoundStatementLike => this.bound(sql, values) }
  }

  private checkFailure(sql: string): void {
    if (this.failOn?.(sql)) throw new Error("D1 timeout")
  }

  private nullableNumber(value: unknown): number | null {
    return typeof value === "number" ? value : null
  }

  private applyPolicyWrite(sql: string, values: unknown[]): boolean {
    if (sql.includes("INSERT INTO account_quota_policies")) {
      this.account = { maxContainers: Number(values[0]), updatedAt: Number(values[1]) }
      return true
    }
    if (sql.includes("INSERT INTO tenant_quota_policies")) {
      const tenantID = String(values[0])
      this.tenants.set(tenantID, {
        tenantID, maxContainers: Number(values[1]),
        containerMinutesDaily: this.nullableNumber(values[2]),
        storageBytes: this.nullableNumber(values[3]),
        storageObjects: this.nullableNumber(values[4]),
        usageUSDaily: this.nullableNumber(values[5]),
        updatedAt: Number(values[6]),
      })
      return true
    }
    if (sql.includes("INSERT INTO agent_quota_policies")) {
      const agentID = String(values[0])
      this.agents.set(agentID, {
        agentID, tenantID: String(values[1]), maxContainers: Number(values[2]), updatedAt: Number(values[3]),
      })
      return true
    }
    return false
  }

  private applyLeaseWrite(sql: string, values: unknown[]): boolean {
    if (!sql.includes("INSERT INTO quota_leases")) return false
    const now = Number(values[3])
    this.leases.push({
      lease_id: String(values[0]), tenant_id: String(values[1]), agent_id: String(values[2]),
      acquired_at: now, renewed_at: now, expires_at: Number(values[4]), metered_until: now,
    })
    return true
  }

  private applyDeleteWrite(sql: string): void {
    if (sql.includes("DELETE FROM account_quota_policies")) this.account = undefined
    if (sql.includes("DELETE FROM tenant_quota_policies")) this.tenants.clear()
    if (sql.includes("DELETE FROM agent_quota_policies")) this.agents.clear()
    if (sql.includes("DELETE FROM quota_leases")) this.leases = []
    if (sql.includes("DELETE FROM quota_storage_objects")) this.storageObjects.clear()
    if (sql.includes("DELETE FROM quota_usage_holds")) this.usageHolds.clear()
    if (sql.includes("DELETE FROM quota_usage_daily")) this.usageDays.clear()
    if (sql.includes("DELETE FROM container_minute_intervals")) this.minuteIntervals = []
  }

  private applyIntegrationWrite(sql: string, values: unknown[]): boolean {
    if (sql.includes("INSERT INTO quota_usage_daily")) {
      const tenantID = String(values[0])
      const day = String(values[2])
      this.usageDays.set(tenantID + "|" + day, {
        tenant_id: tenantID, day, actual_usd: Number(values[3]),
        unknown: Number(values[4]) === 1, unknown_sources: typeof values[5] === "string" ? values[5] : null,
      })
      return true
    }
    if (sql.includes("INSERT INTO container_minute_intervals")) {
      this.minuteIntervals.push({
        tenant_id: String(values[2]), started_at: Number(values[4]), ended_at: Number(values[5]),
      })
      return true
    }
    if (sql.includes("INSERT INTO quota_usage_holds")) {
      const holdID = String(values[0])
      this.usageHolds.set(holdID, {
        hold_id: holdID, tenant_id: String(values[1]), agent_id: String(values[2]), amount_usd: Number(values[4]),
      })
      return true
    }
    if (sql.includes("INSERT INTO quota_storage_objects")) {
      const objectKey = String(values[0])
      this.storageObjects.set(objectKey, {
        object_key: objectKey, tenant_id: String(values[1]), agent_id: String(values[2]),
        bytes: Number(values[3]), updated_at: Number(values[4]),
      })
      return true
    }
    return false
  }

  private applyWrite(sql: string, values: unknown[]): void {
    if (this.applyPolicyWrite(sql, values)) return
    if (this.applyLeaseWrite(sql, values)) return
    if (this.applyIntegrationWrite(sql, values)) return
    this.applyDeleteWrite(sql)
  }

  private query(sql: string, values: unknown[]): unknown[] {
    if (sql.includes("SELECT name FROM d1_migrations")) return this.migrations.map(name => ({ name }))
    if (sql.includes("SELECT name FROM sqlite_master")) {
      const table = String(values[0])
      return this.tables.has(table) ? [{ name: table }] : []
    }
    if (sql.includes("SELECT lease_id")) {
      const now = Date.now()
      const tenantID = typeof values[0] === "string" ? values[0] : undefined
      const agentID = typeof values[1] === "string" ? values[1] : undefined
      return this.leases.filter(lease => lease.expires_at > now &&
        (tenantID === undefined || lease.tenant_id === tenantID) &&
        (agentID === undefined || lease.agent_id === agentID))
    }
    return []
  }

  private bound(sql: string, values: unknown[]): D1BoundStatementLike {
    return {
      run: async () => {
        this.statements.push({ sql, values })
        this.checkFailure(sql)
        this.applyWrite(sql, values)
        return { meta: { changes: 1 } }
      },
      all: async <T>() => {
        this.statements.push({ sql, values })
        this.checkFailure(sql)
        return { results: this.query(sql, values) as T[] }
      },
      first: async <T>() => {
        this.statements.push({ sql, values })
        this.checkFailure(sql)
        return (this.query(sql, values)[0] as T | undefined) ?? null
      },
    }
  }

  activeLeases(now = Date.now()): FakeLeaseRow[] {
    return this.leases.filter(lease => lease.expires_at > now)
  }

  removeLease(leaseID: string): void {
    this.leases = this.leases.filter(lease => lease.lease_id !== leaseID)
  }
}

/** In-memory R2 bucket presence fake for cleanup/absence verification. */
export class FakeR2 {
  readonly buckets = new Map<string, Set<string>>()
  readonly deleted: string[] = []
  failDelete: string | undefined

  create(name: string, objects: string[] = []): void {
    this.buckets.set(name, new Set(objects))
  }

  async deleteBucket(name: string): Promise<void> {
    if (this.failDelete === name) throw new Error("bucket delete failed")
    this.buckets.delete(name)
    this.deleted.push(name)
  }

  exists(name: string): boolean {
    return this.buckets.has(name)
  }
}

/** Fake webhook sink that records deliveries and enforces a synthetic signature header. */
export class FakeWebhook {
  readonly deliveries: Array<{ signature: string | null; payload: unknown }> = []
  readonly signature = "sha256=" + "a".repeat(64)

  receive(request: Request, payload: unknown): Response {
    const signature = request.headers.get("x-g1q-signature")
    this.deliveries.push({ signature, payload })
    if (signature !== this.signature) return Response.json({ error: "invalid_signature" }, { status: 401 })
    return Response.json({ ok: true }, { status: 202 })
  }
}

function pick<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value
}

export function fixturePolicy(overrides?: Partial<FakeTenantPolicy> & { tenantID: string }): FakeTenantPolicy {
  return {
    tenantID: pick(overrides?.tenantID, "g1a"),
    maxContainers: pick(overrides?.maxContainers, 2),
    containerMinutesDaily: pick(overrides?.containerMinutesDaily, null),
    storageBytes: pick(overrides?.storageBytes, null),
    storageObjects: pick(overrides?.storageObjects, null),
    usageUSDaily: pick(overrides?.usageUSDaily, null),
    updatedAt: pick(overrides?.updatedAt, Date.now()),
  }
}

export function tokenFor(keyID = randomBytes(12).toString("hex")): { keyID: string; token: string } {
  return { keyID, token: `ska_v1_${keyID}_${randomBytes(32).toString("base64url")}` }
}
