import { expect, it } from "vitest"
import { env, SELF } from "cloudflare:test"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  return { p50: at(0.5), p95: at(0.95), min: sorted[0]!, max: sorted[sorted.length - 1]! }
}

async function measure(url: string, headers: Record<string, string> = {}, count = 50): Promise<number[]> {
  const samples: number[] = []
  for (let i = 0; i < count; i++) {
    const start = performance.now()
    const res = await SELF.fetch(url, { headers })
    await res.text()
    samples.push(performance.now() - start)
  }
  return samples
}

it("keeps Worker and DO overhead low", async () => {
  const health = stats(await measure("https://harness.test/health"))
  const state = stats(await measure("https://harness.test/api/conversations/" + encodeURIComponent(defaultConversationKey("latency")), await defaultTenantAuth(env)))

  console.log(
    `health p50=${health.p50.toFixed(1)}ms p95=${health.p95.toFixed(1)}ms · ` +
      `DO state p50=${state.p50.toFixed(1)}ms p95=${state.p95.toFixed(1)}ms`,
  )

  // p95 under parallel test load is dominated by the local runtime's CPU
  // contention, not Worker overhead. Keep a generous ceiling so this stays a
  // regression guard rather than a flaky benchmark.
  expect(health.p95).toBeLessThan(250)
  expect(state.p95).toBeLessThan(400)
})
