import { z } from "zod"
import type { QuotaDatabase, QuotaRefusal } from "../src/tenancy-quota"

const timestamp = z.int().nonnegative()
const owner = z.string().min(1).max(256)
export const leaseRequest = z.strictObject({
  requestID: z.uuid().lowercase(),
  turn: z.strictObject({ sessionID: owner, turnID: owner, operationID: owner }),
  acquiredAt: timestamp, renewedAt: timestamp, expiresAt: timestamp,
})
export type LeaseRequest = z.infer<typeof leaseRequest>
export type LeaseOutcome =
  | { kind: "renewed"; renewedAt: number; expiresAt: number }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "cancelled" | "unknown" | "not_found" | "unavailable" }
export type ScheduledLease = { kind: "scheduled"; token: string; epoch: number; dueAt: number }
export type LeaseStatus = LeaseOutcome | ScheduledLease

export interface LeaseWakeBinding {
  conversationID: string
  quota: QuotaDatabase
  request: LeaseRequest
}

export interface LeaseWakeControl {
  schedule(at?: number): Promise<LeaseStatus>
  cancel(): Promise<LeaseStatus | undefined>
  status(): Promise<LeaseStatus | undefined>
}
