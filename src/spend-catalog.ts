/** Versioned model price/limit catalog and fail-closed worst-case spend bounds.
 * Pure policy only: no storage, network or credentials. */

export type GuaranteeLevel = "admission-gate" | "admission-ceiling" | "broker-pre-call" | "provider-attested"

export const GUARANTEE_LABELS: Record<GuaranteeLevel, string> = {
  "admission-gate": "Daily admission gate: gates new turns and authorized calls. It is not a provider spending cap; running or unpriced usage can exceed it.",
  "admission-ceiling": "Admission exposure ceiling: a new call is refused before dispatch when its worst-case hold would exceed the budget. In-flight usage can still exceed it.",
  "broker-pre-call": "Aboiteau broker pre-call gate: the call is reserved at its worst-case bound before dispatch. The provider invoice may differ.",
  "provider-attested": "Provider-attested cap (not verified by Aboiteau).",
}

export type ReservationKind =
  | "turn" | "broker-call" | "aux" | "objective" | "github-review" | "memory-shadow"

export type HoldPricingBasis = "catalog-worst-case-v1" | "legacy-fixed-hold"

/** Pinned pricing identity stored on a reservation hold. Legacy holds omit it. */
export interface HoldPricing {
  kind: ReservationKind
  guarantee: GuaranteeLevel
  model: string
  priceVersion: string
  worstCaseUSD: number
  basis: HoldPricingBasis
}

export interface PriceRates {
  input: number
  cachedInput?: number
  cacheWrite?: number
  output: number
  reasoning?: number
  image?: number
  fixedFee?: number
}

export interface PriceLimits {
  contextWindow: number
  maxOutputTokens: number
  maxReasoningTokens?: number
  maxImageTokens?: number
}

export interface LongContextModifier {
  aboveInputTokens: number
  inputMultiplier: number
  outputUSDPerMillion?: number
  outputMultiplier?: number
}

export interface PriceModifiers {
  longContext?: LongContextModifier
  markupMultiplier?: number
}

export interface SpendCatalogEntry {
  schemaVersion: 1
  priceVersion: string
  providerID: string
  modelID: string
  variant?: string
  currency: "USD"
  effectiveFrom?: string
  effectiveTo?: string
  source: "provider-published" | "operator-override" | "platform-contract"
  sourceRef: string
  ratesPerMillionTokens: PriceRates
  limits: PriceLimits
  modifiers?: PriceModifiers
}

export interface SpendCatalog {
  schemaVersion: 1
  catalogVersion: string
  entries: SpendCatalogEntry[]
}

export interface BoundRequest {
  maxInputTokens?: number
  maxOutputTokens?: number
}

export interface BoundBasis {
  inputMaxTokens: number
  outputMaxTokens: number
  reasoningMaxTokens: number
  imageMaxTokens: number
  inputWorstRateUSDPerMillion: number
  outputWorstRateUSDPerMillion: number
  reasoningRateUSDPerMillion: number
  imageRateUSDPerMillion: number
  fixedFeeUSD: number
  markupMultiplier: number
}

export type BoundResult =
  | { kind: "bounded"; worstCaseUSD: number; basis: BoundBasis }
  | { kind: "unbounded"; reason: "invalid_limits" | "overflow" }

export type EntryResolution =
  | { kind: "priced"; entry: SpendCatalogEntry; priceVersion: string }
  | { kind: "unresolved"; reason: "invalid_model" | "model_unknown" | "model_ambiguous" }

export type CatalogParseResult =
  | { ok: true; catalog: SpendCatalog }
  | { ok: false; error: string }

const MODEL_REF = /^[^/\s]+\/[^/\s]+(?:#[\w.-]+)?$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,159}$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

export const BUILT_IN_CATALOG_VERSION = "spend-catalog-2026-12-18.1"
export const CHANNEL_MODEL_ID = "gpt-6-luna"
export const CHANNEL_MODEL_REF = "openai/" + CHANNEL_MODEL_ID

function builtInChannelEntry(): SpendCatalogEntry {
  return {
    schemaVersion: 1,
    priceVersion: BUILT_IN_CATALOG_VERSION + "/openai/" + CHANNEL_MODEL_ID,
    providerID: "openai",
    modelID: CHANNEL_MODEL_ID,
    currency: "USD",
    source: "platform-contract",
    sourceRef: "src/provider-channel/pricing.ts",
    ratesPerMillionTokens: { input: 0.10, cachedInput: 0.01, cacheWrite: 0.125, output: 0.50 },
    limits: { contextWindow: 1_050_000, maxOutputTokens: 4096 },
    modifiers: { longContext: { aboveInputTokens: 272_000, inputMultiplier: 2, outputUSDPerMillion: 0.75 } },
  }
}

/** Built-in operator-configured catalog available without network access. */
export function builtInSpendCatalog(): SpendCatalog {
  return { schemaVersion: 1, catalogVersion: BUILT_IN_CATALOG_VERSION, entries: [builtInChannelEntry()] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function positiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function boundedString(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && pattern.test(value)
}

function optionalString(value: unknown, pattern: RegExp): boolean {
  return value === undefined || boundedString(value, pattern)
}

function optionalNonnegative(value: unknown): boolean {
  return value === undefined || finiteNonnegative(value)
}

function parseRates(value: unknown): PriceRates | undefined {
  if (!isRecord(value)) return undefined
  if (!finiteNonnegative(value.input) || !finiteNonnegative(value.output)) return undefined
  const cachedInput = value.cachedInput
  const cacheWrite = value.cacheWrite
  const reasoning = value.reasoning
  const image = value.image
  const fixedFee = value.fixedFee
  if (![cachedInput, cacheWrite, reasoning, image, fixedFee].every(optionalNonnegative)) return undefined
  return {
    input: value.input,
    output: value.output,
    ...(cachedInput === undefined ? {} : { cachedInput: cachedInput as number }),
    ...(cacheWrite === undefined ? {} : { cacheWrite: cacheWrite as number }),
    ...(reasoning === undefined ? {} : { reasoning: reasoning as number }),
    ...(image === undefined ? {} : { image: image as number }),
    ...(fixedFee === undefined ? {} : { fixedFee: fixedFee as number }),
  }
}

function optionalNonnegativeInteger(value: unknown): boolean {
  return value === undefined || nonnegativeInteger(value)
}

function parseLimits(value: unknown): PriceLimits | undefined {
  if (!isRecord(value)) return undefined
  if (!positiveInteger(value.contextWindow) || !positiveInteger(value.maxOutputTokens)) return undefined
  const maxReasoningTokens = value.maxReasoningTokens
  const maxImageTokens = value.maxImageTokens
  if (![maxReasoningTokens, maxImageTokens].every(optionalNonnegativeInteger)) return undefined
  if (maxReasoningTokens !== undefined && (maxReasoningTokens as number) > value.contextWindow) return undefined
  return {
    contextWindow: value.contextWindow,
    maxOutputTokens: value.maxOutputTokens,
    ...(maxReasoningTokens === undefined ? {} : { maxReasoningTokens: maxReasoningTokens as number }),
    ...(maxImageTokens === undefined ? {} : { maxImageTokens: maxImageTokens as number }),
  }
}

function parseLongContext(value: unknown): LongContextModifier | undefined {
  if (!isRecord(value)) return undefined
  if (!nonnegativeInteger(value.aboveInputTokens) || !positiveNumber(value.inputMultiplier)) return undefined
  if (value.outputUSDPerMillion !== undefined && !finiteNonnegative(value.outputUSDPerMillion)) return undefined
  if (value.outputMultiplier !== undefined && !positiveNumber(value.outputMultiplier)) return undefined
  return {
    aboveInputTokens: value.aboveInputTokens,
    inputMultiplier: value.inputMultiplier,
    ...(value.outputUSDPerMillion === undefined ? {} : { outputUSDPerMillion: value.outputUSDPerMillion }),
    ...(value.outputMultiplier === undefined ? {} : { outputMultiplier: value.outputMultiplier }),
  }
}

function parseModifiers(value: unknown): PriceModifiers | undefined | null {
  if (value === undefined) return {}
  if (!isRecord(value)) return undefined
  const longContext = value.longContext === undefined ? undefined : parseLongContext(value.longContext)
  if (value.longContext !== undefined && !longContext) return undefined
  if (value.markupMultiplier !== undefined && !positiveNumber(value.markupMultiplier)) return undefined
  return {
    ...(longContext ? { longContext } : {}),
    ...(value.markupMultiplier === undefined ? {} : { markupMultiplier: value.markupMultiplier }),
  }
}

function parseEffectiveDate(value: unknown): boolean {
  if (value === undefined) return true
  if (typeof value !== "string") return false
  if (ISO_DAY.test(value)) {
    const date = new Date(value + "T00:00:00.000Z")
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  }
  return Number.isFinite(Date.parse(value)) && value.includes("T")
}

function validEntryIdentity(entry: Record<string, unknown>): boolean {
  if (entry.schemaVersion !== 1 || entry.currency !== "USD") return false
  if (!boundedString(entry.priceVersion, VERSION)) return false
  if (!boundedString(entry.providerID, ID) || !boundedString(entry.modelID, ID)) return false
  return optionalString(entry.variant, /^[A-Za-z0-9._-]{1,64}$/)
}

function validEntryProvenance(entry: Record<string, unknown>): boolean {
  const sources = ["provider-published", "operator-override", "platform-contract"]
  if (typeof entry.source !== "string" || !sources.includes(entry.source)) return false
  return boundedString(entry.sourceRef, /^[\s\S]{1,1024}$/)
}

function validEntryMeta(entry: Record<string, unknown>): boolean {
  return validEntryIdentity(entry) && validEntryProvenance(entry) &&
    parseEffectiveDate(entry.effectiveFrom) && parseEffectiveDate(entry.effectiveTo)
}

function buildEntry(entry: Record<string, unknown>): SpendCatalogEntry | undefined {
  if (!validEntryMeta(entry)) return undefined
  const rates = parseRates(entry.ratesPerMillionTokens)
  const limits = parseLimits(entry.limits)
  const modifiers = parseModifiers(entry.modifiers)
  if (!rates || !limits || !modifiers) return undefined
  return {
    schemaVersion: 1,
    priceVersion: entry.priceVersion as string,
    providerID: entry.providerID as string,
    modelID: entry.modelID as string,
    ...(entry.variant === undefined ? {} : { variant: entry.variant as string }),
    currency: "USD",
    ...(entry.effectiveFrom === undefined ? {} : { effectiveFrom: entry.effectiveFrom as string }),
    ...(entry.effectiveTo === undefined ? {} : { effectiveTo: entry.effectiveTo as string }),
    source: entry.source as SpendCatalogEntry["source"],
    sourceRef: entry.sourceRef as string,
    ratesPerMillionTokens: rates,
    limits,
    ...(Object.keys(modifiers).length ? { modifiers } : {}),
  }
}

/** Strict parse of an externally supplied catalog. Any malformed entry fails closed. */
export function parseSpendCatalog(value: unknown): CatalogParseResult {
  if (!isRecord(value)) return { ok: false, error: "catalog must be an object" }
  if (value.schemaVersion !== 1 || !boundedString(value.catalogVersion, VERSION) || !Array.isArray(value.entries)) {
    return { ok: false, error: "catalog requires schemaVersion 1, catalogVersion and entries" }
  }
  if (!value.entries.length) return { ok: false, error: "catalog has no entries" }
  const entries: SpendCatalogEntry[] = []
  for (const raw of value.entries) {
    if (!isRecord(raw)) return { ok: false, error: "catalog entry must be an object" }
    const entry = buildEntry(raw)
    if (!entry) return { ok: false, error: "catalog entry is malformed" }
    entries.push(entry)
  }
  return { ok: true, catalog: { schemaVersion: 1, catalogVersion: value.catalogVersion, entries } }
}

function effectiveAt(entry: SpendCatalogEntry, at: number): boolean {
  if (!Number.isFinite(at)) return false
  if (entry.effectiveFrom !== undefined && at < dateBoundary(entry.effectiveFrom, false)) return false
  if (entry.effectiveTo !== undefined && at >= dateBoundary(entry.effectiveTo, true)) return false
  return true
}

function dateBoundary(value: string, endOfDay: boolean): number {
  if (ISO_DAY.test(value)) {
    const start = Date.parse(value + "T00:00:00.000Z")
    return endOfDay ? start + 86_400_000 : start
  }
  return Date.parse(value)
}

export function parseModelRef(ref: string): { providerID: string; modelID: string; variant?: string } | undefined {
  if (!MODEL_REF.test(ref)) return undefined
  const [modelPart, variant] = ref.split("#", 2)
  if (!modelPart) return undefined
  const slash = modelPart.indexOf("/")
  const providerID = modelPart.slice(0, slash)
  const modelID = modelPart.slice(slash + 1)
  if (!providerID || !modelID) return undefined
  return { providerID, modelID, ...(variant ? { variant } : {}) }
}

function entryMatches(entry: SpendCatalogEntry, model: NonNullable<ReturnType<typeof parseModelRef>>): boolean {
  return entry.providerID === model.providerID && entry.modelID === model.modelID && entry.variant === model.variant
}

/** Resolve exactly one effective price entry. Missing, ambiguous or invalid input is unresolved. */
export function resolveSpendEntry(catalog: SpendCatalog, ref: string, at = Date.now()): EntryResolution {
  const model = parseModelRef(ref)
  if (!model) return { kind: "unresolved", reason: "invalid_model" }
  const matches = catalog.entries.filter(entry => entryMatches(entry, model) && effectiveAt(entry, at))
  if (!matches.length) return { kind: "unresolved", reason: "model_unknown" }
  if (matches.length > 1) return { kind: "unresolved", reason: "model_ambiguous" }
  const entry = matches[0]
  if (!entry) return { kind: "unresolved", reason: "model_unknown" }
  return { kind: "priced", entry, priceVersion: entry.priceVersion }
}

function worstRate(values: Array<number | undefined>, fallback: number): number {
  return values.reduce<number>((max, value) => value === undefined ? max : Math.max(max, value), fallback)
}

function inputWorstRate(entry: SpendCatalogEntry): number {
  const { ratesPerMillionTokens: rates, modifiers } = entry
  const base = worstRate([rates.cachedInput, rates.cacheWrite], rates.input)
  return base * (modifiers?.longContext?.inputMultiplier ?? 1)
}

function outputWorstRate(entry: SpendCatalogEntry): number {
  const { ratesPerMillionTokens: rates, modifiers } = entry
  const long = modifiers?.longContext
  const ratesToCompare = [rates.output, long?.outputUSDPerMillion, long?.outputMultiplier === undefined ? undefined : rates.output * long.outputMultiplier]
  return worstRate(ratesToCompare, rates.output)
}

type BoundTokens = { inputMaxTokens: number; outputMaxTokens: number; reasoningMaxTokens: number; imageMaxTokens: number }

function validBoundCap(value: number | undefined): boolean {
  return value === undefined || positiveInteger(value)
}

function boundTokens(entry: SpendCatalogEntry, request: BoundRequest): BoundTokens | undefined {
  if (!validBoundCap(request.maxInputTokens) || !validBoundCap(request.maxOutputTokens)) return undefined
  const inputMaxTokens = Math.min(request.maxInputTokens ?? entry.limits.contextWindow, entry.limits.contextWindow)
  const outputMaxTokens = Math.min(request.maxOutputTokens ?? entry.limits.maxOutputTokens, entry.limits.maxOutputTokens)
  if (!positiveInteger(inputMaxTokens) || !positiveInteger(outputMaxTokens)) return undefined
  return {
    inputMaxTokens,
    outputMaxTokens,
    reasoningMaxTokens: entry.limits.maxReasoningTokens ?? 0,
    imageMaxTokens: entry.limits.maxImageTokens ?? 0,
  }
}

function boundRates(entry: SpendCatalogEntry) {
  const outputRate = outputWorstRate(entry)
  return {
    inputRate: inputWorstRate(entry),
    outputRate,
    reasoningRate: Math.max(outputRate, entry.ratesPerMillionTokens.reasoning ?? 0),
    imageRate: Math.max(outputRate, entry.ratesPerMillionTokens.image ?? 0),
    fixedFeeUSD: entry.ratesPerMillionTokens.fixedFee ?? 0,
    markupMultiplier: entry.modifiers?.markupMultiplier ?? 1,
  }
}

function boundResult(tokens: BoundTokens, rates: ReturnType<typeof boundRates>, worstCaseUSD: number, subtotal: number): BoundResult {
  if (!Number.isFinite(worstCaseUSD) || worstCaseUSD < 0 || !Number.isFinite(subtotal)) {
    return { kind: "unbounded", reason: "overflow" }
  }
  return {
    kind: "bounded",
    worstCaseUSD,
    basis: {
      ...tokens,
      inputWorstRateUSDPerMillion: rates.inputRate,
      outputWorstRateUSDPerMillion: rates.outputRate,
      reasoningRateUSDPerMillion: rates.reasoningRate,
      imageRateUSDPerMillion: rates.imageRate,
      fixedFeeUSD: rates.fixedFeeUSD,
      markupMultiplier: rates.markupMultiplier,
    },
  }
}

/** Conservative worst-case USD for one call under a pinned catalog entry. */
export function worstCaseBound(entry: SpendCatalogEntry, request: BoundRequest = {}): BoundResult {
  const tokens = boundTokens(entry, request)
  if (!tokens) return { kind: "unbounded", reason: "invalid_limits" }
  const rates = boundRates(entry)
  const numerator = rates.inputRate * tokens.inputMaxTokens +
    rates.outputRate * tokens.outputMaxTokens +
    rates.reasoningRate * tokens.reasoningMaxTokens +
    rates.imageRate * tokens.imageMaxTokens
  const subtotal = numerator / 1_000_000 + rates.fixedFeeUSD
  return boundResult(tokens, rates, subtotal * rates.markupMultiplier, subtotal)
}

/** Round a bound up to whole milli-dollars so a hold never under-reserves. */
export function reservationUSDForBound(worstCaseUSD: number): number {
  if (!Number.isFinite(worstCaseUSD) || worstCaseUSD < 0) return Number.NaN
  if (worstCaseUSD === 0) return 0
  return Math.ceil(worstCaseUSD * 1000 - 1e-9) / 1000
}

interface UsageTokens {
  input: number
  output: number
  cachedInput?: number
  cacheWrite?: number
}

interface ValidUsageTokens {
  input: number
  output: number
  cached: number
  written: number
}

function validUsageTokens(entry: SpendCatalogEntry, usage: UsageTokens): ValidUsageTokens | undefined {
  if (!nonnegativeInteger(usage.input) || !nonnegativeInteger(usage.output)) return undefined
  if (usage.input > entry.limits.contextWindow) return undefined
  const cached = usage.cachedInput ?? 0
  const written = usage.cacheWrite ?? 0
  if (!nonnegativeInteger(cached) || !nonnegativeInteger(written) || cached + written > usage.input) return undefined
  return { input: usage.input, output: usage.output, cached, written }
}

function longContextApplies(entry: SpendCatalogEntry, input: number): boolean {
  const long = entry.modifiers?.longContext
  return long !== undefined && input > long.aboveInputTokens
}

function usageOutputRate(entry: SpendCatalogEntry, input: number): number {
  const rates = entry.ratesPerMillionTokens
  const long = entry.modifiers?.longContext
  if (!long || input <= long.aboveInputTokens) return rates.output
  return Math.max(rates.output, long.outputUSDPerMillion ?? rates.output, rates.output * (long.outputMultiplier ?? 1))
}

function usagePromptRate(entry: SpendCatalogEntry, tokens: ValidUsageTokens): number {
  const rates = entry.ratesPerMillionTokens
  const prompt = (tokens.input - tokens.cached - tokens.written) * rates.input +
    tokens.cached * (rates.cachedInput ?? rates.input) +
    tokens.written * (rates.cacheWrite ?? rates.input)
  const long = entry.modifiers?.longContext
  return long && longContextApplies(entry, tokens.input) ? prompt * long.inputMultiplier : prompt
}

/** Catalog-priced usage (for calls whose provider omits price but reports tokens). */
export function catalogUsageCostUSD(entry: SpendCatalogEntry, usage: UsageTokens): number | undefined {
  const tokens = validUsageTokens(entry, usage)
  if (!tokens) return undefined
  const rates = entry.ratesPerMillionTokens
  const variable = usagePromptRate(entry, tokens) + tokens.output * usageOutputRate(entry, tokens.input)
  const total = (variable / 1_000_000 + (rates.fixedFee ?? 0)) * (entry.modifiers?.markupMultiplier ?? 1)
  return Number.isFinite(total) && total >= 0 ? total : undefined
}

const KINDS: ReservationKind[] = ["turn", "broker-call", "aux", "objective", "github-review", "memory-shadow"]
const GUARANTEES: GuaranteeLevel[] = ["admission-gate", "admission-ceiling", "broker-pre-call", "provider-attested"]
const BASES: HoldPricingBasis[] = ["catalog-worst-case-v1", "legacy-fixed-hold"]

/** Validate hold pricing metadata; unknown or extra shapes fail closed. */
export function parseHoldPricing(value: unknown): HoldPricing | undefined {
  if (!isRecord(value)) return undefined
  const keys = ["kind", "guarantee", "model", "priceVersion", "worstCaseUSD", "basis"]
  if (Object.keys(value).some(key => !keys.includes(key))) return undefined
  if (!KINDS.includes(value.kind as ReservationKind) || !GUARANTEES.includes(value.guarantee as GuaranteeLevel)) return undefined
  if (!BASES.includes(value.basis as HoldPricingBasis)) return undefined
  if (typeof value.model !== "string" || !MODEL_REF.test(value.model)) return undefined
  if (!boundedString(value.priceVersion, VERSION)) return undefined
  if (!finiteNonnegative(value.worstCaseUSD)) return undefined
  return {
    kind: value.kind as ReservationKind,
    guarantee: value.guarantee as GuaranteeLevel,
    model: value.model,
    priceVersion: value.priceVersion,
    worstCaseUSD: value.worstCaseUSD,
    basis: value.basis as HoldPricingBasis,
  }
}

export function validHoldPricing(value: unknown): value is HoldPricing {
  return parseHoldPricing(value) !== undefined
}

export function sameHoldPricing(left: HoldPricing | undefined, right: HoldPricing | undefined): boolean {
  if (!left || !right) return left === right
  return left.kind === right.kind && left.guarantee === right.guarantee && left.model === right.model &&
    left.priceVersion === right.priceVersion && left.worstCaseUSD === right.worstCaseUSD && left.basis === right.basis
}

export function holdPricingForBound(input: {
  entry: SpendCatalogEntry; bound: Extract<BoundResult, { kind: "bounded" }>; kind: ReservationKind; guarantee: GuaranteeLevel; model: string
}): HoldPricing {
  return {
    kind: input.kind,
    guarantee: input.guarantee,
    model: input.model,
    priceVersion: input.entry.priceVersion,
    worstCaseUSD: input.bound.worstCaseUSD,
    basis: "catalog-worst-case-v1",
  }
}
