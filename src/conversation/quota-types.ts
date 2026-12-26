/** Pure quota storage port types shared by checkpoints and conversation wiring. */

import type { QuotaRefusal } from "../tenancy-quota-contract"

export interface QuotaStorageHandle {
  previous?: { bytes: number; agentID: string }
  inserted: boolean
}

export type QuotaStorageReservation =
  | { kind: "allowed"; handle: QuotaStorageHandle }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unavailable"; reason: string }
  | { kind: "skipped" }

export interface QuotaStoragePort {
  reserve(objectKey: string, bytes: number): Promise<QuotaStorageReservation>
  revert(objectKey: string, handle: QuotaStorageHandle | undefined): Promise<void>
  release(objectKey: string): Promise<void>
}
