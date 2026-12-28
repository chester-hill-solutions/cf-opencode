import { describe, expect, test } from "bun:test"
import { providerCredentialCatalog } from "@chester-hill-solutions/credential-catalog"
import { CredentialUseError, useCredential, type CredentialAuditEvent, type CredentialBrokerDeps } from "../src/credential-broker"
import { CREDENTIAL_OPERATIONS, credentialOperations } from "../src/credential-operations"

const RESEND_KEY = "provider:resend:apiKey"
const CLOUDFLARE_KEY = "provider:cloudflare:apiToken"
const GITHUB_KEY = "provider:github:token"
const RESEND_SECRET = "re_secret_value_123"
const CLOUDFLARE_SECRET = "cf_secret_value_456"
const GITHUB_SECRET = "github_pat_secret_789"

function deps(
  values: Record<string, string>,
  respond: (url: URL, init?: RequestInit) => Response = () => Response.json({ ok: true }),
  operations: (provider: string) => readonly { method: string; path: string }[] = credentialOperations,
) {
  const calls: Array<{ url: URL; init?: RequestInit }> = []
  const reads: string[] = []
  const broker: CredentialBrokerDeps = {
    catalog: Object.values(providerCredentialCatalog),
    operations,
    read: async (key: string) => {
      reads.push(key)
      return values[key] ?? null
    },
    fetch: async (input: Request | string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({ url, init })
      return respond(url, init)
    },
  }
  return { calls, reads, broker }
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
      operations: credentialOperations,
      read: async () => RESEND_SECRET,
      fetch: async () => { throw new Error("network down") },
    }
    const down = await useCredential({ provider: "resend", path: "/domains" }, failed).catch((cause) => cause)
    expect(down).toBeInstanceOf(CredentialUseError)
    expect(down.status).toBe(502)
  })

  test("refuses a mutation outside the provider policy before reading the credential", async () => {
    const { broker, reads, calls } = deps({ [RESEND_KEY]: RESEND_SECRET })
    const denied = await useCredential({ provider: "resend", method: "POST", path: "/domains" }, broker)
      .catch((cause) => cause)
    expect(denied).toBeInstanceOf(CredentialUseError)
    expect(denied.status).toBe(403)
    expect(reads).toEqual([])
    expect(calls).toEqual([])
  })

  test("allows the named writes and matches a wildcard segment", async () => {
    const send = deps({ [RESEND_KEY]: RESEND_SECRET })
    await useCredential({ provider: "resend", method: "POST", path: "/emails", body: "{}" }, send.broker)
    expect(send.calls[0]?.url.toString()).toBe("https://api.resend.com/emails")

    const cancel = deps({ [RESEND_KEY]: RESEND_SECRET })
    await useCredential({ provider: "resend", method: "POST", path: "/emails/re_1/cancel" }, cancel.broker)
    expect(cancel.calls[0]?.url.toString()).toBe("https://api.resend.com/emails/re_1/cancel")

    const github = deps({ [GITHUB_KEY]: GITHUB_SECRET })
    await useCredential({ provider: "github", method: "PATCH", path: "/repos/o/r/issues/1", body: "{}" }, github.broker)
    expect(github.calls[0]?.url.toString()).toBe("https://api.github.com/repos/o/r/issues/1")
  })

  test("refuses delete on a repository and any operation without a policy", async () => {
    const github = deps({ [GITHUB_KEY]: GITHUB_SECRET })
    const deleted = await useCredential({ provider: "github", method: "DELETE", path: "/repos/o/r" }, github.broker)
      .catch((cause) => cause)
    expect(deleted).toBeInstanceOf(CredentialUseError)
    expect(deleted.status).toBe(403)

    const closed = deps({ [RESEND_KEY]: RESEND_SECRET }, undefined, () => [])
    const blocked = await useCredential({ provider: "resend", path: "/domains" }, closed.broker).catch((cause) => cause)
    expect(blocked).toBeInstanceOf(CredentialUseError)
    expect(blocked.status).toBe(403)
    expect(closed.reads).toEqual([])
  })

  test("records the attempt without the value, query string or body", async () => {
    const events: CredentialAuditEvent[] = []
    const { broker } = deps({ [RESEND_KEY]: RESEND_SECRET })
    broker.audit = (event) => { events.push(event) }
    await useCredential({
      provider: "resend",
      method: "POST",
      path: "/emails?trace=keep-out",
      body: JSON.stringify({ text: RESEND_SECRET }),
    }, broker)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      provider: "resend",
      method: "POST",
      path: "/emails",
      status: 200,
      outcome: "ok",
    })
    expect(events[0]?.durationMs).toBeGreaterThanOrEqual(0)
    const recorded = JSON.stringify(events[0])
    expect(recorded).not.toContain(RESEND_SECRET)
    expect(recorded).not.toContain("keep-out")
  })

  test("records a refusal and ignores a failing sink", async () => {
    const events: CredentialAuditEvent[] = []
    const { broker, reads, calls } = deps({ [RESEND_KEY]: RESEND_SECRET })
    broker.audit = (event) => {
      events.push(event)
      throw new Error("audit sink down")
    }
    const denied = await useCredential({ provider: "resend", method: "POST", path: "/domains" }, broker)
      .catch((cause) => cause)
    expect(denied).toBeInstanceOf(CredentialUseError)
    expect(denied.status).toBe(403)
    expect(events[0]).toMatchObject({ provider: "resend", method: "POST", path: "/domains", status: 403, outcome: "error" })
    expect(reads).toEqual([])
    expect(calls).toEqual([])
  })

  test("matches the pathname, not the query string", async () => {
    const { broker } = deps({ [RESEND_KEY]: RESEND_SECRET })
    const denied = await useCredential({ provider: "resend", method: "POST", path: "/domains?x=/emails" }, broker)
      .catch((cause) => cause)
    expect(denied).toBeInstanceOf(CredentialUseError)
    expect(denied.status).toBe(403)
  })
})

test("broker checks the method before the path and never overlaps wildcard literals", async () => {
  const { broker, reads } = deps({ [RESEND_KEY]: RESEND_SECRET }, undefined, () => [
    { method: "PUT", get path(): string { throw new Error("unreachable") } },
    { method: "post", path: "/a*ab*bc" },
  ])
  const input = { provider: "resend", method: "POST", path: "/aabc" }
  await expect(useCredential(input, broker)).rejects.toMatchObject({ status: 403 })
  expect(reads).toEqual([])
  await useCredential({ ...input, path: "/aabbc" }, broker)
  expect(reads).toEqual([RESEND_KEY])
})

test("the default broker shares its read rule and only enables the three approved providers", () => {
  expect(Object.keys(CREDENTIAL_OPERATIONS)).toEqual(["resend", "cloudflare", "github"])
  const read = credentialOperations("resend")[0]
  expect(read).toEqual({ method: "GET", path: "*" })
  expect(credentialOperations("cloudflare")[0]).toBe(read)
  expect(credentialOperations("github")[0]).toBe(read)
  expect(credentialOperations("github").map(rule => rule.method)).toEqual(["GET", "POST", "PUT", "PATCH"])
  expect(credentialOperations("google-search-console")).toEqual([])
  expect(credentialOperations("GitHub")).toEqual([])
})
