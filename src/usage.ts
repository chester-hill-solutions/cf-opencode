/** Validation and conversion for OpenCode's durable usage events. */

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

function usageTotals(type: string, costUSD: unknown, tokens: unknown) {
  if (finiteNonnegative(costUSD) && validTokens(tokens)) return { costUSD, input: tokens.input, output: tokens.output }
  // A failed step can precede provider usage. Validate every field that did arrive.
  if (type === "session.step.failed" && (costUSD === undefined || finiteNonnegative(costUSD)) &&
      (tokens === undefined || validTokens(tokens))) return undefined
  throw new Error("durable usage event totals are unreadable")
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
  const totals = usageTotals(event.type, data?.cost, data?.tokens)
  if (!totals) return undefined
  return { ...identity, ...totals, ...usageMessage(data?.assistantMessageID) }
}
