import { channelModel } from "./types"
import {
  CHANNEL_MODEL_REF,
  builtInSpendCatalog,
  holdPricingForBound,
  resolveSpendEntry,
  worstCaseBound,
  type HoldPricing,
  type ReservationKind,
  type SpendCatalogEntry,
} from "../spend-catalog"

function channelEntry(): SpendCatalogEntry {
  const resolved = resolveSpendEntry(builtInSpendCatalog(), CHANNEL_MODEL_REF)
  if (resolved.kind !== "priced") throw new Error("Provider-channel price entry is unavailable")
  return resolved.entry
}

const entry = channelEntry()
const rates = entry.ratesPerMillionTokens
const long = entry.modifiers?.longContext

/** Existing standard provider-channel rate card in USD per million tokens.
 * Derived from the versioned spend catalog; it does not price agent-selected models. */
export const channelRates = {
  model: channelModel,
  input: rates.input,
  cachedInput: rates.cachedInput ?? rates.input,
  cacheWrite: rates.cacheWrite ?? rates.input,
  output: rates.output,
  longContext: {
    aboveInputTokens: long?.aboveInputTokens ?? 0,
    inputMultiplier: long?.inputMultiplier ?? 1,
    output: long?.outputUSDPerMillion ?? rates.output,
  },
} as const

export const channelTokenLimit = entry.limits.contextWindow
export const outputTokenLimit = entry.limits.maxOutputTokens
export const channelPriceVersion = entry.priceVersion
export const channelModelRef = CHANNEL_MODEL_REF

/** Conservative catalog rate-card bound. Count the full token cap at the most
 * expensive prompt rate, then add the full output allowance independently. */
export function channelChargeBoundUSD() {
  const bound = worstCaseBound(entry)
  if (bound.kind !== "bounded") throw new Error("Provider-channel price bound is unavailable")
  return bound.worstCaseUSD
}

/** Catalog-pinned hold metadata for one provider-channel or repository-broker call. */
export function channelHoldPricing(kind: ReservationKind = "broker-call"): HoldPricing {
  const bound = worstCaseBound(entry)
  if (bound.kind !== "bounded") throw new Error("Provider-channel price bound is unavailable")
  return holdPricingForBound({
    entry, bound, kind, guarantee: "broker-pre-call", model: CHANNEL_MODEL_REF,
  })
}

export function channelCostUSD(input: number, output: number, cached: number, written: number) {
  const longContext = long ?? { aboveInputTokens: Number.POSITIVE_INFINITY, inputMultiplier: 1, outputUSDPerMillion: rates.output }
  const prompt = (input - cached - written) * rates.input + cached * channelRates.cachedInput + written * channelRates.cacheWrite
  const outputRate = longContext.outputUSDPerMillion ?? rates.output
  return (input > longContext.aboveInputTokens
    ? prompt * longContext.inputMultiplier + output * outputRate
    : prompt + output * rates.output) / 1_000_000
}
