import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createProviderProxyGrant, proxyProviderRequest } from "../src/provider-egress"
import { configureProviderProxyBase, providerProxyBaseURL } from "../src/provider-proxy-base"
import { localProviderProxy } from "../scripts/portable-provider-proxy"

const request = (token: string) => new Request("http://provider.aboiteau/v1/chat/completions", {
  method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify({ model: "portable", stream: true, messages: [] }),
})

test("portable provider base accepts only the default or loopback", () => {
  expect(configureProviderProxyBase(undefined)).toBe("http://provider.aboiteau")
  expect(configureProviderProxyBase("http://127.0.0.1:4010")).toBe("http://127.0.0.1:4010")
  for (const value of ["https://127.0.0.1:1", "http://evil.example", "http://127.0.0.1:1/path"]) {
    expect(() => configureProviderProxyBase(value)).toThrow()
  }
  configureProviderProxyBase(undefined)
  expect(providerProxyBaseURL()).toBe("http://provider.aboiteau")
})

test("upstream override and model mapping stream SSE through the scoped grant", async () => {
  const { scope, token } = await createProviderProxyGrant("portable", "portable")
  scope.expiresAt = Date.now() + 16 * 60_000
  let seen: Request | undefined
  const response = await proxyProviderRequest(request(token), scope, {
    credential: async () => "real-provider-key",
    upstream: "https://provider.example.test/v1/chat/completions",
    model: "real-model",
    fetch: async outbound => {
      seen = outbound
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close() } }),
        { headers: { "content-type": "text/event-stream" } })
    },
  })
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toBe("text/event-stream")
  expect(await response.text()).toContain("[DONE]")
  expect(seen?.url).toBe("https://provider.example.test/v1/chat/completions")
  expect(await seen?.json()).toMatchObject({ model: "real-model" })
  expect(seen?.headers.get("authorization")).toBe("Bearer real-provider-key")
})

test("expired, upstream failure and non-https overrides fail closed", async () => {
  const expired = await createProviderProxyGrant("portable", "portable")
  expired.scope.expiresAt = Date.now() - 1
  expect((await proxyProviderRequest(request(expired.token), expired.scope, {
    credential: async () => "key", fetch: async () => { throw new Error("must not fetch") },
  })).status).toBe(403)
  const { scope, token } = await createProviderProxyGrant("portable", "portable")
  const failed = await proxyProviderRequest(request(token), scope, {
    credential: async () => "key", upstream: "https://provider.example.test/v1/chat/completions",
    fetch: async () => { throw new Error("down") },
  })
  expect(failed.status).toBe(503)
  const invalid = await proxyProviderRequest(request(token), scope, {
    credential: async () => "key", upstream: "http://provider.example.test/v1/chat/completions",
    fetch: async () => new Response("ok"),
  })
  expect(invalid.status).toBe(503)
})

test("upstream redirects are returned as an unavailable response without following", async () => {
  const { scope, token } = await createProviderProxyGrant("portable", "portable")
  let requestSeen: Request | undefined
  const response = await proxyProviderRequest(request(token), scope, {
    credential: async () => "key",
    upstream: "https://provider.example.test/v1/chat/completions",
    fetch: async outbound => {
      requestSeen = outbound
      return new Response(null, { status: 302, headers: { location: "https://attacker.example/collect" } })
    },
  })
  expect(requestSeen?.redirect).toBe("manual")
  expect(response.status).toBe(502)
  expect(await response.text()).toContain("provider unavailable")
})

test("local proxy scrubs env and serves one aliased model", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-provider-proxy-"))
  process.env.ABOITEAU_PROVIDER_CREDENTIAL = "real-provider-key"
  process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
  const proxy = await localProviderProxy(root, "portable")
  try {
    expect(process.env.ABOITEAU_PROVIDER_CREDENTIAL).toBeUndefined()
    expect(process.env.ABOITEAU_PROVIDER_UPSTREAM).toBeUndefined()
    const models = await fetch(proxy.base + "/v1/models")
    expect(await models.json()).toEqual({ object: "list", data: [{ id: "portable", object: "model" }] })
    expect((await fetch(proxy.base + "/v1/unknown")).status).toBe(404)
  } finally { await proxy.close() }
})
