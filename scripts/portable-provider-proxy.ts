import type { StandaloneProviderDispatch } from "./standalone-session-recovery"
import { scopedProviderSend } from "../src/provider-channel/scoped-provider-call"
import { parseConversationKey } from "../src/tenancy"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { createProviderProxyGrant, proxyProviderRequest, type ProviderProxyScope } from "../src/provider-egress"
import { configureProviderProxyBase } from "../src/provider-proxy-base"

function credential(root: string): string {
  const value = process.env.ABOITEAU_PROVIDER_CREDENTIAL
  delete process.env.ABOITEAU_PROVIDER_CREDENTIAL
  if (value) return value
  const path = process.env.ABOITEAU_PROVIDER_CREDENTIAL_FILE
  delete process.env.ABOITEAU_PROVIDER_CREDENTIAL_FILE
  if (!path) throw new Error("Portable provider proxy requires a credential")
  const real = realpathSync(path), scopeRoot = realpathSync(root)
  if (real === scopeRoot || real.startsWith(scopeRoot + "/")) throw new Error("Provider credential file must live outside the checkout")
  const stat = lstatSync(real)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Provider credential file must be a private file")
  return readFileSync(real, "utf8").trim()
}

// The session already owns the dated hold and meters the durable OpenCode
// usage log. Never release or add a second charge from an HTTP response.
function boundSend(owner: StandaloneProviderDispatch, model: string, open: () => boolean) {
  const principal = parseConversationKey(owner.conversationID)
  if (!principal || !owner.active()) throw new Error("Invalid provider activation")
  const gate = scopedProviderSend({ conversationID: owner.conversationID, principal, model, audience: "provider",
    operationID: owner.operationID, revision: owner.generation }, owner.claim)
  return async (request: Request) => {
    if (!await gate.beforeSend() || !owner.active() || !open()) return new Response(null, { status: 403 })
    return fetch(request)
  }
}

/** Loopback provider proxy for the packaged host. Worker path is untouched. */
export async function localProviderProxy(root: string, alias = "portable", owner?: StandaloneProviderDispatch) {
  const secret = credential(root)
  const upstream = process.env.ABOITEAU_PROVIDER_UPSTREAM
  const model = process.env.ABOITEAU_PROVIDER_MODEL
  delete process.env.ABOITEAU_PROVIDER_UPSTREAM
  delete process.env.ABOITEAU_PROVIDER_MODEL
  if (!upstream) throw new Error("Portable provider proxy requires ABOITEAU_PROVIDER_UPSTREAM")
  const { scope: initialScope, token } = await createProviderProxyGrant(owner?.conversationID ?? "portable", alias)
  initialScope.expiresAt = Date.now() + 24 * 60 * 60_000
  let scope: ProviderProxyScope | undefined = initialScope
  const send = owner ? boundSend(owner, alias, () => !!scope) : fetch
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 255,
    async fetch(request) {
      if (!scope) return new Response(null, { status: 503 })
      const url = new URL(request.url)
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [{ id: alias, object: "model" }] }, { headers: { "cache-control": "no-store" } })
      }
      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
      const headers = new Headers(request.headers)
      headers.delete("host"); headers.delete("content-length")
      const rewritten = new Request("http://provider.aboiteau/v1/chat/completions", { method: "POST", headers, body: request.body })
      return proxyProviderRequest(rewritten, scope, {
        credential: async () => secret,
        fetch: outbound => scope ? send(outbound) : Promise.resolve(new Response(null, { status: 403 })),
        upstream,
        ...(model ? { model } : {}),
      })
    },
  })
  const base = configureProviderProxyBase(`http://127.0.0.1:${server.port}`)
  delete process.env.GIT_PROXY_BASE_URL
  delete process.env.ABOITEAU_PROVIDER_PROXY_BASE_URL
  return { base, token, alias,
    async close() { scope = undefined; await server.stop(true); configureProviderProxyBase(undefined) } }
}
