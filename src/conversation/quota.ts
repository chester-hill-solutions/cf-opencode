/**
 * Conversation-side quota port. Keeps the Durable Object thin while wiring:
 * - admission preflight before a turn or budget hold exists,
 * - tenant USD hold reserve/release keyed by reservation ID,
 * - quota-aware confirmed stop when a running lease loses headroom,
 * - checkpoint/source storage reservation against tenant bytes/objects,
 * - durable blocked/stopped status and advisory counters.
 */

import type { Env } from "../env"
import { captureStopOwner, finishQuotaStop, pendingQuotaStop, type QuotaStopPorts } from "./quota-stop"
import { renewConversationLease, type LeaseRenewalPorts } from "./lease-renewal"
import { LeaseQuotaRefusedError } from "./lease-state"
import type { ConversationStore } from "../state"
import { parseConversationKey, type AgentRef } from "../tenancy"
import { quotaBlockFromRefusal, type QuotaBlock, type QuotaRefusal } from "../tenancy-quota-contract"
import {
  asQuotaDatabase,
  getQuotaLimitsView,
  preflightQuotaAdmission,
  releaseQuotaStorageObject,
  releaseQuotaUsageHold,
  reserveQuotaStorageWrite,
  reserveQuotaUsageHold,
  revertQuotaStorageWrite,
  type QuotaAdmissionCheck,
  type QuotaLimitsResult,
  type QuotaDatabase,
} from "../tenancy-quota-integration"
import type { BudgetQuotaPort, QuotaBudgetReserveResult } from "./budget-reservations"
import type { QuotaStoragePort, QuotaStorageReservation } from "./quota-types"
export type { QuotaStorageHandle, QuotaStoragePort, QuotaStorageReservation } from "./quota-types"

export interface ConversationQuotaOptions extends QuotaStopPorts {
  env: Env
  store: ConversationStore
}

export class QuotaStopPendingError extends Error {}

export class ConversationQuota {
  readonly budget: BudgetQuotaPort
  readonly storage: QuotaStoragePort

  constructor(private readonly options: ConversationQuotaOptions) {
    this.budget = {
      reserve: (reservationID, amountUSD) => this.reserveUsage(reservationID, amountUSD),
      release: (reservationID) => this.releaseUsage(reservationID),
    }
    this.storage = {
      reserve: (objectKey, bytes) => this.reserveStorage(objectKey, bytes),
      revert: async (objectKey, handle) => {
        const identity = this.identity()
        const db = this.db()
        if (!identity || !db || !handle) return
        await revertQuotaStorageWrite(db, {
          tenantID: identity.tenantID, agentID: identity.agentID, objectKey, previous: handle.previous,
        }).catch(() => undefined)
      },
      release: async (objectKey) => {
        const db = this.db()
        if (!db) return
        await releaseQuotaStorageObject(db, objectKey).catch(() => undefined)
      },
    }
  }

  agent(): AgentRef | undefined {
    return parseConversationKey(this.options.key())
  }

  private identity(): AgentRef | undefined {
    return this.agent()
  }

  private db(): QuotaDatabase | undefined {
    return asQuotaDatabase(this.options.env.TENANCY)
  }

  private async bump(kind: "rejected" | "blocked" | "stopped" | "storage_rejected", refusal: QuotaRefusal): Promise<void> {
    await Promise.allSettled([
      this.options.count(`quota.${kind}`),
      this.options.count(`quota.${kind}.${refusal.quota.limit}`),
    ])
  }

  async recordBlocked(refusal: QuotaRefusal, state: "blocked" | "stopped" = "blocked"): Promise<QuotaBlock> {
    const block = quotaBlockFromRefusal(refusal, state)
    await this.options.store.patch({ blocked: block }).catch(() => undefined)
    return block
  }

  private connection(): { agent: AgentRef; db: QuotaDatabase } | "legacy" | "unavailable" {
    const agent = this.identity()
    if (!agent) return "legacy"
    const db = this.db()
    return db ? { agent, db } : "unavailable"
  }

  async preflight(): Promise<QuotaAdmissionCheck | { kind: "skipped" }> {
    const connection = this.connection()
    if (connection === "legacy") return { kind: "skipped" }
    if (connection === "unavailable") return { kind: "unavailable", reason: "TENANCY binding is missing" }
    const result = await preflightQuotaAdmission(connection.db, {
      tenantID: connection.agent.tenantID, agentID: connection.agent.agentID, requestedUSD: 0.1,
    })
    if (result.kind === "refused") {
      await this.recordBlocked(result.refusal, "blocked")
      await this.bump("rejected", result.refusal)
    } else if (result.kind === "unavailable") {
      await this.options.count("quota.unavailable").catch(() => undefined)
    }
    return result
  }

  private async reserveUsage(reservationID: string, amountUSD: number): Promise<QuotaBudgetReserveResult> {
    const agent = this.identity()
    if (!agent) return { kind: "allowed" }
    const db = this.db()
    if (!db) return { kind: "unavailable", message: "TENANCY binding is missing" }
    const result = await reserveQuotaUsageHold(db, {
      holdID: reservationID, tenantID: agent.tenantID, agentID: agent.agentID, amountUSD,
    })
    if (result.kind === "refused") {
      await this.recordBlocked(result.refusal, "blocked")
      await this.bump("rejected", result.refusal)
      return { kind: "refused", refusal: result.refusal }
    }
    if (result.kind === "unavailable") return { kind: "unavailable", message: result.reason }
    return { kind: "allowed" }
  }

  private async releaseUsage(reservationID: string): Promise<void> {
    const agent = this.identity()
    const db = this.db()
    if (!agent || !db) return
    await releaseQuotaUsageHold(db, {
      holdID: reservationID, tenantID: agent.tenantID, agentID: agent.agentID,
    }).catch(() => undefined)
  }

  async limits(): Promise<QuotaLimitsResult> {
    const connection = this.connection()
    if (connection === "legacy") return { kind: "unconfigured", reason: "legacy conversation has no tenant identity" }
    if (connection === "unavailable") return { kind: "unavailable", reason: "TENANCY binding is missing" }
    return getQuotaLimitsView(connection.db, {
      tenantID: connection.agent.tenantID, agentID: connection.agent.agentID,
    })
  }

  private async reserveStorage(objectKey: string, bytes: number): Promise<QuotaStorageReservation> {
    const connection = this.connection()
    if (connection === "legacy") return { kind: "skipped" }
    if (connection === "unavailable") return { kind: "unavailable", reason: "TENANCY binding is missing" }
    const result = await reserveQuotaStorageWrite(connection.db, {
      tenantID: connection.agent.tenantID, agentID: connection.agent.agentID, objectKey, bytes,
    })
    if (result.kind === "refused") {
      await this.recordBlocked(result.refusal, "blocked")
      await this.bump("storage_rejected", result.refusal)
      return { kind: "refused", refusal: result.refusal }
    }
    if (result.kind === "unavailable") return { kind: "unavailable", reason: result.reason }
    if (result.kind === "skipped") return { kind: "skipped" }
    return {
      kind: "allowed",
      handle: {
        inserted: result.inserted,
        ...(result.previous ? { previous: result.previous } : {}),
      },
    }
  }

  pendingStop() {
    return pendingQuotaStop(this.options)
  }

  async assertAvailable() {
    if (await this.pendingStop()) throw new QuotaStopPendingError("Quota stop confirmation is pending. Retry after the lease check.")
  }

  /** Capture the owner before asking Settings. A stale denial does not authorize a replacement stop. */
  async renewLease(ports: LeaseRenewalPorts, reason?: string) {
    const owner = await captureStopOwner(this.options, true)
    if (owner.pending) {
      // Handoff only re-arms this claim if no newer lease wake has replaced it.
      if (await finishQuotaStop(this.options, owner)) return undefined
      return { rescheduleAt: Date.now() + 30_000 }
    }
    try {
      return await renewConversationLease(ports, reason)
    } catch (error) {
      if (!(error instanceof LeaseQuotaRefusedError)) throw error
      await this.stopLeaseForQuota(error.refusal, owner)
      return undefined
    }
  }

  async stopLeaseForQuota(refusal: QuotaRefusal, owner?: Awaited<ReturnType<typeof captureStopOwner>>): Promise<void> {
    await finishQuotaStop(this.options, owner ?? await captureStopOwner(this.options, false), refusal)
  }
}
