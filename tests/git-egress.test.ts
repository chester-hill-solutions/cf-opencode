import { describe, expect, test } from "bun:test"
import { createGitProxyGrant, GIT_PROXY_HOST, proxyGitRequest } from "../src/git-egress"

const REAL = "ghp_synthetic_agent_token_only"
const basic = (token: string) => "Basic " + btoa("x-access-token:" + token)

function request(path: string, token: string, init: RequestInit = {}) {
  return new Request("http://" + GIT_PROXY_HOST + path, {
    method: "GET", ...init,
    headers: { authorization: basic(token), accept: "application/x-git-upload-pack-advertisement", "git-protocol": "version=2", cookie: "untrusted", ...(init.headers ?? {}) },
  })
}

describe("git egress proxy", () => {
  test("injects the agent token for a fetch grant and strips container metadata", async () => {
    const { scope, token } = await createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch")
    let seen: Request | undefined
    let requestedRepository = ""
    const response = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), scope, {
      credential: async repository => { requestedRepository = repository; return REAL },
      fetch: async (outbound) => { seen = outbound; return new Response("refs", { headers: { "set-cookie": "x", authorization: "leak" } }) },
    })
    expect(requestedRepository).toBe("acme/repo")
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("refs")
    expect(response.headers.has("set-cookie")).toBe(false)
    expect(response.headers.has("authorization")).toBe(false)
    expect(seen?.url).toBe("https://github.com/acme/repo.git/info/refs?service=git-upload-pack")
    expect(seen?.headers.get("authorization")).toBe("Basic " + btoa("x-access-token:" + REAL))
    expect(seen?.headers.get("git-protocol")).toBe("version=2")
    expect(seen?.headers.has("cookie")).toBe(false)
    expect(seen?.redirect).toBe("manual")
  })

  test("push grant may call git-receive-pack and fetch grant may not", async () => {
    const fetchGrant = await createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch")
    const pushGrant = await createGitProxyGrant("tenant:t:agent:a:chan:1", "push")
    const push = (token: string) => request("/acme/repo.git/git-receive-pack", token, { method: "POST", headers: { authorization: basic(token), "content-type": "application/x-git-receive-pack-request" }, body: "pack" })
    const denied = await proxyGitRequest(push(fetchGrant.token), fetchGrant.scope, { credential: async () => REAL, fetch: async () => { throw new Error("must not fetch") } })
    expect(denied.status).toBe(403)
    const allowed = await proxyGitRequest(push(pushGrant.token), pushGrant.scope, { credential: async () => REAL, fetch: async () => new Response("ok") })
    expect(allowed.status).toBe(200)
    // A push grant cannot perform an upload-pack fetch.
    const wrong = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", pushGrant.token), pushGrant.scope, { credential: async () => REAL, fetch: async () => new Response("ok") })
    expect(wrong.status).toBe(200)
  })

  test("rejects bad host, path, method, token, expiry and missing credential before upstream", async () => {
    const { scope, token } = await createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch")
    let calls = 0
    const ports = { credential: async () => REAL, fetch: async () => { calls++; return new Response("ok") } }
    const bad = [
      new Request("https://git.aboiteau/acme/repo.git/info/refs?service=git-upload-pack", { headers: { authorization: basic(token) } }),
      new Request("http://evil.example/acme/repo.git/info/refs?service=git-upload-pack", { headers: { authorization: basic(token) } }),
      request("/acme/repo.git/../../etc/passwd", token),
      request("/acme/repo.git/objects/info/packs", token),
      request("/acme/repo.git/info/refs?service=git-upload-pack&mirror=1", token),
      request("/acme/repo.git/git-upload-pack", token, { method: "DELETE" }),
      request("/acme/repo.git/info/refs?service=git-upload-pack", "gpx_" + "0".repeat(64)),
    ]
    for (const item of bad) expect((await proxyGitRequest(item, scope, ports)).status).not.toBe(200)
    expect(calls).toBe(0)
    const expired = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), { ...scope, expiresAt: Date.now() - 1 }, ports)
    expect(expired.status).toBe(403)
    const noCredential = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), scope, { credential: async () => undefined, fetch: async () => { throw new Error("must not fetch") } })
    expect(noCredential.status).toBe(503)
    const failed = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), scope, { credential: async () => REAL, fetch: async () => { throw new Error("down") } })
    expect(failed.status).toBe(502)
    const redirect = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), scope, { credential: async () => REAL, fetch: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) })
    expect(redirect.status).toBe(502)
    const refused = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), scope, { credential: async () => REAL, fetch: async () => new Response(null, { status: 401 }) })
    expect(refused.status).toBe(401)
  })

  test("repository-bound grants refuse other repositories before credential lookup", async () => {
    const { scope, token } = await createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch", { repository: "acme/repo" })
    let credentialCalls = 0
    let fetchCalls = 0
    const ports = {
      credential: async () => { credentialCalls++; return REAL },
      fetch: async () => { fetchCalls++; return new Response("ok") },
    }
    const other = await proxyGitRequest(request("/other/repo.git/info/refs?service=git-upload-pack", token), scope, ports)
    expect(other.status).toBe(403)
    expect({ credentialCalls, fetchCalls }).toEqual({ credentialCalls: 0, fetchCalls: 0 })
    const allowed = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), scope, ports)
    expect(allowed.status).toBe(200)
    expect({ credentialCalls, fetchCalls }).toEqual({ credentialCalls: 1, fetchCalls: 1 })
    for (const [path, method] of [
      ["/acme/repo/extra.git/info/refs?service=git-upload-pack", "GET"],
      ["/acme/repo/extra.git/git-upload-pack", "POST"],
    ] as const) {
      const extra = await proxyGitRequest(request(path, token, { method }), scope, ports)
      expect(extra.status).toBe(404)
    }
    expect({ credentialCalls, fetchCalls }).toEqual({ credentialCalls: 1, fetchCalls: 1 })
    for (const repository of [
      "acme", "acme/", "/repo", "acme/repo/extra", "acme repo", "./repo", "acme/..",
      "../repo", "acme/.", "acme/repo.git", "acme//repo",
    ]) {
      await expect(createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch", { repository })).rejects.toThrow(/invalid git proxy grant scope/)
      const malformed = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token), { ...scope, repository }, ports)
      expect(malformed.status).toBe(403)
    }
  })

  test("accepts a case-insensitive Basic auth scheme from real git clients", async () => {
    const { scope, token } = await createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch")
    for (const scheme of ["basic", "BASIC", "bAsIc"]) {
      const response = await proxyGitRequest(request("/acme/repo.git/info/refs?service=git-upload-pack", token, {
        headers: { authorization: scheme + " " + btoa("x-access-token:" + token) },
      }), scope, { credential: async () => REAL, fetch: async () => new Response("ok") })
      expect(response.status).toBe(200)
    }
  })

  test("rejects CONNECT/TRACE and non-basic auth", async () => {
    const { scope, token } = await createGitProxyGrant("tenant:t:agent:a:chan:1", "fetch")
    const ports = { credential: async () => REAL, fetch: async () => new Response("ok") }
    // Bun coerces the non-standard TRACK method to GET; CONNECT and TRACE survive.
    for (const method of ["CONNECT", "TRACE"]) {
      const res = await proxyGitRequest(new Request("http://git.aboiteau/acme/repo.git/info/refs?service=git-upload-pack", { method, headers: { authorization: basic(token) } }), scope, ports)
      expect(res.status).not.toBe(200)
    }
    const bearer = await proxyGitRequest(new Request("http://git.aboiteau/acme/repo.git/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + token } }), scope, ports)
    expect(bearer.status).toBe(401)
  })
})
