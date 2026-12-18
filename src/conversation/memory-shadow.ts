import {
  memoryCandidateRequest,
  memoryVerdict,
  rulesDecision,
  systemOneDecision,
  DecisionUnavailable,
  type DecisionPort,
  type DecisionRequest,
  type DecisionResult,
} from "../decision"
import {
  catalogUsageCostUSD,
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

/**
 * Shadow memory review: decide, after a turn, whether that turn would have been
 * worth remembering — and record the decision instead of acting on it. Nothing
 * here writes memory, starts a runtime, or touches the turn: the review runs
 * after settlement and its failure is invisible to the conversation.
 */

export const MEMORY_SHADOW_KEY = "memoryShadow"
export const MEMORY_SHADOW_LIMIT = 20
const DECISION_PRICE_CATALOG_VERSION = "decision-env-2026-12-18.1"
const DECISION_PRICE_KEYS = new Set([
  "inputUSDPerMillion", "cachedInputUSDPerMillion", "outputUSDPerMillion", "maxInputTokens", "maxOutputTokens",
])

export interface MemoryShadowRecord {
  at: number
  /** Which provider answered: the configured model, or the offline rules baseline. */
  source: "model" | "rules"
  decision: "accept" | "reject" | "absent"
  probability?: number
  scope?: string
  scopeConfidence?: number
  model?: string
  inputTokens?: number
  outputTokens?: number
  latencyMs: number
  /** Present when the model failed and the rules baseline answered instead. */
  error?: string
  priceVersion?: string
  reservedUSD?: number
  costUSD?: number
}

export interface MemoryShadowPricing {
  entry: SpendCatalogEntry
  pricing: HoldPricing
  reservedUSD: number
  maxInputTokens: number
  maxOutputTokens: number
}

export interface MemoryShadowBudget {
  conversationID: string
  settings: SettingsHoldFetch
  pricing: MemoryShadowPricing
}

export interface MemoryShadowOptions {
  storage: DurableObjectStorage
  /** The configured decision provider, or undefined when none is configured. */
  model(): DecisionPort | undefined
  rules(): DecisionPort
  now?(): number
  /** Production factory supplies this; without it the deployment path disables model calls. */
  budget?: MemoryShadowBudget
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function rate(value: unknown, optional = false): value is number {
  return value === undefined && optional ? true :
    typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1000
}

function tokenCap(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max
}

function validDecisionPriceConfig(value: unknown): value is DecisionPriceConfig {
  if (!isRecord(value) || Object.keys(value).some(key => !DECISION_PRICE_KEYS.has(key))) return false
  if (!rate(value.inputUSDPerMillion) || !rate(value.outputUSDPerMillion)) return false
  if (!rate(value.cachedInputUSDPerMillion, true)) return false
  if (value.cachedInputUSDPerMillion !== undefined && value.cachedInputUSDPerMillion > value.inputUSDPerMillion) return false
  return tokenCap(value.maxInputTokens, 200_000) && tokenCap(value.maxOutputTokens, 10_000)
}

type DecisionPriceConfig = {
  inputUSDPerMillion: number
  cachedInputUSDPerMillion?: number
  outputUSDPerMillion: number
  maxInputTokens: number
  maxOutputTokens: number
}

function parseDecisionPriceConfig(raw: string | undefined): DecisionPriceConfig | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  return validDecisionPriceConfig(parsed) ? parsed : undefined
}

function decisionCatalogValue(parsed: DecisionPriceConfig, modelID: string, priceVersion: string) {
  return {
    schemaVersion: 1, catalogVersion: DECISION_PRICE_CATALOG_VERSION,
    entries: [{
      schemaVersion: 1, priceVersion, providerID: "decision", modelID, currency: "USD",
      source: "operator-override", sourceRef: "DECISION_PROVIDER_PRICE",
      ratesPerMillionTokens: {
        input: parsed.inputUSDPerMillion,
        ...(parsed.cachedInputUSDPerMillion === undefined ? {} : { cachedInput: parsed.cachedInputUSDPerMillion }),
        output: parsed.outputUSDPerMillion,
      },
      limits: { contextWindow: parsed.maxInputTokens, maxOutputTokens: parsed.maxOutputTokens },
    }],
  }
}

/** Parse operator price/limit config for the decision model; malformed or unknown disables calls. */
export function parseMemoryShadowPricing(raw: string | undefined, modelID: string): MemoryShadowPricing | undefined {
  const parsed = parseDecisionPriceConfig(raw)
  if (!parsed) return undefined
  const priceVersion = [
    "decision-env-2026-12-18", modelID, parsed.inputUSDPerMillion,
    parsed.cachedInputUSDPerMillion ?? "-", parsed.outputUSDPerMillion,
    parsed.maxInputTokens, parsed.maxOutputTokens,
  ].join("/")
  const catalog = parseSpendCatalog(decisionCatalogValue(parsed, modelID, priceVersion))
  if (!catalog.ok) return undefined
  const entry = catalog.catalog.entries[0]
  if (!entry) return undefined
  const bound = worstCaseBound(entry, { maxInputTokens: parsed.maxInputTokens, maxOutputTokens: parsed.maxOutputTokens })
  if (bound.kind !== "bounded") return undefined
  return {
    entry,
    pricing: {
      kind: "memory-shadow", guarantee: "admission-ceiling", model: "decision/" + modelID,
      priceVersion: entry.priceVersion, worstCaseUSD: bound.worstCaseUSD, basis: "catalog-worst-case-v1",
    },
    reservedUSD: reservationUSDForBound(bound.worstCaseUSD),
    maxInputTokens: parsed.maxInputTokens,
    maxOutputTokens: parsed.maxOutputTokens,
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function validDecisionTokens(pricing: MemoryShadowPricing, result: DecisionResult): { input: number; output: number } | undefined {
  const input = result.inputTokens
  const output = result.outputTokens
  if (typeof input !== "number" || typeof output !== "number") return undefined
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) return undefined
  if (input > pricing.maxInputTokens || output > pricing.maxOutputTokens) return undefined
  return { input, output }
}

function decisionCharge(pricing: MemoryShadowPricing, result: DecisionResult) {
  const tokens = validDecisionTokens(pricing, result)
  if (!tokens) return undefined
  const costUSD = catalogUsageCostUSD(pricing.entry, tokens)
  return costUSD === undefined ? undefined : { costUSD, ...tokens }
}

export class ConversationMemoryShadow {
  constructor(private readonly options: MemoryShadowOptions) {}

  /** Review one settled turn. A no-op without a configured provider. */
  async review(turn: { user: string; assistant: string }): Promise<void> {
    const model = this.options.model()
    if (!model) return
    const started = this.now()
    const request = memoryCandidateRequest(turn)
    let record: MemoryShadowRecord
    try {
      record = this.options.budget
        ? await this.measureBudgeted(model, request, started, this.options.budget)
        : await this.measure("model", model, turn, started)
    } catch (error) {
      // Fall back to the offline baseline, but keep the failure on the record so
      // a quiet provider problem cannot look like a working filter.
      const reason = error instanceof Error ? error.message : String(error)
      record = { ...await this.measure("rules", this.options.rules(), turn, started), error: reason }
    }
    await this.append(record)
  }

  async list(): Promise<MemoryShadowRecord[]> {
    const stored = await this.options.storage.get<MemoryShadowRecord[]>(MEMORY_SHADOW_KEY).catch(() => undefined)
    return Array.isArray(stored) ? stored : []
  }

  private async measure(
    source: MemoryShadowRecord["source"],
    port: DecisionPort,
    turn: { user: string; assistant: string },
    started: number,
  ): Promise<MemoryShadowRecord> {
    const result = await port.decide(memoryCandidateRequest(turn))
    return this.recordResult(source, result, started)
  }

  private recordResult(source: MemoryShadowRecord["source"], result: DecisionResult, started: number): MemoryShadowRecord {
    const verdict = memoryVerdict(result)
    return {
      at: started,
      source,
      decision: verdict.decision,
      ...(verdict.probability === undefined ? {} : { probability: verdict.probability }),
      ...(verdict.scope === undefined ? {} : { scope: verdict.scope }),
      ...(verdict.scopeConfidence === undefined ? {} : { scopeConfidence: verdict.scopeConfidence }),
      ...(result.model === undefined ? {} : { model: result.model }),
      ...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
      ...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }),
      latencyMs: this.now() - started,
    }
  }

  private async measureBudgeted(
    port: DecisionPort,
    request: DecisionRequest,
    started: number,
    budget: MemoryShadowBudget,
  ): Promise<MemoryShadowRecord> {
    const pricing = budget.pricing
    if (byteLength(JSON.stringify(request)) > pricing.maxInputTokens) {
      throw new DecisionUnavailable("memory filter request exceeds the configured token bound; model call skipped")
    }
    const reservationID = crypto.randomUUID()
    const reserved = await reserveSettingsHold(budget.settings, {
      conversationID: budget.conversationID, reservationID, costUSD: pricing.reservedUSD, pricing: pricing.pricing,
    })
    if (reserved.kind === "denied") throw new DecisionUnavailable("memory filter budget denied; model call skipped")
    if (reserved.kind !== "granted") throw new DecisionUnavailable("memory filter reservation unavailable; model call skipped")
    const result = await port.decide(request)
    const charge = decisionCharge(pricing, result)
    if (!charge) throw new DecisionUnavailable("memory filter usage is unknown; reservation retained")
    const recorded = await recordSettingsUsage(budget.settings, {
      conversationID: budget.conversationID, sessionID: "memory-shadow", sourceID: reservationID,
      date: reserved.date, amounts: charge,
    })
    if (!recorded) throw new DecisionUnavailable("memory filter usage was not acknowledged; reservation retained")
    const released = await releaseSettingsHold(budget.settings, {
      conversationID: budget.conversationID, reservationID, date: reserved.date,
    })
    if (!released) throw new DecisionUnavailable("memory filter hold release was unacknowledged; reservation retained")
    return {
      ...this.recordResult("model", result, started),
      priceVersion: pricing.pricing.priceVersion,
      reservedUSD: pricing.reservedUSD,
      costUSD: charge.costUSD,
    }
  }

  /** Newest first, bounded so evidence cannot grow the conversation state forever. */
  private async append(record: MemoryShadowRecord): Promise<void> {
    const existing = await this.list()
    await this.options.storage.put(MEMORY_SHADOW_KEY, [record, ...existing].slice(0, MEMORY_SHADOW_LIMIT)).catch(() => {})
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

export interface MemoryShadowContext {
  conversationID: string
  settings: SettingsHoldFetch
}

/** Build the shadow from deployment configuration; no provider, price card or budget port means no review. */
export function memoryShadowFor(
  storage: DurableObjectStorage,
  env: { DECISION_URL?: string; DECISION_API_KEY?: string; DECISION_MODEL?: string; DECISION_PROVIDER_PRICE?: string },
  context?: MemoryShadowContext,
): ConversationMemoryShadow {
  const modelID = env.DECISION_MODEL ?? "jev-1.13"
  const pricing = context ? parseMemoryShadowPricing(env.DECISION_PROVIDER_PRICE, modelID) : undefined
  const enabled = Boolean(env.DECISION_URL && env.DECISION_API_KEY && pricing && context)
  const budget = enabled && context && pricing
    ? { conversationID: context.conversationID, settings: context.settings, pricing }
    : undefined
  return new ConversationMemoryShadow({
    storage,
    ...(budget ? { budget } : {}),
    // Built per call so a settings-driven restart or a test override is honoured.
    model: () => {
      const url = env.DECISION_URL
      const apiKey = env.DECISION_API_KEY
      if (!url || !apiKey || !budget) return undefined
      return systemOneDecision({ url, apiKey, model: modelID })
    },
    rules: () => rulesDecision(),
  })
}
