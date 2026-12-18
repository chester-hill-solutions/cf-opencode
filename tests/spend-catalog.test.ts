import { describe, expect, test } from "bun:test"
import {
  BUILT_IN_CATALOG_VERSION,
  CHANNEL_MODEL_REF,
  GUARANTEE_LABELS,
  builtInSpendCatalog,
  catalogUsageCostUSD,
  holdPricingForBound,
  parseHoldPricing,
  parseSpendCatalog,
  reservationUSDForBound,
  resolveSpendEntry,
  sameHoldPricing,
  worstCaseBound,
  type SpendCatalog,
  type SpendCatalogEntry,
} from "../src/spend-catalog"

function entry(overrides: Partial<SpendCatalogEntry> = {}): SpendCatalogEntry {
  return {
    schemaVersion: 1,
    priceVersion: "test-catalog-2026-12-18/openai/model-a",
    providerID: "openai",
    modelID: "model-a",
    currency: "USD",
    source: "operator-override",
    sourceRef: "test",
    ratesPerMillionTokens: { input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 4 },
    limits: { contextWindow: 100_000, maxOutputTokens: 1_000 },
    ...overrides,
  }
}

function catalogWith(entries: SpendCatalogEntry[]): SpendCatalog {
  return { schemaVersion: 1, catalogVersion: "test-catalog-2026-12-18", entries }
}

describe("spend catalog resolution", () => {
  test("built-in channel entry is priced, versioned and bounded below the hold ceiling", () => {
    const resolved = resolveSpendEntry(builtInSpendCatalog(), CHANNEL_MODEL_REF)
    expect(resolved.kind).toBe("priced")
    if (resolved.kind !== "priced") return
    expect(resolved.priceVersion).toBe(BUILT_IN_CATALOG_VERSION + "/openai/gpt-6-luna")
    const bound = worstCaseBound(resolved.entry)
    expect(bound).toMatchObject({ kind: "bounded", worstCaseUSD: 0.265572 })
    expect(reservationUSDForBound(0.265572)).toBe(0.266)
    expect(reservationUSDForBound(0)).toBe(0)
  })

  test("unknown model, unknown variant and invalid refs fail closed", () => {
    const catalog = builtInSpendCatalog()
    expect(resolveSpendEntry(catalog, "openai/unknown-model")).toEqual({ kind: "unresolved", reason: "model_unknown" })
    expect(resolveSpendEntry(catalog, "openai/gpt-6-luna#fast")).toEqual({ kind: "unresolved", reason: "model_unknown" })
    expect(resolveSpendEntry(catalog, "not-a-model")).toEqual({ kind: "unresolved", reason: "invalid_model" })
    expect(resolveSpendEntry(catalog, "openai/")).toEqual({ kind: "unresolved", reason: "invalid_model" })
  })

  test("overlapping effective entries are ambiguous; expired or future entries do not resolve", () => {
    const base = entry()
    const catalog = catalogWith([
      entry({ priceVersion: "v1" }),
      entry({ priceVersion: "v2" }),
    ])
    expect(resolveSpendEntry(catalog, "openai/model-a")).toEqual({ kind: "unresolved", reason: "model_ambiguous" })
    const timed = catalogWith([entry({
      priceVersion: "v3", effectiveFrom: "2026-12-19", effectiveTo: "2026-12-20",
    })])
    expect(resolveSpendEntry(timed, "openai/model-a", Date.parse("2026-12-18T12:00:00Z")))
      .toEqual({ kind: "unresolved", reason: "model_unknown" })
    expect(resolveSpendEntry(timed, "openai/model-a", Date.parse("2026-12-19T12:00:00Z")).kind).toBe("priced")
    expect(resolveSpendEntry(timed, "openai/model-a", Date.parse("2026-12-21T00:00:00Z")))
      .toEqual({ kind: "unresolved", reason: "model_unknown" })
    expect(base.priceVersion).toBe("test-catalog-2026-12-18/openai/model-a")
  })

  test("variant entries resolve only for the matching variant", () => {
    const catalog = catalogWith([
      entry(),
      entry({ variant: "fast", priceVersion: "test-catalog/variant-fast" }),
    ])
    expect(resolveSpendEntry(catalog, "openai/model-a#fast")).toEqual({
      kind: "priced", entry: catalog.entries[1] as SpendCatalogEntry, priceVersion: "test-catalog/variant-fast",
    })
    expect(resolveSpendEntry(catalog, "openai/model-a").kind).toBe("priced")
  })
})

describe("worst-case bounds", () => {
  test("prices worst prompt rate, long context and output independently", () => {
    const item = entry({
      ratesPerMillionTokens: {
        input: 1, cachedInput: 0.2, cacheWrite: 2, output: 4, reasoning: 5, image: 6, fixedFee: 0.01,
      },
      limits: { contextWindow: 100_000, maxOutputTokens: 1_000, maxReasoningTokens: 100, maxImageTokens: 50 },
      modifiers: {
        longContext: { aboveInputTokens: 50_000, inputMultiplier: 3, outputMultiplier: 2 },
        markupMultiplier: 1.5,
      },
    })
    const bound = worstCaseBound(item)
    expect(bound.kind).toBe("bounded")
    if (bound.kind !== "bounded") return
    const expected = ((6 * 100_000 + 8 * 1_000 + 8 * 100 + 8 * 50) / 1_000_000 + 0.01) * 1.5
    expect(bound.worstCaseUSD).toBeCloseTo(expected, 12)
    expect(bound.basis.inputWorstRateUSDPerMillion).toBe(6)
    expect(bound.basis.outputWorstRateUSDPerMillion).toBe(8)
  })

  test("respects requested caps, free entries and rejects invalid/overflowing bounds", () => {
    const item = entry({ limits: { contextWindow: 10_000, maxOutputTokens: 500 } })
    const bound = worstCaseBound(item, { maxInputTokens: 2_000, maxOutputTokens: 100 })
    expect(bound).toMatchObject({ kind: "bounded" })
    if (bound.kind === "bounded") expect(bound.worstCaseUSD).toBeCloseTo((2_000 * 1.25 + 100 * 4) / 1_000_000)
    const free = entry({ ratesPerMillionTokens: { input: 0, output: 0 } })
    expect(worstCaseBound(free)).toMatchObject({ kind: "bounded", worstCaseUSD: 0 })
    expect(worstCaseBound(item, { maxInputTokens: 0 })).toEqual({ kind: "unbounded", reason: "invalid_limits" })
    const huge = entry({
      ratesPerMillionTokens: { input: 1e308, output: 1 },
      limits: { contextWindow: 1_000_000, maxOutputTokens: 1_000 },
    })
    expect(worstCaseBound(huge)).toEqual({ kind: "unbounded", reason: "overflow" })
  })

  test("catalog usage cost matches cache, long-context and boundary semantics", () => {
    const resolved = resolveSpendEntry(builtInSpendCatalog(), CHANNEL_MODEL_REF)
    if (resolved.kind !== "priced") throw new Error("missing channel entry")
    const channel = resolved.entry
    expect(catalogUsageCostUSD(channel, { input: 272_000, output: 20, cachedInput: 100, cacheWrite: 10 }))
      .toBe((271890 * 0.1 + 100 * 0.01 + 10 * 0.125 + 20 * 0.5) / 1_000_000)
    expect(catalogUsageCostUSD(channel, { input: 272_001, output: 20, cachedInput: 100, cacheWrite: 10 }))
      .toBe(((271891 * 0.1 + 100 * 0.01 + 10 * 0.125) * 2 + 20 * 0.75) / 1_000_000)
    expect(catalogUsageCostUSD(channel, { input: 1_050_001, output: 1 })).toBeUndefined()
    expect(catalogUsageCostUSD(channel, { input: 10, output: 1, cachedInput: 11 })).toBeUndefined()
    expect(catalogUsageCostUSD(channel, { input: -1, output: 1 })).toBeUndefined()
  })
})

describe("catalog validation and hold pricing", () => {
  test("malformed catalogs fail closed", () => {
    const valid = { schemaVersion: 1, catalogVersion: "v", entries: [entry()] }
    expect(parseSpendCatalog(valid).ok).toBe(true)
    expect(parseSpendCatalog({ ...valid, schemaVersion: 2 }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, catalogVersion: "" }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ currency: "EUR" as "USD" })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ ratesPerMillionTokens: { input: -1, output: 1 } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ ratesPerMillionTokens: { input: Number.NaN, output: 1 } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ limits: { contextWindow: 0, maxOutputTokens: 1 } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ limits: { contextWindow: 10, maxOutputTokens: 1, maxReasoningTokens: 11 } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ modifiers: { markupMultiplier: 0 } })] }).ok).toBe(false)
  })

  test("hold pricing metadata is strict, pinned and round-trips", () => {
    const item = entry()
    const bound = worstCaseBound(item, { maxInputTokens: 100, maxOutputTokens: 10 })
    if (bound.kind !== "bounded") throw new Error("expected bound")
    const pricing = holdPricingForBound({ entry: item, bound, kind: "broker-call", guarantee: "broker-pre-call", model: "openai/model-a" })
    expect(parseHoldPricing(pricing)).toEqual(pricing)
    expect(sameHoldPricing(parseHoldPricing(pricing), pricing)).toBe(true)
    expect(parseHoldPricing({ ...pricing, extra: true })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, kind: "unknown" })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, worstCaseUSD: -1 })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, model: "bare" })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, priceVersion: "bad space" })).toBeUndefined()
    expect(sameHoldPricing(pricing, { ...pricing, priceVersion: "other" })).toBe(false)
    expect(sameHoldPricing(undefined, pricing)).toBe(false)
  })

  test("guarantee labels never present admission or broker holds as a provider hard cap", () => {
    for (const level of ["admission-gate", "admission-ceiling", "broker-pre-call"] as const) {
      expect(GUARANTEE_LABELS[level].toLowerCase()).not.toContain("hard cap")
    }
    expect(GUARANTEE_LABELS["provider-attested"]).toContain("not verified")
  })
})
