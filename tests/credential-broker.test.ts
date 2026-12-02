import { describe, expect, test } from "bun:test"
import { providerCredentialCatalog } from "@chester-hill-solutions/credential-catalog"
import { CredentialUseError, useCredential } from "../src/credential-broker"

const RESEND_KEY = "provider:resend:apiKey"
const CLOUDFLARE_KEY = "provider:cloudflare:apiToken"
const RESEND_SECRET = "re_secret_value_123"
const CLOUDFLARE_SECRET = "cf_secret_value_456"

function deps(values: Record<string, string>, respond: (url: URL, init?: RequestInit) => Response = () => Response.json({ ok: true })) {
  const calls: Array<{ url: URL; init?: RequestInit }> = []
  return {
    calls,
    broker: {
      catalog: Object.values(providerCredentialCatalog),
      read: async (key: string) => values[key] ?? null,
      fetch: async (input: Request | string | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        calls.push({ url, init })
        return respond(url, init)
      },
    },
  }
}

describe("credential broker", () => {
  test("attaches a bearer credential and redacts it from the response", async () => {
    const { calls, broker } = deps({ [RESEND_KEY]: RESEND_SECRET }, () => new Response(
      JSON.stringify({ key: RESEND_SECRET, ok: true }),
      { headers: { "content-type": "application/json" } },
    ))
    const result = await useCredential({ provider: "resend", method: "GET", path: "/domains?limit=1" }, broker)
    expect(calls[0]?.url.toString()).toBe("https://api.resend.com/domains?limit=1")
    expect((calls[0]?.init?.headers as Headers).get("authorization")).toBe(`Bearer ${RESEND_SECRET}`)
    expect(result).toEqual({ status: 200, contentType: "application/json", body: JSON.stringify({ key: "[redacted]", ok: true }) })
  })

  test("attaches a descriptor header credential", async () => {
    const { calls, broker } = deps({ [CLOUDFLARE_KEY]: CLOUDFLARE_SECRET })
    await useCredential({ provider: "cloudflare", path: "/client/v4/user/tokens/verify" }, broker)
    expect(calls[0]?.url.toString()).toBe("https://api.cloudflare.com/client/v4/user/tokens/verify")
    expect((calls[0]?.init?.headers as Headers).get("authorization")).toBe(`Bearer ${CLOUDFLARE_SECRET}`)
  })

  test("refuses unknown providers and missing credentials without a value", async () => {
    const unknown = await useCredential({ provider: "nope", path: "/" }, deps({}).broker).catch((error) => error)
    expect(unknown).toBeInstanceOf(CredentialUseError)
    expect(unknown.status).toBe(404)

    const missing = await useCredential({ provider: "resend", path: "/domains" }, deps({}).broker).catch((error) => error)
    expect(missing).toBeInstanceOf(CredentialUseError)
    expect(missing.status).toBe(409)
    expect(JSON.stringify(missing)).not.toContain("secret")
  })

  test("refuses OAuth2 until its token exchange is implemented", async () => {
    const result = await useCredential({ provider: "google-search-console", path: "/" }, deps({}).broker).catch((error) => error)
    expect(result).toBeInstanceOf(CredentialUseError)
    expect(result.status).toBe(501)
  })

  test("refuses an absolute URL, another host, a bad method and a body on GET", async () => {
    const cases = [
      { provider: "resend", path: "https://evil.example/steal" },
      { provider: "resend", path: "//evil.example/steal" },
      { provider: "resend", path: "/domains", method: "TRACE" },
      { provider: "resend", path: "/domains", body: "{}" },
    ]
    for (const input of cases) {
      const error = await useCredential(input, deps({ [RESEND_KEY]: RESEND_SECRET }).broker).catch((cause) => cause)
      expect(error).toBeInstanceOf(CredentialUseError)
      expect([400, 405]).toContain(error.status)
    }
  })

  test("strips caller authorization and refuses it", async () => {
    const error = await useCredential({
      provider: "resend",
      path: "/domains",
      headers: { authorization: "Bearer attacker" },
    }, deps({ [RESEND_KEY]: RESEND_SECRET }).broker).catch((cause) => cause)
    expect(error).toBeInstanceOf(CredentialUseError)
    expect(error.status).toBe(400)
  })

  test("refuses a redirect instead of following it", async () => {
    const { broker } = deps({ [RESEND_KEY]: RESEND_SECRET }, () => new Response(null, {
      status: 302,
      headers: { location: "https://evil.example/" },
    }))
    const error = await useCredential({ provider: "resend", path: "/domains" }, broker).catch((cause) => cause)
    expect(error).toBeInstanceOf(CredentialUseError)
    expect(error.status).toBe(502)
  })

  test("refuses an oversized response and a network failure", async () => {
    const oversized = deps({ [RESEND_KEY]: RESEND_SECRET }, () => new Response("x".repeat(65 * 1024)))
    const large = await useCredential({ provider: "resend", path: "/domains" }, oversized.broker).catch((cause) => cause)
    expect(large).toBeInstanceOf(CredentialUseError)
    expect(large.status).toBe(502)

    const failed = {
      catalog: Object.values(providerCredentialCatalog),
      read: async () => RESEND_SECRET,
      fetch: async () => { throw new Error("network down") },
    }
    const down = await useCredential({ provider: "resend", path: "/domains" }, failed).catch((cause) => cause)
    expect(down).toBeInstanceOf(CredentialUseError)
    expect(down.status).toBe(502)
  })
})
