import { backend } from "../blood/backend"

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

export function parseGitHubReviewProviderConfig(raw: string | undefined): GitHubReviewProviderConfig | undefined {
  return backend.parseGitHubReviewProviderConfig<GitHubReviewProviderConfig>(raw === undefined ? null : raw) ?? undefined
}

export function gitHubReviewReserveCost(config: GitHubReviewProviderConfig): number {
  return backend.githubReviewReserveCost(config)
}

export function gitHubReviewUsageCost(
  config: GitHubReviewProviderConfig,
  usage: GitHubReviewUsage,
): { costUSD: number; input: number; output: number } {
  const result = backend.githubReviewUsageCost<{ costUSD: number; input: number; output: number }>(config, usage)
  if (!result.ok || result.value === null || result.value === undefined) throw new RangeError(result.error ?? "GitHub review usage cost is invalid")
  return result.value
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
    const body = response.ok && response.status !== 429 ? await responseJSON(response) : null
    return backend.githubReviewReserveResponse<
      { kind: "granted"; date: string } | { kind: "denied" } | { kind: "retry" }
    >({
      status: response.status,
      ok: response.ok,
      reservationID,
      body: body ?? null,
    })
  }

  async record(
    reservationID: string,
    date: string,
    amounts: { costUSD: number; input: number; output: number },
  ): Promise<boolean> {
    if (!backend.githubReviewValidDate(date) || !backend.githubReviewValidUsageAmounts(amounts)) return false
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
    return backend.githubReviewUsageAcknowledged({ body: (await responseJSON(response)) ?? null, amounts })
  }

  async release(reservationID: string, date: string): Promise<boolean> {
    if (!backend.githubReviewValidDate(date)) return false
    const response = await this.post("/usage/release", {
      conversationID: this.ledgerConversationID,
      reservationID,
      date,
    })
    if (!response?.ok) return false
    return backend.githubReviewReleaseAcknowledged({
      body: (await responseJSON(response)) ?? null,
      conversationID: this.ledgerConversationID,
      reservationID,
      date,
    })
  }
}
