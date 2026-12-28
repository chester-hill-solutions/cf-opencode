import { traceId, withSpan } from "../telemetry"
import { emitConversationTelemetry, type ConversationTelemetryEventName, type ConversationTelemetryResult } from "./telemetry"
import { conversationLeaseBackend as backend } from "../blood/api-conversation-lease"
import type {
  ConversationLeaseAcquireSource,
  ConversationLeaseEffectJson,
  ConversationLeasePersistEffectJson,
  ConversationLeaseRecordJson,
  ConversationLeaseReleaseUncheckedJson,
} from "../blood/api-conversation-lease"
import { LeaseQuotaRefusedError, type ConversationLeaseRecord } from "./lease-state"
import { QUOTA_LIMITS, QUOTA_SCOPES, type QuotaRefusal } from "../tenancy-quota-contract"
export { LeaseQuotaRefusedError } from "./lease-state"
export type { ConversationLeaseRecord } from "./lease-state"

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

const { key: LEASE_KEY } = backend.conversationLeaseConstants()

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
    const value = await this.options.storage.get<unknown>(LEASE_KEY)
    const plan = backend.conversationLeaseStatus({ present: value !== undefined, value: value ?? null })
    if (plan.kind === "absent") return undefined
    if (plan.kind === "ok") return value as ConversationLeaseRecord
    throw new Error(plan.error)
  }

  ensureHeld(): Promise<void> {
    return this.serialize(async () => {
      const record = await this.status()
      const enabled = this.options.identity.enabled()
      const plan = backend.conversationLeaseEnsureHeld({ record: record ?? null, enabled })
      if (plan.action === "return") return
      if (plan.action === "release-disabled") {
        const confirmed = this.options.identity.confirmedStopped()
        const gate = backend.conversationLeaseDisabledRelease({ record: plan.record, confirmedStopped: confirmed })
        if (gate.action === "release") await this.releasePending(plan.record)
        return
      }
      if (plan.action === "release-enabled") {
        if (!(await this.releasePending(plan.record))) throw new Error(plan.failureError)
      }
      const current = await this.status()
      const currentPlan = backend.conversationLeaseCurrent({ current: current ?? null })
      if (currentPlan.action === "expiry") {
        const expiry = backend.conversationLeaseExpiry({ acknowledgedUntil: currentPlan.acknowledgedUntil, now: Date.now() })
        if (expiry.action === "return") return
        await this.acquire(expiry.source)
        return
      }
      await this.acquire(currentPlan.source)
    })
  }

  renew(): Promise<void> {
    return this.serialize(() => this.renewOrMaintain("renew"))
  }

  releaseAfterStop(): Promise<boolean> {
    return this.serialize(async () => {
      const existing = await this.status()
      const enabled = this.options.identity.enabled()
      const gate = backend.conversationLeaseStopGate({ existing: existing ?? null, enabled })
      if (gate.action === "return") return gate.result
      const decision = backend.conversationLeaseStopDecision({
        confirmedStopped: this.options.identity.confirmedStopped(),
      })
      if (decision.action === "return") return decision.result
      const start = backend.conversationLeaseReleaseStart({ now: Date.now() })
      await this.applyEffects(start.effects)
      return this.releasePending(start.record)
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
      const gate = backend.conversationLeaseReleaseUnusedGate({ existing: existing ?? null })
      if (gate.action === "return") return gate.result
      const start = backend.conversationLeaseReleaseStart({ now: Date.now() })
      await this.applyEffects(start.effects)
      return this.releasePendingUnchecked(start.record)
    })
  }

  /** Retry only durable intent; a missing record never reacquires a lease. */
  maintain(): Promise<void> {
    return this.serialize(() => this.renewOrMaintain("maintain"))
  }

  private async renewOrMaintain(kind: "renew" | "maintain"): Promise<void> {
    const record = await this.status()
    const plan = kind === "renew"
      ? backend.conversationLeaseRenew({ record: record ?? null })
      : backend.conversationLeaseMaintain({ record: record ?? null })
    if (plan.action === "return") return
    if (plan.action === "released") {
      await this.handleReleased(plan.record)
      return
    }
    await this.acquire(plan.source)
  }

  private acquire(source: ConversationLeaseAcquireSource): Promise<void> {
    return withSpan("conversation.lease.acquire", () => this.acquireOwned(), { conversationID: this.options.identity.id, source })
  }

  private async acquireOwned(): Promise<void> {
    const start = backend.conversationLeaseAcquireStart({ id: this.options.identity.id, now: Date.now() })
    const pending = start.record
    await this.applyEffects(start.effects)
    let response: Response
    try {
      response = await this.options.settings().fetch(start.request.url, {
        method: start.request.method,
        body: JSON.stringify(start.request.body),
        signal: AbortSignal.timeout(start.request.timeoutMs),
      })
    } catch {
      const outcome = backend.conversationLeaseAcquireOutcome({ pending, status: 0, ok: false, ack: false })
      await this.applyEffects(outcome.effects)
      return
    }
    const ok = response.ok
    const ack = ok ? await this.acknowledges(response) : false
    const outcome = backend.conversationLeaseAcquireOutcome({ pending, status: response.status, ok, ack })
    if (outcome.action === "capacity") {
      let parsed: unknown
      try { parsed = await response.json() } catch { parsed = undefined }
      const refusal = parseQuotaRefusal(parsed) ?? {
        ok: false as const, code: "quota_exceeded" as const, error: "container capacity reached",
        quota: { limit: "containers" as const, scope: "agent" as const, used: 0, max: 0 },
      }
      await this.applyEffects(outcome.effects, refusal)
      return
    }
    await this.applyEffects(outcome.effects)
  }

  private async handleReleased(record: ConversationLeaseRecord): Promise<void> {
    const branch = backend.conversationLeaseReleasedBranch({
      record,
      confirmedStopped: this.options.identity.confirmedStopped(),
    })
    if (branch.action === "stopped-unconfirmed") {
      await this.applyEffects(branch.effects)
      return
    }
    await this.releasePending(record)
  }

  private async releasePending(record: ConversationLeaseRecord): Promise<boolean> {
    const plan = backend.conversationLeaseReleasePending({
      record,
      confirmedStopped: this.options.identity.confirmedStopped(),
    })
    if (plan.action === "stopped-unconfirmed") {
      await this.applyEffects(plan.effects)
      return plan.result
    }
    return this.releasePendingUnchecked(record)
  }

  /** The Settings release itself; callers decide whether a stop was proven. */
  private async releasePendingUnchecked(record: ConversationLeaseRecord): Promise<boolean> {
    const plan = this.releaseUncheckedPlan(record)
    const pending = plan.record
    await this.applyEffects(plan.effects)
    let response: Response
    try {
      response = await this.options.settings().fetch(plan.request.url, {
        method: plan.request.method,
        body: JSON.stringify(plan.request.body),
        signal: AbortSignal.timeout(plan.request.timeoutMs),
      })
    } catch {
      const outcome = backend.conversationLeaseReleaseOutcome({ pending, ok: false, ack: false })
      await this.applyEffects(outcome.effects)
      return outcome.result
    }
    const ok = response.ok
    const ack = ok ? await this.acknowledges(response) : false
    const outcome = backend.conversationLeaseReleaseOutcome({ pending, ok, ack })
    await this.applyEffects(outcome.effects)
    return outcome.result
  }

  private releaseUncheckedPlan(record: ConversationLeaseRecord): Exclude<ConversationLeaseReleaseUncheckedJson, { action: "need-clock" }> {
    const id = this.options.identity.id
    const first = backend.conversationLeaseReleaseUnchecked({ record, id })
    if (first.action !== "need-clock") return first
    const clocked = backend.conversationLeaseReleaseUnchecked({ record, id, now: Date.now() })
    if (clocked.action === "need-clock") throw new Error("conversation lease release plan requires a clock")
    return clocked
  }

  private async acknowledges(response: Response): Promise<boolean> {
    let parsed = false
    let body: unknown = null
    try {
      body = await response.json()
      parsed = true
    } catch {
      // An unreadable acknowledgement is a failed acknowledgement.
    }
    return backend.conversationLeaseAcknowledges({ parsed, body: parsed ? body : null })
  }

  private applyEffects(effects: readonly ConversationLeaseEffectJson[], refusal?: QuotaRefusal): Promise<void> {
    return effects.reduce(
      (previous, effect) => previous.then(() => this.applyEffect(effect, refusal)),
      Promise.resolve(),
    )
  }

  private async applyEffect(effect: ConversationLeaseEffectJson, refusal?: QuotaRefusal): Promise<void> {
    if (effect.kind === "persist") await this.persistEffect(effect)
    else if (effect.kind === "clear") {
      await this.options.storage.transaction(async (txn) => {
        await txn.delete(LEASE_KEY)
        await this.options.jobs.cancel()
      })
    } else if (effect.kind === "count") {
      try {
        void this.options.count?.(effect.name).catch(() => {})
      } catch {
        // Advisory counters cannot change the authority's rejection.
      }
    } else if (effect.kind === "telemetry") {
      if (effect.event === "lease.renewed") this.emitTelemetry("lease.renewed", effect.result, effect.reasonCode)
      else if (effect.event === "lease.failed") this.emitTelemetry("lease.failed", effect.result, effect.reasonCode)
      else this.emitTelemetry("lease.released", effect.result, effect.reasonCode)
    } else {
      if (refusal) throw new LeaseQuotaRefusedError(refusal)
      throw new Error(effect.message)
    }
  }

  private async persistEffect(effect: ConversationLeasePersistEffectJson): Promise<void> {
    const at = "at" in effect ? effect.at : Date.now() + effect.delayMs
    const record: ConversationLeaseRecordJson = effect.record
    await this.options.storage.transaction(async (txn) => {
      await txn.put(LEASE_KEY, record)
      await this.options.jobs.schedule(at, effect.reason)
    })
  }
}
