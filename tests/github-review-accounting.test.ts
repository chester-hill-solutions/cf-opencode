import { describe, expect, test } from "bun:test"
import {
  GitHubReviewAccounting,
  gitHubReviewPricing,
  gitHubReviewReserveCost,
  gitHubReviewUsageCost,
  parseGitHubReviewProviderConfig,
} from "../src/conversation/github-review-accounting"

const config = {
  model: "gpt-review",
  inputUSDPerMillion: 2,
  cachedInputUSDPerMillion: 0.5,
  outputUSDPerMillion: 8,
}

describe("GitHub review accounting config and pricing", () => {
  test("parses a bounded deployment config and rejects untrusted values", () => {
    expect(parseGitHubReviewProviderConfig(JSON.stringify(config))).toEqual(config)
    expect(parseGitHubReviewProviderConfig(undefined)).toBeUndefined()
    expect(parseGitHubReviewProviderConfig("not json")).toBeUndefined()
    expect(parseGitHubReviewProviderConfig(JSON.stringify({ ...config, model: "../bad" }))).toBeUndefined()
    expect(parseGitHubReviewProviderConfig(JSON.stringify({ ...config, inputUSDPerMillion: 0 }))).toBeUndefined()
    expect(parseGitHubReviewProviderConfig(JSON.stringify({ ...config, cachedInputUSDPerMillion: 3 }))).toBeUndefined()
    expect(parseGitHubReviewProviderConfig(JSON.stringify({ ...config, extra: "ignored?" }))).toBeUndefined()
    expect(parseGitHubReviewProviderConfig("x".repeat(513))).toBeUndefined()
  })

  test("prices the conservative reserve and actual cached versus uncached usage", () => {
    expect(gitHubReviewReserveCost(config)).toBeCloseTo((140_000 * 2 + 4_096 * 8) / 1_000_000)
    expect(gitHubReviewUsageCost(config, {
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 40 },
    })).toEqual({
      costUSD: (60 * 2 + 40 * 0.5 + 20 * 8) / 1_000_000,
      input: 100,
      output: 20,
    })
    expect(() => gitHubReviewUsageCost(config, {
      prompt_tokens: 10,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 11 },
    })).toThrow()
  })
})

describe("GitHubReviewAccounting", () => {
  test("uses the synthetic owner and stable reservation source for all requests", async () => {
    const calls: Array<{ url: string | URL | Request; init?: RequestInit }> = []
    const settings = {
      async fetch(url: string | URL | Request, init?: RequestInit) {
        calls.push({ url, init })
        if (String(url).endsWith("/reserve")) {
          return Response.json({ ok: true, reservationID: "review-1", date: "2026-11-23" })
        }
        if (String(url).endsWith("/usage")) {
          return Response.json({ ok: true, costUSD: 0.01, input: 100, output: 20 })
        }
        return Response.json({
          ok: true,
          released: true,
          retirement: {
            conversationID: "conv-1:github-review",
            reservationID: "review-1",
            date: "2026-11-23",
            reason: "released",
            retiredAt: 123,
          },
        })
      },
    }
    const accounting = new GitHubReviewAccounting("conv-1", settings)

    expect(await accounting.reserve("review-1", 0.1)).toEqual({ kind: "granted", date: "2026-11-23" })
    expect(await accounting.reserve("review-1", 0.1)).toEqual({ kind: "granted", date: "2026-11-23" })
    expect(await accounting.record("review-1", "2026-11-23", { costUSD: 0.01, input: 100, output: 20 })).toBe(true)
    expect(await accounting.record("review-1", "2026-11-23", { costUSD: 0.01, input: 100, output: 20 })).toBe(true)
    expect(await accounting.release("review-1", "2026-11-23")).toBe(true)
    expect(calls.map((call) => String(call.url))).toEqual([
      "https://settings/usage/reserve",
      "https://settings/usage/reserve",
      "https://settings/usage",
      "https://settings/usage",
      "https://settings/usage/release",
    ])
    expect(calls.map((call) => JSON.parse(String(call.init?.body)))).toEqual([
      { conversationID: "conv-1:github-review", reservationID: "review-1", costUSD: 0.1 },
      { conversationID: "conv-1:github-review", reservationID: "review-1", costUSD: 0.1 },
      {
        conversationID: "conv-1:github-review",
        sessionID: "github-review",
        sourceID: "review-1",
        date: "2026-11-23",
        costUSD: 0.01,
        input: 100,
        output: 20,
      },
      {
        conversationID: "conv-1:github-review",
        sessionID: "github-review",
        sourceID: "review-1",
        date: "2026-11-23",
        costUSD: 0.01,
        input: 100,
        output: 20,
      },
      { conversationID: "conv-1:github-review", reservationID: "review-1", date: "2026-11-23" },
    ])
  })

  test("distinguishes definitive budget denial from retryable outcomes", async () => {
    const accountingWith = (response: Response) => new GitHubReviewAccounting("c", {
      async fetch() { return response },
    })
    expect(await accountingWith(Response.json({}, { status: 429 })).reserve("r", 0.1)).toEqual({ kind: "denied" })
    expect(await accountingWith(Response.json({}, { status: 409 })).reserve("r", 0.1)).toEqual({ kind: "retry" })
    expect(await accountingWith(Response.json({ code: "invalid_pricing" }, { status: 400 })).reserve("r", 0.1))
      .toEqual({ kind: "invalid_pricing" })
    expect(await accountingWith(Response.json({ code: "invalid_reservation_input" }, { status: 400 })).reserve("r", 0.1))
      .toEqual({ kind: "retry" })
    expect(await accountingWith(Response.json({ ok: true, reservationID: "wrong", date: "2026-11-23" }))
      .reserve("r", 0.1)).toEqual({ kind: "retry" })
  })

  test("rejects malformed usage and mismatched retirement acknowledgements", async () => {
    const usage = new GitHubReviewAccounting("c", { async fetch() { return Response.json({ ok: true }) } })
    expect(await usage.record("r", "2026-11-23", { costUSD: 1, input: 2, output: 3 })).toBe(false)

    const release = new GitHubReviewAccounting("c", {
      async fetch() {
        return Response.json({
          ok: true,
          released: true,
          retirement: {
            conversationID: "some-other-owner:github-review",
            reservationID: "r",
            date: "2026-11-23",
            reason: "released",
            retiredAt: 123,
          },
        })
      },
    })
    expect(await release.release("r", "2026-11-23")).toBe(false)
  })
})

describe("GitHub review catalog pricing", () => {
  test("pins the configured rates into a versioned hold bound and sends it on reserve", async () => {
    const quote = gitHubReviewPricing(config)
    expect(quote).toBeDefined()
    if (!quote) return
    expect(quote.priceVersion).toBe("github-review-env-2026-12-18/gpt-review/2/0.5/8")
    expect(quote.worstCaseUSD).toBeCloseTo((140_000 * 2 + 4_096 * 8) / 1_000_000)
    expect(quote.reservedUSD).toBe(0.313)
    expect(quote.pricing).toEqual({
      kind: "github-review", guarantee: "broker-pre-call", model: "openai/gpt-review",
      priceVersion: quote.priceVersion, worstCaseUSD: quote.worstCaseUSD, basis: "catalog-worst-case-v1",
    })
    const calls: Array<{ body: Record<string, unknown> }> = []
    const accounting = new GitHubReviewAccounting("conv-1", {
      async fetch(_url, init) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        calls.push({ body })
        return Response.json({ ok: true, reservationID: body.reservationID, date: "2026-12-18" })
      },
    })
    expect(await accounting.reserve("review-1", quote.reservedUSD, quote.pricing)).toEqual({ kind: "granted", date: "2026-12-18" })
    expect(calls[0]?.body).toMatchObject({
      conversationID: "conv-1:github-review", reservationID: "review-1", costUSD: 0.313,
      pricing: quote.pricing,
    })
  })

  test("rejects usage above the declared token caps", () => {
    expect(() => gitHubReviewUsageCost(config, { prompt_tokens: 140_001, completion_tokens: 0 })).toThrow()
    expect(() => gitHubReviewUsageCost(config, { prompt_tokens: 10, completion_tokens: 4_097 })).toThrow()
  })
})
