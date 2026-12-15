import { traceId, withSpan } from "../telemetry"
import { emitConversationTelemetry, type ConversationTelemetryEventName, type ConversationTelemetryResult } from "./telemetry"
import { isConversationLeaseRecord, type ConversationLeaseRecord } from "./lease-state"
import { QUOTA_LIMITS, QUOTA_SCOPES, type QuotaRefusal } from "../tenancy-quota-contract"
export type { ConversationLeaseRecord } from "./lease-state"

const LEASE_TTL_MS = 10 * 60_000
const LEASE_RENEW_MS = LEASE_TTL_MS / 2
const LEASE_RETRY_MS = 30_000

/** A typed quota/capacity refusal from the central lease authority. */
export class LeaseQuotaRefusedError extends Error {
  constructor(readonly refusal: QuotaRefusal) {
    super(refusal.error)
    this.name = "LeaseQuotaRefusedError"
  }
}

const QUOTA_LIMIT_SET: readonly unknown[] = QUOTA_LIMITS
const QUOTA_SCOPE_SET: readonly unknown[] = QUOTA_SCOPES

function parseQuotaScope(quota: Record<string, unknown>): Pick<QuotaRefusal["quota"], "limit" | "scope"> | undefined {
  if (!QUOTA_LIMIT_SET.includes(quota.limit)) return undefined
  if (!QUOTA_SCOPE_SET.includes(quota.scope)) return undefined
  return {
    limit: quota.limit as QuotaRefusal["quota"]["limit"],
    scope: quota.scope as QuotaRefusal["quota"]["scope"],
  }
}

function parseQuotaExtras(quota: Record<string, unknown>): Partial<Pick<QuotaRefusal["quota"], "retryAt" | "metric">> {
  const retryAt = typeof quota.retryAt === "string" ? { retryAt: quota.retryAt } : {}
  const metric: { metric?: "bytes" | "objects" } = quota.metric === "bytes" || quota.metric === "objects"
    ? { metric: quota.metric } : {}
  return { ...retryAt, ...metric }
}

function parseQuotaDetail(value: unknown): QuotaRefusal["quota"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const quota = value as Record<string, unknown>
  const identity = parseQuotaScope(quota)
  const { used, max } = quota
  if (!identity || typeof used !== "number" || !Number.isFinite(used) || typeof max !== "number" || !Number.isFinite(max)) return undefined
  return { ...identity, used, max, ...parseQuotaExtras(quota) }
}

function parseQuotaRefusal(value: unknown): QuotaRefusal | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  if (body.code !== "quota_exceeded") return undefined
  const quota = parseQuotaDetail(body.quota)
  if (!quota) return undefined
  return {
    ok: false,
    code: "quota_exceeded",
    error: typeof body.error === "string" ? body.error : `quota exceeded: ${quota.limit}`,
    quota,
  }
}

export interface LeaseSettingsPort {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface ConversationLeaseOptions {
  storage: DurableObjectStorage
  settings(): LeaseSettingsPort
  identity: {
    id: string
    enabled(): boolean
    confirmedStopped(): boolean
  }
  jobs: {
    schedule(at: number, reason: string): Promise<void>
    cancel(): Promise<void>
  }
  count?(name: "capacity.rejected"): Promise<void>
}

/** Conversation-side intent and retry layer; Settings remains lease authority. */
export class ConversationLease {
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: ConversationLeaseOptions) {}

  private emitTelemetry(
    event: Extract<ConversationTelemetryEventName, `lease.${string}`>,
    result: ConversationTelemetryResult,
    reasonCode?: string,
  ): void {
    emitConversationTelemetry({
      event,
      conversationID: this.options.identity.id,
      result,
      ...(reasonCode ? { reasonCode } : {}),
    }, undefined, traceId)
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  async status(): Promise<ConversationLeaseRecord | undefined> {
    const value = await this.options.storage.get<unknown>("containerLease")
    if (value === undefined) return undefined
    if (!isConversationLeaseRecord(value)) throw new Error("container lease state is unreadable")
    return value
  }

  ensureHeld(): Promise<void> {
    return this.serialize(async () => {
      const record = await this.status()
      const enabled = this.options.identity.enabled()
      if (!enabled && !record) return
      if (!enabled && record?.desired === "released") {
        if (this.options.identity.confirmedStopped()) await this.releasePending(record)
        return
      }
      if (record?.desired === "released") {
        if (!(await this.releasePending(record))) throw new Error("container lease authority unavailable")
        if (!enabled) return
      }
      const current = await this.status()
      if (current?.desired === "held" && current.status === "acknowledged" &&
        current.acknowledgedUntil !== undefined && current.acknowledgedUntil > Date.now()) return
      await this.acquire("ensureHeld")
    })
  }

  renew(): Promise<void> {
    return this.serialize(async () => {
      const record = await this.status()
      if (!record) return
      if (record.desired === "released") {
        if (!this.options.identity.confirmedStopped()) {
          await this.persistIntent({ ...record, status: "pending", errorCode: "stopped_unconfirmed" }, "lease-release-retry")
          this.emitTelemetry("lease.failed", "failed", "stopped_unconfirmed")
          return
        }
        await this.releasePending(record)
        return
      }
      await this.acquire("renew")
    })
  }

  releaseAfterStop(): Promise<boolean> {
    return this.serialize(async () => {
      const existing = await this.status()
      if (!this.options.identity.enabled() && !existing) return true
      if (!this.options.identity.confirmedStopped()) return false
      const record: ConversationLeaseRecord = {
        version: 1,
        desired: "released",
        status: "pending",
        requestStartedAt: Date.now(),
      }
      await this.persistIntent(record, "lease-release-retry")
      return this.releasePending(record)
    })
  }

  /**
   * Release a hold whose container is no longer running. Nothing can be using
   * the slot, so no stop acknowledgement is required, and a lease that outlived
   * its runtime must never keep renewing against the harness-wide cap.
   */
  releaseUnused(): Promise<boolean> {
    return this.serialize(async () => {
      const existing = await this.status()
      if (!existing) return true
      const record: ConversationLeaseRecord = {
        version: 1,
        desired: "released",
        status: "pending",
        requestStartedAt: Date.now(),
      }
      await this.persistIntent(record, "lease-release-retry")
      return this.releasePendingUnchecked(record)
    })
  }

  /** Retry only durable intent; a missing record never reacquires a lease. */
  maintain(): Promise<void> {
    return this.serialize(async () => {
      const record = await this.status()
      if (!record) return
      if (record.desired === "released") {
        if (this.options.identity.confirmedStopped()) await this.releasePending(record)
        else {
          await this.persistIntent({ ...record, status: "pending", errorCode: "stopped_unconfirmed" }, "lease-release-retry")
          this.emitTelemetry("lease.failed", "failed", "stopped_unconfirmed")
        }
        return
      }
      if (record.desired === "held") await this.acquire("maintain")
    })
  }

  private acquire(source: "ensureHeld" | "renew" | "maintain"): Promise<void> {
    return withSpan("conversation.lease.acquire", () => this.acquireOwned(), { conversationID: this.options.identity.id, source })
  }

  private async acquireOwned(): Promise<void> {
    const requestStartedAt = Date.now()
    const pending: ConversationLeaseRecord = {
      version: 1,
      desired: "held",
      status: "pending",
      requestStartedAt,
    }
    await this.persistIntent(pending, "lease-renew-retry")
    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/leases/acquire", {
        method: "POST",
        body: JSON.stringify({ id: this.options.identity.id, ttlMs: LEASE_TTL_MS }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      await this.persistIntent({ ...pending, errorCode: "authority_unavailable" }, "lease-renew-retry")
      this.emitTelemetry("lease.failed", "failed", "authority_unavailable")
      throw new Error("container lease authority unavailable")
    }
    if (response.status === 429) {
      let parsed: unknown
      try { parsed = await response.json() } catch { parsed = undefined }
      const refusal = parseQuotaRefusal(parsed) ?? {
        ok: false as const, code: "quota_exceeded" as const, error: "container capacity reached",
        quota: { limit: "containers" as const, scope: "agent" as const, used: 0, max: 0 },
      }
      await this.persistIntent({ ...pending, errorCode: "capacity" }, "lease-renew-retry")
      try {
        void this.options.count?.("capacity.rejected").catch(() => {})
      } catch {
        // Advisory counters cannot change the authority's rejection.
      }
      this.emitTelemetry("lease.failed", "failed", "capacity")
      throw new LeaseQuotaRefusedError(refusal)
    }
    if (!response.ok || !(await acknowledges(response))) {
      await this.persistIntent({ ...pending, errorCode: "authority_unavailable" }, "lease-renew-retry")
      this.emitTelemetry("lease.failed", "failed", "authority_unavailable")
      throw new Error("container lease authority unavailable")
    }
    await this.persistIntent({
      version: 1,
      desired: "held",
      status: "acknowledged",
      requestStartedAt,
      acknowledgedUntil: requestStartedAt + LEASE_TTL_MS,
    }, "lease-renew", requestStartedAt + LEASE_RENEW_MS)
    this.emitTelemetry("lease.renewed", "renewed", "acquire_or_refresh")
  }

  private async releasePending(record: ConversationLeaseRecord): Promise<boolean> {
    if (!this.options.identity.confirmedStopped()) {
      await this.persistIntent({ ...record, status: "pending", errorCode: "stopped_unconfirmed" }, "lease-release-retry")
      this.emitTelemetry("lease.failed", "failed", "stopped_unconfirmed")
      return false
    }
    return this.releasePendingUnchecked(record)
  }

  /** The Settings release itself; callers decide whether a stop was proven. */
  private async releasePendingUnchecked(record: ConversationLeaseRecord): Promise<boolean> {
    const pending: ConversationLeaseRecord = {
      ...record,
      version: 1,
      desired: "released",
      status: "pending",
      requestStartedAt: record.requestStartedAt || Date.now(),
      errorCode: undefined,
    }
    await this.persistIntent(pending, "lease-release-retry")
    let response: Response
    try {
      response = await this.options.settings().fetch("https://settings/leases/release", {
        method: "POST",
        body: JSON.stringify({ id: this.options.identity.id }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      await this.persistIntent({ ...pending, errorCode: "authority_unavailable" }, "lease-release-retry")
      this.emitTelemetry("lease.failed", "failed", "authority_unavailable")
      return false
    }
    if (!response.ok || !(await acknowledges(response))) {
      await this.persistIntent({ ...pending, errorCode: "authority_unavailable" }, "lease-release-retry")
      this.emitTelemetry("lease.failed", "failed", "authority_unavailable")
      return false
    }
    await this.options.storage.transaction(async (txn) => {
      await txn.delete("containerLease")
      await this.options.jobs.cancel()
    })
    this.emitTelemetry("lease.released", "released")
    return true
  }

  private async persistIntent(
    record: ConversationLeaseRecord,
    reason: string,
    at = Date.now() + LEASE_RETRY_MS,
  ): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
      await txn.put("containerLease", record)
      await this.options.jobs.schedule(at, reason)
    })
  }
}

async function acknowledges(response: Response): Promise<boolean> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return false
  }
  return Boolean(body && typeof body === "object" && !Array.isArray(body) &&
    (body as { ok?: unknown }).ok === true)
}
