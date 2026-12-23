/**
 * Validation and conversion for OpenCode's durable usage events. Every
 * decision runs in blood/backend/usage.blood.
 */
import { backend } from "./blood/backend"

/** A billable provider event arrived without a price. The amount is unknown, not zero. */
export class UnknownUsagePriceError extends Error {
  constructor(readonly sourceID: string) {
    super(`durable usage event ${sourceID} has no price; the amount is unknown, not zero`)
    this.name = "UnknownUsagePriceError"
  }
}

export interface DurableUsageReport {
  sourceID: string
  sessionID: string
  date: string
  costUSD: number
  input: number
  output: number
  seq: number
  assistantMessageID?: string
}

/** Returns undefined for durable events that do not carry billable usage. */
export function durableUsageEvent(raw: unknown, expectedSessionID: string): DurableUsageReport | undefined {
  const result = backend.durableUsageEvent(raw, expectedSessionID)
  if (result.outcome === "none") return undefined
  if (result.outcome === "error") throw new Error(result.error)
  if (result.outcome === "unknown_price") throw new UnknownUsagePriceError(result.report.sourceID)
  return {
    sourceID: result.report.sourceID,
    sessionID: result.report.sessionID,
    date: result.report.date,
    costUSD: result.report.costUSD,
    input: result.report.input,
    output: result.report.output,
    seq: result.report.seq,
    ...(result.report.assistantMessageID !== null ? { assistantMessageID: result.report.assistantMessageID } : {}),
  }
}

/** One provider or service call contributing to an accepted task's cost. */
export interface UsageCostPart {
  /** Durable call identity; repeating it is a replay, not a second charge. */
  sourceID: string
  /** Provider price, or null when the call's amount is unknown. */
  costUSD: number | null
}

export interface ReconciledUsageCost {
  /** Exact total only when every call is priced; null if any amount is unknown. */
  costUSD: number | null
  /** Priced subtotal, retained for visibility but never presented as the total. */
  knownUSD: number
  /** Calls whose amount remains unknown, in first-seen order. */
  unknownSourceIDs: string[]
}

export function reconcileUsageCost(parts: Iterable<UsageCostPart>): ReconciledUsageCost {
  const result = backend.reconcileUsageCost([...parts])
  if (result.error) throw new Error(result.error)
  return {
    costUSD: result.costUSD,
    knownUSD: result.knownUSD,
    unknownSourceIDs: result.unknownSourceIDs,
  }
}
