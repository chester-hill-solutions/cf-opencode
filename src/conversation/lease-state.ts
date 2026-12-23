/** Durable conversation-side lease intent. The record check runs in blood/backend/lease_state.blood. */
import { backend } from "../blood/backend"

export interface ConversationLeaseRecord {
  version: 1
  desired: "held" | "released"
  status: "pending" | "acknowledged"
  requestStartedAt: number
  acknowledgedUntil?: number
  errorCode?: "capacity" | "authority_unavailable" | "stopped_unconfirmed"
}

export function isConversationLeaseRecord(value: unknown): value is ConversationLeaseRecord {
  return backend.isConversationLeaseRecord(value)
}
