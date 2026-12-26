import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { proxyGitRequest, type GitProxyScope } from "../src/git-egress"
import { configureGitProxyBase } from "../src/git-clone-env"

function gitCredential(root: string): string | undefined {
  const value = process.env.ABOITEAU_GIT_CREDENTIAL
  delete process.env.ABOITEAU_GIT_CREDENTIAL
  if (value) return value
  const path = process.env.ABOITEAU_GIT_CREDENTIAL_FILE
  delete process.env.ABOITEAU_GIT_CREDENTIAL_FILE
  if (!path) return undefined
  const real = realpathSync(path), scopeRoot = realpathSync(root)
  if (real === scopeRoot || real.startsWith(scopeRoot + "/")) throw new Error("Git credential file must live outside the checkout")
  const stat = lstatSync(real)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Git credential file must be a private file")
  return readFileSync(real, "utf8").trim()
}

/** Loopback proxy that accepts only a host-issued gpx_ grant and injects the
 * operator credential at the boundary. Credentials are read once and scrubbed. */
export function localGitProxy(root: string, owner?: { conversationID: string; active(): boolean }) {
  const credential = gitCredential(root)
  if (!credential) throw new Error("Private workspace import requires ABOITEAU_GIT_CREDENTIAL or _FILE")
  let scope: GitProxyScope | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 120,
    fetch(request) {
      if (!scope) return new Response(null, { status: 503 })
      const url = new URL(request.url)
      const rewritten = new Request("http://git.aboiteau" + url.pathname + url.search, request)
      const grant = scope
      return proxyGitRequest(rewritten, grant, {
        credential: async () => credential,
        fetch: outbound => scope === grant && (!owner || owner.active()) && Date.now() < grant.expiresAt
          ? fetch(outbound) : Promise.resolve(new Response(null, { status: 403 })),
      })
    },
  })
  const base = configureGitProxyBase(`http://127.0.0.1:${server.port}`)
  delete process.env.GIT_PROXY_BASE_URL
  return {
    base,
    use(next: GitProxyScope | undefined) {
      // A scoped prompt alone does not authorize any repository.
      scope = owner && (!next?.repository || next.conversationID !== owner.conversationID) ? undefined : next
    },
    async close() { scope = undefined; await server.stop(true); configureGitProxyBase(undefined) },
  }
}
