import type { Env } from "./env"
import { brokerEnabled, enabledModes } from "./provider-channel/keys"
import { channelRates } from "./provider-channel/pricing"

type Read = (path: "/usage/today" | "/get") => Promise<Response>
const headers = { "cache-control": "private, no-store" }
const unavailable = () => Response.json({ error: "Usage is unavailable." }, { status: 503, headers })

/** Price discovery never supplies authorization or reserves spending. The ledger remains authoritative. */
export function requestPricing(env: Env, read: Read) {
  const prices = {
    currency: "USD",
    // No subscription authority is connected. Model pricing is independent of any future plan.
    plan: null,
    providerChannelPerMillionTokens: enabledModes(env).model || brokerEnabled(env) ? channelRates : null,
  }
  return {
    prices,
    async usage(url: URL) {
      try {
        const [today, current] = await Promise.all([read("/usage/today"), read("/get")])
        if (!today.ok || !current.ok) return unavailable()
        const [totals, { dailyBudgetUSD }] = await Promise.all([today.json<Record<string, unknown>>(), current.json<{ dailyBudgetUSD: number }>()])
        if (!Number.isFinite(dailyBudgetUSD) || dailyBudgetUSD < 0) return unavailable()
        const pricing = url.searchParams.get("include") === "pricing" ? prices : undefined
        return Response.json({ ...totals, budgetUSD: dailyBudgetUSD, pricing }, { headers })
      } catch { return unavailable() }
    },
  }
}
