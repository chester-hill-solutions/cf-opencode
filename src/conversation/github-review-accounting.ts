import { z } from "zod"

export interface GitHubReviewProviderConfig {
  model: string
  inputUSDPerMillion: number
  cachedInputUSDPerMillion?: number
  outputUSDPerMillion: number
}

export interface GitHubReviewUsage {
  prompt_tokens: number
  completion_tokens: number
  prompt_tokens_details?: { cached_tokens?: number } | null
}

type SettingsFetch = {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
}

const MAX_CONFIG_LENGTH = 512
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const DATE = z.iso.date()
const CONFIG_KEYS = new Set(["model", "inputUSDPerMillion", "cachedInputUSDPerMillion", "outputUSDPerMillion"])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validDate(value: unknown): value is string {
  return DATE.safeParse(value).success
}

function validRate(value: unknown, allowZero = false): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value <= 1000 && (allowZero ? value >= 0 : value > 0)
}

function validCachedRate(value: unknown, inputRate: number): value is number | undefined {
  return value === undefined || (validRate(value, true) && value <= inputRate)
}

function parseConfigValue(value: unknown): GitHubReviewProviderConfig | undefined {
  if (!record(value)) return undefined
  if (Object.keys(value).some((key) => !CONFIG_KEYS.has(key))) return undefined
  if (typeof value.model !== "string" || !MODEL_ID.test(value.model)) return undefined
  if (!validRate(value.inputUSDPerMillion) || !validRate(value.outputUSDPerMillion)) return undefined
  const cachedRate = value.cachedInputUSDPerMillion
  if (!validCachedRate(cachedRate, value.inputUSDPerMillion)) return undefined
  return {
    model: value.model,
    inputUSDPerMillion: value.inputUSDPerMillion,
    ...(cachedRate === undefined ? {} : { cachedInputUSDPerMillion: cachedRate }),
    outputUSDPerMillion: value.outputUSDPerMillion,
  }
}

export function parseGitHubReviewProviderConfig(raw: string | undefined): GitHubReviewProviderConfig | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CONFIG_LENGTH) return undefined
  try {
    return parseConfigValue(JSON.parse(raw))
  } catch {
    return undefined
  }
}

export function gitHubReviewReserveCost(config: GitHubReviewProviderConfig): number {
  return (140_000 * config.inputUSDPerMillion + 4_096 * config.outputUSDPerMillion) / 1_000_000
}

export function gitHubReviewUsageCost(
  config: GitHubReviewProviderConfig,
  usage: GitHubReviewUsage,
): { costUSD: number; input: number; output: number } {
  const input = usage.prompt_tokens
  const output = usage.completion_tokens
  const cachedInput = usage.prompt_tokens_details?.cached_tokens ?? 0
  if (![input, output, cachedInput].every((count) => Number.isSafeInteger(count) && count >= 0) ||
    cachedInput > input) {
    throw new RangeError("GitHub review token usage is invalid")
  }
  const uncachedInput = input - cachedInput
  const cachedRate = config.cachedInputUSDPerMillion ?? config.inputUSDPerMillion
  const costUSD = (
    uncachedInput * config.inputUSDPerMillion +
    cachedInput * cachedRate +
    output * config.outputUSDPerMillion
  ) / 1_000_000
  if (!Number.isFinite(costUSD)) throw new RangeError("GitHub review usage cost is invalid")
  return { costUSD, input, output }
}

type UsageAmounts = { costUSD: number; input: number; output: number }

function validUsageAmounts(amounts: UsageAmounts): boolean {
  return [amounts.costUSD, amounts.input, amounts.output].every((value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0)
}

function atLeast(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum
}

function usageAcknowledged(body: unknown, amounts: UsageAmounts): boolean {
  if (!record(body) || body.ok !== true) return false
  return atLeast(body.costUSD, amounts.costUSD) && atLeast(body.input, amounts.input) &&
    atLeast(body.output, amounts.output)
}

function releaseAcknowledged(body: unknown, conversationID: string, reservationID: string, date: string): boolean {
  if (!record(body) || body.ok !== true || typeof body.released !== "boolean" || !record(body.retirement)) {
    return false
  }
  const retirement = body.retirement
  return retirement.conversationID === conversationID && retirement.reservationID === reservationID &&
    retirement.date === date && retirement.reason === "released" &&
    typeof retirement.retiredAt === "number" && Number.isFinite(retirement.retiredAt)
}

async function responseJSON(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined)
}

/** Settings ledger adapter scoped to a single synthetic GitHub review conversation. */
export class GitHubReviewAccounting {
  private readonly ledgerConversationID: string

  constructor(conversationID: string, private readonly settings: SettingsFetch) {
    this.ledgerConversationID = `${conversationID}:github-review`
  }

  private async post(path: string, body: Record<string, unknown>): Promise<Response | undefined> {
    try {
      return await this.settings.fetch(`https://settings${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    } catch {
      return undefined
    }
  }

  async reserve(reservationID: string, costUSD: number): Promise<
    { kind: "granted"; date: string } | { kind: "denied" } | { kind: "retry" }
  > {
    const response = await this.post("/usage/reserve", {
      conversationID: this.ledgerConversationID,
      reservationID,
      costUSD,
    })
    if (!response) return { kind: "retry" }
    if (response.status === 429) return { kind: "denied" }
    if (!response.ok) return { kind: "retry" }
    const body = await responseJSON(response)
    if (!record(body) || body.ok !== true || body.reservationID !== reservationID || !validDate(body.date)) {
      return { kind: "retry" }
    }
    return { kind: "granted", date: body.date }
  }

  async record(
    reservationID: string,
    date: string,
    amounts: { costUSD: number; input: number; output: number },
  ): Promise<boolean> {
    if (!validDate(date) || !validUsageAmounts(amounts)) return false
    const response = await this.post("/usage", {
      conversationID: this.ledgerConversationID,
      sessionID: "github-review",
      sourceID: reservationID,
      date,
      costUSD: amounts.costUSD,
      input: amounts.input,
      output: amounts.output,
    })
    if (!response?.ok) return false
    return usageAcknowledged(await responseJSON(response), amounts)
  }

  async release(reservationID: string, date: string): Promise<boolean> {
    if (!validDate(date)) return false
    const response = await this.post("/usage/release", {
      conversationID: this.ledgerConversationID,
      reservationID,
      date,
    })
    if (!response?.ok) return false
    return releaseAcknowledged(
      await responseJSON(response), this.ledgerConversationID, reservationID, date,
    )
  }
}
