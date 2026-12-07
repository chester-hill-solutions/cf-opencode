/** Validation and conversion for OpenCode's durable usage events. */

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

const USAGE_EVENT_TYPES = new Set([
  "session.step.ended",
  "session.step.failed",
  "session.usage.recorded",
])

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function usageDate(created: unknown): string {
  if (typeof created !== "number" || !Number.isFinite(created) || created <= 0) {
    throw new Error("durable usage event date is unreadable")
  }
  const date = new Date(created < 1e12 ? created * 1000 : created)
  if (!Number.isFinite(date.getTime())) throw new Error("durable usage event date is unreadable")
  return date.toISOString().slice(0, 10)
}

function usageIdentity(event: Record<string, unknown>, sessionID: unknown, expectedSessionID: string) {
  const seq = (event.durable as Record<string, unknown> | undefined)?.seq
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) throw new Error("durable event sequence is unreadable")
  if (typeof sessionID !== "string" || sessionID !== expectedSessionID) throw new Error("durable event session does not match")
  if (typeof event.id !== "string" || !event.id) throw new Error("durable usage event id is unreadable")
  return { seq, sessionID, sourceID: event.id, date: usageDate(event.created) }
}

function validTokens(value: unknown): value is { input: number; output: number } {
  if (!value || typeof value !== "object") return false
  const tokens = value as Record<string, unknown>
  return finiteNonnegative(tokens.input) && finiteNonnegative(tokens.output)
}

function unreadableTotals(): never {
  throw new Error("durable usage event totals are unreadable")
}

/** A failed step can precede provider usage: no totals at all is not usage. */
function failedWithoutUsage(type: string, costUSD: unknown, tokens: unknown): boolean {
  return type === "session.step.failed" && tokens === undefined &&
    (costUSD === undefined || costUSD === null || costUSD === 0)
}

function usageTotals(type: string, costUSD: unknown, tokens: unknown, sourceID: string) {
  const counted = validTokens(tokens)
  if (counted && finiteNonnegative(costUSD)) return { costUSD, input: tokens.input, output: tokens.output }
  if (failedWithoutUsage(type, costUSD, tokens)) return undefined
  if (tokens !== undefined && !counted) unreadableTotals()
  // Tokens prove a call happened. Without a price its amount is unknown, never zero.
  if (counted && (costUSD === undefined || costUSD === null)) throw new UnknownUsagePriceError(sourceID)
  return unreadableTotals()
}

function usageMessage(assistantMessageID: unknown): Pick<DurableUsageReport, "assistantMessageID"> {
  if (assistantMessageID === undefined) return {}
  if (typeof assistantMessageID !== "string" || !assistantMessageID) throw new Error("durable assistant message id is unreadable")
  return { assistantMessageID }
}

/** Returns undefined for durable events that do not carry billable usage. */
export function durableUsageEvent(raw: unknown, expectedSessionID: string): DurableUsageReport | undefined {
  if (!raw || typeof raw !== "object") throw new Error("durable usage event is unreadable")
  const event = raw as Record<string, unknown>
  if (typeof event.type !== "string" || !USAGE_EVENT_TYPES.has(event.type)) return undefined
  const data = event.data as Record<string, unknown> | undefined
  const identity = usageIdentity(event, data?.sessionID, expectedSessionID)
  const totals = usageTotals(event.type, data?.cost, data?.tokens, identity.sourceID)
  if (!totals) return undefined
  return { ...identity, ...totals, ...usageMessage(data?.assistantMessageID) }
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

/**
 * Sum an accepted task's calls by durable identity. Replay never adds a call
 * twice, a later price can fill an unknown call, and a replay can never lower a
 * recorded price. One unknown amount keeps the total null instead of zero.
 */
function checkedUsageCostPart(part: UsageCostPart): UsageCostPart {
  if (!part || typeof part.sourceID !== "string" || part.sourceID.length === 0) {
    throw new Error("usage cost part has no source identity")
  }
  if (part.costUSD !== null && !finiteNonnegative(part.costUSD)) {
    throw new Error("usage cost part price is unreadable")
  }
  return part
}

/** A replay keeps the recorded price; a later price may only fill an unknown or raise it. */
function mergedUsageCost(previous: number | null | undefined, next: number | null): number | null {
  if (previous === undefined) return next
  if (next === null) return previous
  return previous === null ? next : Math.max(previous, next)
}

export function reconcileUsageCost(parts: Iterable<UsageCostPart>): ReconciledUsageCost {
  const prices = new Map<string, number | null>()
  for (const part of parts) {
    const { sourceID, costUSD } = checkedUsageCostPart(part)
    prices.set(sourceID, mergedUsageCost(prices.get(sourceID), costUSD))
  }
  let knownUSD = 0
  const unknownSourceIDs: string[] = []
  for (const [sourceID, costUSD] of prices) {
    if (costUSD === null) unknownSourceIDs.push(sourceID)
    else knownUSD += costUSD
  }
  return { costUSD: unknownSourceIDs.length ? null : knownUSD, knownUSD, unknownSourceIDs }
}
