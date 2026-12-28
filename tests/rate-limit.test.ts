import { describe, expect, test } from "bun:test"
import { clientKey, enforceRateLimit } from "../src/rate-limit"

function request(headers: Record<string, string>): Request {
  return new Request("https://harness.test/api/conversations/demo/messages", { headers })
}

describe("clientKey", () => {
  test("prefers Cloudflare's authoritative client IP", () => {
    expect(
      clientKey(
        request({
          "cf-connecting-ip": "203.0.113.9",
          "x-real-ip": "198.51.100.4",
          "x-forwarded-for": "10.0.0.1, 10.0.0.2",
        }),
      ),
    ).toBe("203.0.113.9")
  })

  test("ignores caller-controlled IP headers", () => {
    expect(
      clientKey(request({ "x-real-ip": "198.51.100.4", "x-forwarded-for": "10.0.0.1" })),
    ).toBe("unknown")
    expect(clientKey(request({}))).toBe("unknown")
  })
})

describe("enforceRateLimit", () => {
  test("requires a binding for public and authenticated calls", async () => {
    for (const response of [
      await enforceRateLimit(undefined, request({}), "provider"),
      await enforceRateLimit(undefined, request({}), "auth:login"),
      await enforceRateLimit(undefined, request({}), "messages", { kind: "operator" }),
    ]) {
      expect(response?.status).toBe(503)
      expect(response?.headers.get("cache-control")).toBe("no-store")
      expect(await response?.json()).toMatchObject({ error: { code: "RATE_LIMIT_UNAVAILABLE" } })
    }
  })

  test("keys the limiter by scope and client", async () => {
    const keys: string[] = []
    const binding = {
      async limit(options: { key: string }) {
        keys.push(options.key)
        return { success: true }
      },
    }

    expect(
      await enforceRateLimit(binding, request({ "cf-connecting-ip": "203.0.113.9" }), "provider"),
    ).toBeUndefined()
    expect(keys).toEqual(["provider:203.0.113.9"])
  })

  test("authenticated callers sharing an IP exhaust independent buckets", async () => {
    const counts = new Map<string, number>()
    const keys: string[] = []
    const binding = {
      async limit({ key }: { key: string }) {
        keys.push(key)
        const count = (counts.get(key) ?? 0) + 1
        counts.set(key, count)
        return { success: count <= 1 }
      },
    }
    const caller = (userID: string) => ({ kind: "session" as const, userID })
    const sharedIP = request({ "cf-connecting-ip": "203.0.113.9" })

    expect(await enforceRateLimit(binding, sharedIP, "messages", caller("user-a"))).toBeUndefined()
    expect(await enforceRateLimit(binding, sharedIP, "messages", caller("user-a"))).toMatchObject({
      status: 429,
    })
    expect(await enforceRateLimit(binding, sharedIP, "messages", caller("user-b"))).toBeUndefined()
    expect(new Set(keys).size).toBe(2)
    expect(keys.every((key) => !key.includes("user-a") && !key.includes("user-b"))).toBe(true)
  })

  test("limits the same credential across addresses without pooling tenant keys or operators", async () => {
    const seen = new Set<string>()
    const binding = { async limit({ key }: { key: string }) {
      const success = !seen.has(key)
      seen.add(key)
      return { success }
    } }
    const send = (tenantID: string, id: string, ip: string) =>
      enforceRateLimit(binding, request({ "cf-connecting-ip": ip }), "messages", { kind: "apiKey", apiKey: { tenantID, id } })
    expect(await send("team-a", "first", "192.0.2.1")).toBeUndefined()
    expect((await send("team-a", "first", "192.0.2.2"))?.status).toBe(429)
    expect(await send("team-a", "second", "192.0.2.1")).toBeUndefined()
    expect(await send("team-b", "first", "192.0.2.1")).toBeUndefined()
    expect(await enforceRateLimit(binding, request({}), "messages", { kind: "operator" })).toBeUndefined()
    expect([...seen].every(key => /^messages:actor:v1:[a-f0-9]{64}$/.test(key))).toBe(true)
  })

  test("returns the CHS rate-limit contract when the limit is exhausted", async () => {
    const binding = {
      async limit() {
        return { success: false }
      },
    }

    const response = await enforceRateLimit(
      binding,
      request({ "cf-connecting-ip": "203.0.113.9" }),
      "messages", { kind: "operator" },
    )

    expect(response?.status).toBe(429)
    expect(response?.headers.get("ratelimit-limit")).toBe("60")
    expect(response?.headers.get("ratelimit-remaining")).toBe("0")
    expect(response?.headers.get("retry-after")).toBe("60")
    expect(await response?.json()).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests, please try again later.",
      },
    })
  })
})
