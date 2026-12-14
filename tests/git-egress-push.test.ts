import { expect, test } from "bun:test"
import { installGitEgress } from "../src/git-egress-startup"
import { proxyGitRequest, type GitProxyScope } from "../src/git-egress"

const REAL = "ghp_real_agent_token_never_in_container"
const basic = (token: string) => "Basic " + btoa("x-access-token:" + token)
const push = (token: string) => new Request("http://git.aboiteau/acme/repo.git/git-receive-pack", {
  method: "POST", headers: { authorization: basic(token), "content-type": "application/x-git-receive-pack-request" }, body: "pack",
})

async function installed(operation: "fetch" | "push") {
  let scope: GitProxyScope | undefined
  const upstream: Request[] = []
  const ctx = { exports: { GitEgress: ({ props }: { props: { scope: GitProxyScope } }) => {
    scope = props.scope
    return { fetch: (request: Request) => proxyGitRequest(request, props.scope, {
      credential: async () => REAL,
      fetch: async (outbound) => { upstream.push(outbound); return new Response("ok") },
    }) }
  } } }
  let binding: { fetch(request: Request): Promise<Response> } | undefined
  const token = await installGitEgress(ctx, {
    async interceptOutboundHttp(_host: string, next: { fetch(request: Request): Promise<Response> }) { binding = next },
  }, "tenant:t:agent:a:C:1", operation)
  if (!token || !binding || !scope) throw new Error("install failed")
  return { token, binding, scope, upstream }
}

test("a fetch-scope grant is rejected for push", async () => {
  const { token, binding } = await installed("fetch")
  expect((await binding.fetch(push(token))).status).toBe(403)
})

test("a push-scope grant reaches the fake upstream with only the scoped header", async () => {
  const { token, binding, upstream } = await installed("push")
  expect(token).toMatch(/^gpx_/)
  const response = await binding.fetch(push(token))
  expect(response.status).toBe(200)
  expect(upstream).toHaveLength(1)
  expect(upstream[0]?.url).toBe("https://github.com/acme/repo.git/git-receive-pack")
  expect(upstream[0]?.headers.get("authorization")).toBe("Basic " + btoa("x-access-token:" + REAL))
  expect(upstream[0]?.headers.get("authorization")).not.toContain(token)
})

test("redirect refusal and fetch-scope push denial happen before upstream", async () => {
  let calls = 0
  const ctx = { exports: { GitEgress: ({ props }: { props: { scope: GitProxyScope } }) => ({
    fetch: (request: Request) => proxyGitRequest(request, props.scope, {
      credential: async () => REAL,
      fetch: async () => { calls++; return new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) },
    }),
  }) } }
  let binding: { fetch(request: Request): Promise<Response> } | undefined
  const token = await installGitEgress(ctx, {
    async interceptOutboundHttp(_h: string, next: { fetch(request: Request): Promise<Response> }) { binding = next },
  }, "tenant:t:agent:a:C:1", "push")
  if (!token || !binding) throw new Error("install failed")
  expect((await binding.fetch(push(token))).status).toBe(502)
  expect(calls).toBe(1)
})
