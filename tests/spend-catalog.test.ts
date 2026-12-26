import { describe, expect, test } from "bun:test"
import {
  BUILT_IN_CATALOG_VERSION,
  CHANNEL_MODEL_REF,
  GUARANTEE_LABELS,
  builtInSpendCatalog,
  catalogUsageCostUSD,
  holdPricingCoversCost,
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
    for (const tiny of [Number.MIN_VALUE, 1e-12, 1e-6, 0.0001]) {
      expect(reservationUSDForBound(tiny)).toBe(0.001)
      expect(reservationUSDForBound(tiny)).toBeGreaterThanOrEqual(tiny)
    }
    for (const invalid of [-0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]) {
      expect(Number.isNaN(reservationUSDForBound(invalid))).toBe(true)
    }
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

  test("effective dates require strict calendar dates and explicit UTC/offset datetimes", () => {
    const validDates = [
      "2026-02-28",
      "2026-12-19T00:00:00Z",
      "2026-12-19T12:34:56.789+02:30",
      "2026-12-19T23:59:59-05:00",
    ]
    const invalidDates = [
      "2026-02-30",
      "2026-02-30T00:00:00Z",
      "2026-12-18T12:00:00",
      "2026-12-18 12:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-18T24:00:00Z",
      "2026-12-18T12:60:00Z",
      "2026-12-18T12:00:60Z",
      "2026-12-18T12:00:00+25:00",
      "2026-12-18T12:00:00+02:60",
    ]
    for (const date of validDates) {
      expect(parseSpendCatalog({
        schemaVersion: 1, catalogVersion: "v", entries: [entry({ effectiveFrom: date })],
      }).ok).toBe(true)
    }
    for (const date of invalidDates) {
      expect(parseSpendCatalog({
        schemaVersion: 1, catalogVersion: "v", entries: [entry({ effectiveFrom: date })],
      }).ok).toBe(false)
      expect(parseSpendCatalog({
        schemaVersion: 1, catalogVersion: "v", entries: [entry({ effectiveTo: date })],
      }).ok).toBe(false)
    }
    const item = entry({ effectiveFrom: "2026-12-19T00:00:00+02:00", effectiveTo: "2026-12-20T00:00:00Z" })
    const catalog = catalogWith([item])
    expect(resolveSpendEntry(catalog, "openai/model-a", Date.parse("2026-12-18T22:00:00Z")).kind).toBe("priced")
    expect(resolveSpendEntry(catalog, "openai/model-a", Date.parse("2026-12-18T21:59:59Z")))
      .toEqual({ kind: "unresolved", reason: "model_unknown" })
  })

  test("non-finite resolution instants fail closed", () => {
    const catalog = catalogWith([entry()])
    for (const at of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(resolveSpendEntry(catalog, "openai/model-a", at)).toEqual({ kind: "unresolved", reason: "model_unknown" })
    }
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
    const discounted = entry({
      ratesPerMillionTokens: { input: 10, output: 20 },
      limits: { contextWindow: 10, maxOutputTokens: 20 },
      modifiers: { longContext: { aboveInputTokens: 0, inputMultiplier: 0.5 }, markupMultiplier: 0.5 },
    })
    const floorBound = worstCaseBound(discounted)
    expect(floorBound).toMatchObject({ kind: "bounded", worstCaseUSD: (10 * 10 + 20 * 20) / 1_000_000 })
    expect(catalogUsageCostUSD(discounted, { input: 10, output: 20 })).toBe((10 * 10 + 20 * 20) / 1_000_000)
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
    expect(catalogUsageCostUSD(channel, { input: 10, output: 4_097 })).toBeUndefined()
    const free = entry({ ratesPerMillionTokens: { input: 0, output: 0 } })
    expect(catalogUsageCostUSD(free, { input: 1_000, output: 1_000 })).toBe(0)
    expect(catalogUsageCostUSD(free, { input: 1_000, output: 1_001 })).toBeUndefined()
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
    expect(parseSpendCatalog({ ...valid, extra: true } as never).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [{ ...entry(), extra: true } as never] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ ratesPerMillionTokens: { input: 1, output: 4, cachewrite: 1 } as never })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ limits: { contextWindow: 10, maxOutputTokens: 5, extra: 1 } as never })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ modifiers: { markUpMultiplier: 2 } as never })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ modifiers: { longContext: { aboveInputTokens: 0, inputMultiplier: 1, extra: 1 } as never } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ modifiers: { longContext: { aboveInputTokens: 0, inputMultiplier: 0.5 } } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ modifiers: { longContext: { aboveInputTokens: 0, inputMultiplier: 1, outputMultiplier: 0.5 } } })] }).ok).toBe(false)
    expect(parseSpendCatalog({ ...valid, entries: [entry({ modifiers: { markupMultiplier: 0.5 } })] }).ok).toBe(false)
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
    expect(parseHoldPricing({ ...pricing, guarantee: "admission-gate" })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, guarantee: "provider-attested" })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, basis: "legacy-fixed-hold" })).toBeUndefined()
    expect(parseHoldPricing({ ...pricing, basis: "legacy-fixed-hold", guarantee: "admission-gate" })).toBeDefined()
    expect(parseHoldPricing({ ...pricing, guarantee: "admission-ceiling" })).toBeDefined()
    expect(holdPricingCoversCost(pricing, reservationUSDForBound(pricing.worstCaseUSD))).toBe(true)
    expect(holdPricingCoversCost(pricing, reservationUSDForBound(pricing.worstCaseUSD) - 0.001)).toBe(false)
    expect(holdPricingCoversCost(pricing, Number.NaN)).toBe(false)
    const legacy = { ...pricing, basis: "legacy-fixed-hold" as const, guarantee: "admission-gate" as const }
    expect(holdPricingCoversCost(legacy, pricing.worstCaseUSD)).toBe(true)
    expect(holdPricingCoversCost(legacy, pricing.worstCaseUSD + 0.001)).toBe(false)
    expect(holdPricingCoversCost({ ...legacy, guarantee: "broker-pre-call" }, pricing.worstCaseUSD)).toBe(false)
  })

  test("guarantee labels state the mechanism and never present admission or broker holds as a provider cap", () => {
    expect(GUARANTEE_LABELS["admission-gate"]).toContain("Daily admission gate")
    expect(GUARANTEE_LABELS["admission-gate"]).toContain("not a provider spending cap")
    expect(GUARANTEE_LABELS["admission-ceiling"]).toContain("Admission exposure ceiling")
    expect(GUARANTEE_LABELS["admission-ceiling"]).toContain("refused before dispatch")
    expect(GUARANTEE_LABELS["broker-pre-call"]).toContain("broker pre-call gate")
    expect(GUARANTEE_LABELS["broker-pre-call"]).toContain("before dispatch")
    for (const level of ["admission-gate", "admission-ceiling", "broker-pre-call"] as const) {
      expect(GUARANTEE_LABELS[level].toLowerCase()).not.toMatch(/hard cap|guaranteed|provider-side cap/)
    }
    expect(GUARANTEE_LABELS["provider-attested"]).toContain("not verified")
    expect(GUARANTEE_LABELS["provider-attested"]).toContain("Aboiteau")
  })
})
