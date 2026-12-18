import type { HoldPricing } from "./spend-catalog"

export interface SettingsHoldFetch {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
}

export interface HoldIdentity {
  conversationID: string
  reservationID: string
}

export interface HoldUsageAmounts {
  costUSD: number
  input: number
  output: number
}

export type ReserveHoldOutcome =
  | { kind: "granted"; date: string; priceVersion?: string }
  | { kind: "denied" }
  | { kind: "invalid_pricing" }
  | { kind: "retry" }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(value + "T00:00:00.000Z")
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function atLeast(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum
}

function validAmounts(amounts: HoldUsageAmounts): boolean {
  return [amounts.costUSD, amounts.input, amounts.output].every(value =>
    typeof value === "number" && Number.isFinite(value) && value >= 0)
}

async function responseJSON(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined)
}

async function postSettings(settings: SettingsHoldFetch, path: string, body: object): Promise<Response | undefined> {
  try {
    return await settings.fetch("https://settings" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  } catch {
    return undefined
  }
}

async function reserveFailureOutcome(response: Response): Promise<ReserveHoldOutcome> {
  if (response.status === 429) return { kind: "denied" }
  if (response.status !== 400) return { kind: "retry" }
  const failure = await responseJSON(response)
  return record(failure) && failure.code === "invalid_pricing" ? { kind: "invalid_pricing" } : { kind: "retry" }
}

export async function reserveSettingsHold(
  settings: SettingsHoldFetch,
  input: HoldIdentity & { costUSD: number; pricing?: HoldPricing },
): Promise<ReserveHoldOutcome> {
  const response = await postSettings(settings, "/usage/reserve", {
    conversationID: input.conversationID,
    reservationID: input.reservationID,
    costUSD: input.costUSD,
    ...(input.pricing ? { pricing: input.pricing } : {}),
  })
  if (!response) return { kind: "retry" }
  if (!response.ok) return reserveFailureOutcome(response)
  const body = await responseJSON(response)
  if (!record(body) || body.ok !== true || body.reservationID !== input.reservationID || !validDate(body.date)) {
    return { kind: "retry" }
  }
  return { kind: "granted", date: body.date, ...(typeof body.priceVersion === "string" ? { priceVersion: body.priceVersion } : {}) }
}

export async function recordSettingsUsage(
  settings: SettingsHoldFetch,
  input: { conversationID: string; sessionID: string; sourceID: string; date: string; amounts: HoldUsageAmounts },
): Promise<boolean> {
  if (!validDate(input.date) || !validAmounts(input.amounts)) return false
  const response = await postSettings(settings, "/usage", {
    conversationID: input.conversationID,
    sessionID: input.sessionID,
    sourceID: input.sourceID,
    date: input.date,
    costUSD: input.amounts.costUSD,
    input: input.amounts.input,
    output: input.amounts.output,
  })
  if (!response?.ok) return false
  const body = await responseJSON(response)
  return record(body) && body.ok === true &&
    atLeast(body.costUSD, input.amounts.costUSD) &&
    atLeast(body.input, input.amounts.input) &&
    atLeast(body.output, input.amounts.output)
}

function releaseAcknowledged(body: unknown, input: HoldIdentity & { date: string }): boolean {
  if (!record(body) || body.ok !== true || typeof body.released !== "boolean" || !record(body.retirement)) {
    return false
  }
  const retirement = body.retirement
  return retirement.conversationID === input.conversationID &&
    retirement.reservationID === input.reservationID &&
    retirement.date === input.date &&
    retirement.reason === "released" &&
    typeof retirement.retiredAt === "number" && Number.isFinite(retirement.retiredAt)
}

export async function releaseSettingsHold(
  settings: SettingsHoldFetch,
  input: HoldIdentity & { date: string },
): Promise<boolean> {
  if (!validDate(input.date)) return false
  const response = await postSettings(settings, "/usage/release", {
    conversationID: input.conversationID,
    reservationID: input.reservationID,
    date: input.date,
  })
  if (!response?.ok) return false
  return releaseAcknowledged(await responseJSON(response), input)
}
