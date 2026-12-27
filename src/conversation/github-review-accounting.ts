import { workBackend as backend } from "../blood/api-work"
import {
  parseSpendCatalog,
  reservationUSDForBound,
  worstCaseBound,
  type HoldPricing,
  type SpendCatalogEntry,
} from "../spend-catalog"
import {
  recordSettingsUsage,
  releaseSettingsHold,
  reserveSettingsHold,
  type SettingsHoldFetch,
} from "../settings-hold-client"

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

export const gitHubReviewInputTokenLimit = 140_000
export const gitHubReviewOutputTokenLimit = 4_096
const PRICE_VERSION_PREFIX = "github-review-env-2026-12-18"

export function parseGitHubReviewProviderConfig(raw: string | undefined): GitHubReviewProviderConfig | undefined {
  return backend.parseGitHubReviewProviderConfig<GitHubReviewProviderConfig>(raw === undefined ? null : raw) ?? undefined
}

function reviewCatalogValue(config: GitHubReviewProviderConfig) {
  const priceVersion = [
    PRICE_VERSION_PREFIX, config.model, config.inputUSDPerMillion,
    config.cachedInputUSDPerMillion ?? "-", config.outputUSDPerMillion,
  ].join("/")
  return {
    schemaVersion: 1 as const,
    catalogVersion: "github-review-env-2026-12-18.1",
    entries: [{
      schemaVersion: 1 as const,
      priceVersion,
      providerID: "openai",
      modelID: config.model,
      currency: "USD" as const,
      source: "operator-override" as const,
      sourceRef: "GITHUB_REVIEW_PROVIDER",
      ratesPerMillionTokens: {
        input: config.inputUSDPerMillion,
        ...(config.cachedInputUSDPerMillion === undefined ? {} : { cachedInput: config.cachedInputUSDPerMillion }),
        output: config.outputUSDPerMillion,
      },
      limits: { contextWindow: gitHubReviewInputTokenLimit, maxOutputTokens: gitHubReviewOutputTokenLimit },
    }],
  }
}

export interface GitHubReviewPricing {
  entry: SpendCatalogEntry
  priceVersion: string
  worstCaseUSD: number
  reservedUSD: number
  pricing: HoldPricing
}

/** Map deployment review rates into a versioned catalog entry; malformed or unknown fails closed. */
export function gitHubReviewPricing(config: GitHubReviewProviderConfig): GitHubReviewPricing | undefined {
  const parsed = parseSpendCatalog(reviewCatalogValue(config))
  if (!parsed.ok) return undefined
  const entry = parsed.catalog.entries[0]
  if (!entry) return undefined
  const bound = worstCaseBound(entry)
  if (bound.kind !== "bounded") return undefined
  const reservedUSD = reservationUSDForBound(bound.worstCaseUSD)
  return {
    entry,
    priceVersion: entry.priceVersion,
    worstCaseUSD: bound.worstCaseUSD,
    reservedUSD,
    pricing: {
      kind: "github-review",
      guarantee: "broker-pre-call",
      model: "openai/" + config.model,
      priceVersion: entry.priceVersion,
      worstCaseUSD: bound.worstCaseUSD,
      basis: "catalog-worst-case-v1",
    },
  }
}

export function gitHubReviewReserveCost(config: GitHubReviewProviderConfig): number {
  const pricing = gitHubReviewPricing(config)
  if (!pricing) throw new RangeError("GitHub review pricing is invalid")
  return pricing.reservedUSD
}

export function gitHubReviewUsageCost(
  config: GitHubReviewProviderConfig,
  usage: GitHubReviewUsage,
): { costUSD: number; input: number; output: number } {
  if (usage.prompt_tokens > gitHubReviewInputTokenLimit || usage.completion_tokens > gitHubReviewOutputTokenLimit) {
    throw new RangeError("GitHub review token usage is invalid")
  }
  const result = backend.githubReviewUsageCost<{ costUSD: number; input: number; output: number }>(config, usage)
  if (!result.ok || result.value === null || result.value === undefined) throw new RangeError(result.error ?? "GitHub review usage cost is invalid")
  return result.value
}

/** Settings ledger adapter scoped to a single synthetic GitHub review conversation. */
export class GitHubReviewAccounting {
  private readonly ledgerConversationID: string
  private readonly settings: SettingsHoldFetch

  constructor(conversationID: string, settings: SettingsHoldFetch) {
    this.ledgerConversationID = `${conversationID}:github-review`
    this.settings = settings
  }

  async reserve(reservationID: string, costUSD: number, pricing?: HoldPricing): Promise<
    { kind: "granted"; date: string } | { kind: "denied" } | { kind: "invalid_pricing" } | { kind: "retry" }
  > {
    const result = await reserveSettingsHold(this.settings, {
      conversationID: this.ledgerConversationID,
      reservationID,
      costUSD,
      ...(pricing ? { pricing } : {}),
    })
    return result.kind === "granted" ? { kind: "granted", date: result.date } : result
  }

  async record(
    reservationID: string,
    date: string,
    amounts: { costUSD: number; input: number; output: number },
  ): Promise<boolean> {
    return recordSettingsUsage(this.settings, {
      conversationID: this.ledgerConversationID,
      sessionID: "github-review",
      sourceID: reservationID,
      date,
      amounts,
    })
  }

  async release(reservationID: string, date: string): Promise<boolean> {
    return releaseSettingsHold(this.settings, {
      conversationID: this.ledgerConversationID,
      reservationID,
      date,
    })
  }
}
