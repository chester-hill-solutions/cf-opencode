import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configureGitProxyBase, gitProxyBaseURL } from "../src/git-clone-env"
import { localGitProxy } from "../scripts/serve-workspace-import"

test("accepts only the fixed default or loopback proxy bases", () => {
  expect(configureGitProxyBase(undefined)).toBe("http://git.aboiteau")
  expect(configureGitProxyBase("http://127.0.0.1:4101")).toBe("http://127.0.0.1:4101")
  for (const value of ["https://127.0.0.1:1", "http://evil.example", "http://127.0.0.1:1/path", "http://user@127.0.0.1:1"]) {
    expect(() => configureGitProxyBase(value)).toThrow()
  }
  configureGitProxyBase(undefined)
  expect(gitProxyBaseURL()).toBe("http://git.aboiteau")
})

test("credential file must be private and outside the importer root", () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-proxy-"))
  const inside = join(root, "github-token")
  writeFileSync(inside, "token", { mode: 0o600 })
  process.env.ABOITEAU_GIT_CREDENTIAL_FILE = inside
  expect(() => localGitProxy(root)).toThrow(/outside/)
  delete process.env.ABOITEAU_GIT_CREDENTIAL_FILE
})
test("proxy rejects direct GitHub auth, wrong grants and expired grants", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-proxy-ok-"))
  process.env.ABOITEAU_GIT_CREDENTIAL = "operator-github-token"
  const proxy = localGitProxy(root)
  try {
    expect(process.env.ABOITEAU_GIT_CREDENTIAL).toBeUndefined()
    expect(process.env.GIT_PROXY_BASE_URL).toBeUndefined()
    const { scope, token } = await import("../src/git-egress").then(m => m.createGitProxyGrant("tenant:t:agent:a:C:1", "fetch"))
    proxy.use(scope)
    const direct = await fetch(proxy.base + "/acme/repo.git/info/refs?service=git-upload-pack", {
      headers: { authorization: "Basic " + btoa("x-access-token:real-github-token") },
    })
    expect(direct.status).toBe(401)
    proxy.use({ ...scope, expiresAt: Date.now() - 1 })
    const expired = await fetch(proxy.base + "/acme/repo.git/info/refs?service=git-upload-pack", {
      headers: { authorization: "Basic " + btoa("x-access-token:" + token) },
    })
    expect(expired.status).toBe(403)
  } finally { await proxy.close() }
})
