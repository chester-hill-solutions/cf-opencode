import type { Env } from "./env"
import { brokerEnabled, enabledModes } from "./provider-channel/keys"
import { channelRates } from "./provider-channel/pricing"
import { GUARANTEE_LABELS, builtInSpendCatalog } from "./spend-catalog"

type Read = (path: "/usage/today" | "/get" | "/usage/exposure") => Promise<Response>
const headers = { "cache-control": "private, no-store" }
const unavailable = () => Response.json({ error: "Usage is unavailable." }, { status: 503, headers })

interface ExposureData {
  worstCaseReservedUSD: number
  overshootUSD: number | null
  overshootCount: number | null
  holds: { total: number; priced: number; legacy: number } | null
  priceVersions: string[]
}

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function optionalAmount(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null
  return amount(value)
}

function parseHoldCounts(value: unknown): ExposureData["holds"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const counts = value as Record<string, unknown>
  const total = amount(counts.total)
  const priced = amount(counts.priced)
  const legacy = amount(counts.legacy)
  if (total === undefined || priced === undefined || legacy === undefined) return null
  return { total, priced, legacy }
}

function parsePriceVersions(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string").slice(0, 64)
}

function parseExposure(value: unknown): ExposureData | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  const worstCaseReservedUSD = amount(body.worstCaseReservedUSD)
  const overshootUSD = optionalAmount(body.overshootUSD)
  const overshootCount = optionalAmount(body.overshootCount)
  if (worstCaseReservedUSD === undefined || overshootUSD === undefined || overshootCount === undefined) return undefined
  return {
    worstCaseReservedUSD, overshootUSD, overshootCount,
    holds: parseHoldCounts(body.holds), priceVersions: parsePriceVersions(body.priceVersions),
  }
}

async function readExposure(read: Read): Promise<ExposureData | undefined> {
  try {
    const response = await read("/usage/exposure")
    if (!response.ok) return undefined
    return parseExposure(await response.json())
  } catch {
    return undefined
  }
}

function exposureAmounts(totals: Record<string, unknown>, exposure: ExposureData | undefined) {
  const reserved = amount(totals.reservedUSD) ?? 0
  return {
    actualUSD: amount(totals.costUSD) ?? 0,
    reservedUSD: reserved,
    worstCaseReservedUSD: exposure ? exposure.worstCaseReservedUSD : reserved,
    admittedUSD: amount(totals.admittedUSD) ?? 0,
    overshootUSD: exposure ? exposure.overshootUSD : null,
    overshootCount: exposure ? exposure.overshootCount : null,
    holds: exposure ? exposure.holds : null,
    priceVersions: exposure ? exposure.priceVersions : [],
    exposureStatus: exposure ? "live" : "unavailable",
  }
}

function exposureContext(totals: Record<string, unknown>, catalogVersion: string) {
  return {
    unknown: {
      acknowledgedCount: amount(totals.unknownReconciliationCount) ?? 0,
      historicalUsageUnreconciled: Boolean(totals.historicalUsageUnreconciled),
    },
    guarantee: {
      level: "admission-gate",
      label: GUARANTEE_LABELS["admission-gate"],
      providerSideCap: "not-attested",
    },
    catalogVersion,
  }
}

function exposureView(totals: Record<string, unknown>, exposure: ExposureData | undefined, catalogVersion: string) {
  return { ...exposureAmounts(totals, exposure), ...exposureContext(totals, catalogVersion) }
}

/** Price discovery never supplies authorization or reserves spending. The ledger remains authoritative. */
export function requestPricing(env: Env, read: Read) {
  const catalog = builtInSpendCatalog()
  const prices = {
    currency: "USD",
    // No subscription authority is connected. Model pricing is independent of any future plan.
    plan: null,
    providerChannelPerMillionTokens: enabledModes(env).model || brokerEnabled(env) ? channelRates : null,
    priceCatalog: { version: catalog.catalogVersion, entries: catalog.entries },
  }
  return {
    prices,
    async usage(url: URL) {
      try {
        const [today, current, exposure] = await Promise.all([
          read("/usage/today"), read("/get"), readExposure(read),
        ])
        if (!today.ok || !current.ok) return unavailable()
        const [totals, { dailyBudgetUSD }] = await Promise.all([
          today.json<Record<string, unknown>>(), current.json<{ dailyBudgetUSD: number }>(),
        ])
        if (!Number.isFinite(dailyBudgetUSD) || dailyBudgetUSD < 0) return unavailable()
        const pricing = url.searchParams.get("include") === "pricing" ? prices : undefined
        const view = exposureView(totals, exposure, catalog.catalogVersion)
        return Response.json({ ...totals, budgetUSD: dailyBudgetUSD, exposure: view, pricing }, { headers })
      } catch { return unavailable() }
    },
  }
}
