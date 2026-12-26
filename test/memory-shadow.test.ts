import { describe, expect, it } from "vitest"
import {
  MEMORY_SHADOW_KEY,
  MEMORY_SHADOW_LIMIT,
  ConversationMemoryShadow,
  memoryShadowFor,
  type MemoryShadowRecord,
} from "../src/conversation/memory-shadow"
import { DecisionUnavailable, rulesDecision, type DecisionPort } from "../src/decision"
import { parseMemoryShadowPricing } from "../src/conversation/memory-shadow"

function keyValueStorage(seed: Record<string, unknown> = {}) {
  const map = new Map<string, unknown>(Object.entries(seed))
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> { return map.get(key) as T | undefined },
    async put(key: string, value: unknown): Promise<void> { map.set(key, value) },
  } as unknown as DurableObjectStorage & { map: Map<string, unknown> }
}

const model = (probability: number): DecisionPort => ({
  async decide() {
    return { answers: { memory: { type: "noul", probability } }, model: "jev-1.13", inputTokens: 700 }
  },
})

const turn = { user: "we always deploy with --containers-rollout none", assistant: "noted" }

describe("memory shadow review", () => {
  it("records a provider verdict with probability, scope, tokens and latency", async () => {
    const storage = keyValueStorage()
    let clock = 1_000
    const shadow = new ConversationMemoryShadow({
      storage, model: () => model(0.97), rules: rulesDecision, now: () => (clock += 40),
    })
    await shadow.review(turn)
    const [record] = await shadow.list()
    expect(record).toMatchObject({
      source: "model", decision: "accept", probability: 0.97, model: "jev-1.13", inputTokens: 700,
    })
    expect(record?.latencyMs).toBeGreaterThan(0)
    expect(record).not.toHaveProperty("error")
  })

  it("falls back to the rules baseline and keeps the failure on the record", async () => {
    const storage = keyValueStorage()
    const broken: DecisionPort = { async decide() { throw new DecisionUnavailable("provider returned 529") } }
    const shadow = new ConversationMemoryShadow({
      storage,
      model: () => broken,
      rules: () => rulesDecision(),
      now: () => 2_000,
    })
    await shadow.review(turn)
    const [record] = await shadow.list()
    expect(record).toMatchObject({ source: "rules", error: "provider returned 529" })
    // The baseline answers the probability question only, so the verdict is its own.
    expect(record?.decision).toBe("accept")
    expect(record).not.toHaveProperty("scope")
  })

  it("does nothing without a configured provider", async () => {
    const storage = keyValueStorage()
    const shadow = new ConversationMemoryShadow({ storage, model: () => undefined, rules: rulesDecision })
    await shadow.review(turn)
    expect(storage.map.has(MEMORY_SHADOW_KEY)).toBe(false)
  })

  it("keeps the newest records and never exceeds the cap", async () => {
    const storage = keyValueStorage()
    let clock = 0
    const shadow = new ConversationMemoryShadow({
      storage, model: () => model(0.5), rules: rulesDecision, now: () => (clock += 1),
    })
    for (let i = 0; i < MEMORY_SHADOW_LIMIT + 5; i++) await shadow.review(turn)
    const records = await shadow.list()
    expect(records).toHaveLength(MEMORY_SHADOW_LIMIT)
    expect(records[0]?.at).toBeGreaterThan(records.at(-1)?.at ?? 0)
  })

  it("swallows a storage failure so settlement is never affected", async () => {
    const storage = {
      async get() { return [] },
      async put() { throw new Error("storage unavailable") },
    } as unknown as DurableObjectStorage
    const shadow = new ConversationMemoryShadow({ storage, model: () => model(0.99), rules: rulesDecision })
    await expect(shadow.review(turn)).resolves.toBeUndefined()
  })
})

const priceCard = JSON.stringify({
  inputUSDPerMillion: 1, outputUSDPerMillion: 4, maxInputTokens: 10_000, maxOutputTokens: 256,
})

function settingsSpend(options: { reserve?: () => Response } = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    calls.push({ path, body })
    if (path === "/usage/reserve") {
      return options.reserve?.() ?? Response.json({
        ok: true, reservationID: body.reservationID, date: "2026-12-18", priceVersion: (body.pricing as { priceVersion?: string })?.priceVersion,
      })
    }
    if (path === "/usage") {
      return Response.json({ ok: true, costUSD: body.costUSD, input: body.input, output: body.output })
    }
    if (path === "/usage/release") {
      return Response.json({
        ok: true, released: true,
        retirement: { conversationID: body.conversationID, reservationID: body.reservationID, date: body.date, reason: "released", retiredAt: 1 },
      })
    }
    return new Response(null, { status: 404 })
  }
  return { fetch, calls }
}

function configuredShadow(storage: DurableObjectStorage & { map: Map<string, unknown> }, settings: { fetch: typeof fetch }, env: Record<string, string | undefined> = {}) {
  return memoryShadowFor(storage, {
    DECISION_URL: "https://decision.test/v1/systemone", DECISION_API_KEY: "k", DECISION_MODEL: "jev-1.13",
    DECISION_PROVIDER_PRICE: priceCard, ...env,
  }, { conversationID: "conversation:memory-shadow", settings })
}

describe("memory shadow configuration", () => {
  it("is inert without both a URL and a key", async () => {
    const storage = keyValueStorage()
    const shadow = memoryShadowFor(storage, { DECISION_URL: "https://decision.test/v1/systemone" })
    await shadow.review(turn)
    expect(storage.map.has(MEMORY_SHADOW_KEY)).toBe(false)
  })

  it("disables model calls when pricing or budget authority is missing", async () => {
    const storage = keyValueStorage()
    const original = globalThis.fetch
    let providerCalls = 0
    globalThis.fetch = (async () => { providerCalls++; return Response.json({}) }) as typeof fetch
    try {
      const settings = settingsSpend()
      const noPrice = memoryShadowFor(storage, {
        DECISION_URL: "https://decision.test/v1/systemone", DECISION_API_KEY: "k",
      }, { conversationID: "conversation:memory-shadow", settings })
      const noBudget = memoryShadowFor(storage, {
        DECISION_URL: "https://decision.test/v1/systemone", DECISION_API_KEY: "k", DECISION_PROVIDER_PRICE: priceCard,
      })
      await noPrice.review(turn)
      await noBudget.review(turn)
    } finally {
      globalThis.fetch = original
    }
    expect(providerCalls).toBe(0)
    expect(storage.map.has(MEMORY_SHADOW_KEY)).toBe(false)
    expect(parseMemoryShadowPricing("not json", "jev-1.13")).toBeUndefined()
    expect(parseMemoryShadowPricing(JSON.stringify({ inputUSDPerMillion: 1, outputUSDPerMillion: 2, maxInputTokens: 0, maxOutputTokens: 10 }), "jev-1.13")).toBeUndefined()
  })

  it("records a bounded, priced call through a configured endpoint", async () => {
    const storage = keyValueStorage()
    const settings = settingsSpend()
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({
      model: "jev-1.13", answers: { memory: { noul: 0.2 } }, usage: { input_tokens: 700, output_tokens: 40 },
    }), { status: 200 })) as typeof fetch
    try {
      await configuredShadow(storage, settings).review(turn)
    } finally {
      globalThis.fetch = original
    }
    const records = storage.map.get(MEMORY_SHADOW_KEY) as MemoryShadowRecord[]
    expect(records[0]).toMatchObject({
      source: "model", decision: "reject", probability: 0.2, inputTokens: 700, outputTokens: 40,
      costUSD: (700 + 40 * 4) / 1_000_000, reservedUSD: 0.012,
      priceVersion: expect.stringContaining("decision-env-2026-12-18/jev-1.13"),
    })
    expect(settings.calls.map(call => call.path)).toEqual(["/usage/reserve", "/usage", "/usage/release"])
    expect(settings.calls[0]?.body).toMatchObject({
      conversationID: "conversation:memory-shadow", costUSD: 0.012,
      pricing: { kind: "memory-shadow", guarantee: "admission-ceiling", model: "decision/jev-1.13", worstCaseUSD: 0.011024 },
    })
  })

  it("does not call the provider when the reservation is denied or authority is unavailable", async () => {
    for (const response of [() => Response.json({ ok: false, code: "budget_exceeded" }, { status: 429 }), () => new Response(null, { status: 503 })]) {
      const storage = keyValueStorage()
      const settings = settingsSpend({ reserve: response })
      const original = globalThis.fetch
      let providerCalls = 0
      globalThis.fetch = (async () => { providerCalls++; return Response.json({ answers: {} }) }) as typeof fetch
      try {
        await configuredShadow(storage, settings).review(turn)
      } finally {
        globalThis.fetch = original
      }
      expect(providerCalls).toBe(0)
      const records = storage.map.get(MEMORY_SHADOW_KEY) as MemoryShadowRecord[]
      expect(records[0]).toMatchObject({ source: "rules", error: expect.stringContaining("memory filter") })
      expect(settings.calls.map(call => call.path)).toEqual(["/usage/reserve"])
    }
  })

  it("retains the hold and falls back to rules when usage is missing", async () => {
    const storage = keyValueStorage()
    const settings = settingsSpend()
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({
      model: "jev-1.13", answers: { memory: { noul: 0.97 } },
    }), { status: 200 })) as typeof fetch
    try {
      await configuredShadow(storage, settings).review(turn)
    } finally {
      globalThis.fetch = original
    }
    const records = storage.map.get(MEMORY_SHADOW_KEY) as MemoryShadowRecord[]
    expect(records[0]).toMatchObject({ source: "rules", error: "memory filter usage is unknown; reservation retained" })
    expect(settings.calls.map(call => call.path)).toEqual(["/usage/reserve"])
  })
})
