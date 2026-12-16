import { describe, expect, test } from "bun:test"
import { createNeutralClient } from "./neutral-client"
import {
  createRequestPacer, isRateLimitedError, isRateLimitedResponse, retryAfterDelayMs,
} from "./rate-limit"

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers })
}

describe("G1-C rate-limit handling", () => {
  test("recognizes only the Worker RATE_LIMITED 429 contract", () => {
    expect(isRateLimitedResponse(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } })).toBe(true)
    expect(isRateLimitedResponse(429, { code: "rate_limited" })).toBe(true)
    expect(isRateLimitedResponse(429, { ok: false, code: "quota_exceeded", error: "quota exceeded: containers" })).toBe(false)
    expect(isRateLimitedResponse(429, { error: "quota exceeded: containers", code: "quota_exceeded" })).toBe(false)
    expect(isRateLimitedResponse(409, { error: { code: "RATE_LIMITED" } })).toBe(false)
    expect(isRateLimitedResponse(429, { error: "request_failed" })).toBe(false)
    expect(isRateLimitedError(429, "RATE_LIMITED")).toBe(true)
    expect(isRateLimitedError(429, "quota_exceeded")).toBe(false)
  })

  test("honors Retry-After seconds/dates and bounds fallback backoff", () => {
    expect(retryAfterDelayMs("60", 1)).toBe(60_000)
    expect(retryAfterDelayMs("0", 1)).toBe(0)
    expect(retryAfterDelayMs("2.5", 1)).toBe(2_500)
    const now = Date.parse("2026-12-16T00:00:00.000Z")
    expect(retryAfterDelayMs("Wed, 16 Dec 2026 00:00:07 GMT", 1, undefined, now)).toBe(7_000)
    expect(retryAfterDelayMs(undefined, 1)).toBe(1_000)
    expect(retryAfterDelayMs(undefined, 2)).toBe(2_000)
    expect(retryAfterDelayMs("120", 1)).toBe(65_000)
  })

  test("paces sequential submissions without sleeping the first one", async () => {
    let time = 10_000
    const sleeps: number[] = []
    const pacer = createRequestPacer({
      intervalMs: 1_100,
      sleep: async ms => { sleeps.push(ms); time += ms },
      now: () => time,
    })
    await pacer.wait()
    expect(sleeps).toEqual([])
    time += 300
    await pacer.wait()
    expect(sleeps).toEqual([800])
    await pacer.wait()
    expect(sleeps).toEqual([800, 1_100])
  })

  test("retries staging RATE_LIMITED 429 respecting Retry-After and records diagnostics", async () => {
    let calls = 0
    const sleeps: number[] = []
    const client = createNeutralClient({
      baseUrl: "http://staging.invalid", token: "token",
      sleep: async ms => { sleeps.push(ms) },
      fetchImpl: async () => {
        calls += 1
        return calls === 1
          ? jsonResponse(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } }, { "retry-after": "2" })
          : jsonResponse(202, { ok: true, turn: { id: "turn_1" } })
      },
    })
    const result = await client.submit("conv", { text: "queued" })
    expect(result.status).toBe(202)
    expect(result.code).toBeUndefined()
    expect(result.attempts).toBe(2)
    expect(result.rateLimited).toBe(true)
    expect(result.retryAfter).toBe("2")
    expect(result.rateLimitWaitMs).toBe(2_000)
    expect(sleeps).toEqual([2_000])
    expect(calls).toBe(2)
  })

  test("does not retry or mask quota_exceeded 429", async () => {
    let calls = 0
    const sleeps: number[] = []
    const client = createNeutralClient({
      baseUrl: "http://staging.invalid", token: "token",
      sleep: async ms => { sleeps.push(ms) },
      fetchImpl: async () => {
        calls += 1
        return jsonResponse(429, { ok: false, error: "quota exceeded: containers", code: "quota_exceeded" }, { "retry-after": "60" })
      },
    })
    const result = await client.submit("conv", { text: "queued" })
    expect(result.status).toBe(429)
    expect(result.code).toBe("quota_exceeded")
    expect(result.attempts).toBe(1)
    expect(result.rateLimited).toBeUndefined()
    expect(sleeps).toEqual([])
    expect(calls).toBe(1)
  })

  test("bounds RATE_LIMITED retries and keeps the final rate-limited diagnostics", async () => {
    let calls = 0
    const sleeps: number[] = []
    const client = createNeutralClient({
      baseUrl: "http://staging.invalid", token: "token",
      sleep: async ms => { sleeps.push(ms) },
      rateLimit: { maxAttempts: 2 },
      fetchImpl: async () => {
        calls += 1
        return jsonResponse(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } }, { "retry-after": "1" })
      },
    })
    const result = await client.submit("conv", { text: "queued" })
    expect(result.status).toBe(429)
    expect(result.code).toBe("RATE_LIMITED")
    expect(result.attempts).toBe(2)
    expect(result.rateLimited).toBe(true)
    expect(result.retryAfter).toBe("1")
    expect(result.rateLimitWaitMs).toBe(1_000)
    expect(sleeps).toEqual([1_000])
    expect(calls).toBe(2)
  })
})
