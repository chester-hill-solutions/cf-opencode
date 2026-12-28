/** Durable conversation-side lease intent. The record check runs in blood/backend/lease_state.blood. */
import { workBackend as backend } from "../blood/api-work"
import type { QuotaRefusal } from "../tenancy-quota-contract"

export interface ConversationLeaseRecord {
  version: 1
  desired: "held" | "released"
  status: "pending" | "acknowledged"
  requestStartedAt: number
  acknowledgedUntil?: number
  errorCode?: "capacity" | "authority_unavailable" | "stopped_unconfirmed"
}

/** A typed quota/capacity refusal from the central lease authority. */
export class LeaseQuotaRefusedError extends Error {
  constructor(readonly refusal: QuotaRefusal) {
    super(refusal.error)
    this.name = "LeaseQuotaRefusedError"
  }
}

export function isConversationLeaseRecord(value: unknown): value is ConversationLeaseRecord {
  return backend.isConversationLeaseRecord(value)
}
