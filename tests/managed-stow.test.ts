import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { parseImportScope } from "../scripts/importer-scope"
import { startManagedStow } from "../scripts/managed-stow"

const roots: string[] = []
const originalFetch = globalThis.fetch

afterEach(async () => {
  globalThis.fetch = originalFetch
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "managed-stow-test-"))
  await chmod(root, 0o700)
  roots.push(root)
  return root
}

const scope = parseImportScope({
  schemaVersion: 1,
  tenantID: "tenant-test",
  conversationID: "conversation-test",
  workspaceID: "workspace-test",
  bucket: "workspace-test",
  binding: {
    schemaVersion: 1,
    bindingID: "11111111-1111-4111-8111-111111111111",
    repository: "https://github.com/example/private-repo",
    baseBranch: "main",
    workingBranch: "aboiteau/import",
    status: "pending",
    baseCommit: null,
  },
})

async function fakeBinary(root: string, mode: "normal" | "invalid-ready" = "normal") {
  const script = join(root, "fake-stow")
  const ready = { protocolVersion: 1, mode: mode === "normal" ? "local" : "remote", backend: "filesystem",
    capabilities: { persistent: true, conditionalWrites: true }, endpoint: "http://127.0.0.1:18271", region: "local",
    accessKeyId: "fixture-access", secretAccessKey: "fixture-secret" }
  const source = `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(ready)}' >&3\nexec /bin/sleep 60\n`
  await writeFile(script, source, { mode: 0o700 })
  await chmod(script, 0o700)
  const binarySHA256 = createHash("sha256").update(source).digest("hex")
  return { binaryPath: script, binarySHA256 }
}

describe("managed Stow child", () => {
  test("verifies the pinned executable, initializes the scoped bucket, and stops cleanly", async () => {
    const root = await fixtureRoot()
    const requests: string[] = []
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      if (!headers.has("authorization") || !headers.has("x-amz-date") || url.pathname !== "/workspace-test/") return new Response(null, { status: 403 })
      requests.push(init?.method ?? "")
      return new Response(null, { status: init?.method === "HEAD" ? 404 : 200 })
    }, { preconnect: originalFetch.preconnect })
    const config = await fakeBinary(root)
    const managed = await startManagedStow(root, config, scope)
    try {
      expect(managed.readiness).toMatchObject({
        workspace_id: "workspace-test",
        bucket: "workspace-test",
        root: join(await realpath(root), "checkout"),
        endpoint: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
        access_key_id: "fixture-access",
        secret_access_key: "fixture-secret",
      })
      expect(requests).toEqual(["HEAD", "PUT"])
    } finally {
      await managed.stop()
    }
    await expect(managed.exited).resolves.toBeUndefined()
    await managed.stop()
  })

  test("rejects a binary whose pinned digest changed before spawning", async () => {
    const root = await fixtureRoot()
    const config = await fakeBinary(root)
    await writeFile(config.binaryPath, "changed")
    await expect(startManagedStow(root, config, scope)).rejects.toThrow()
  })

  test("does not create a bucket when HEAD is indeterminate and stops the child on failure", async () => {
    const root = await fixtureRoot()
    const config = await fakeBinary(root)
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 503 }),
      { preconnect: originalFetch.preconnect })
    await expect(startManagedStow(root, config, scope)).rejects.toThrow("Managed Stow bucket check failed (503)")
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) =>
      new Response(null, { status: init?.method === "HEAD" ? 200 : 500 }), { preconnect: originalFetch.preconnect })
    const managed = await startManagedStow(root, config, scope)
    await managed.stop()
    await expect(managed.exited).resolves.toBeUndefined()
  })

  test("waits for child shutdown after rejecting an unsupported readiness profile", async () => {
    const root = await fixtureRoot()
    const config = await fakeBinary(root, "invalid-ready")
    await expect(startManagedStow(root, config, scope)).rejects.toThrow("Unsupported Stow service")
    const dataDir = await lstat(join(await realpath(root), "stow-data"))
    expect(dataDir.isDirectory()).toBe(true)
  })
})
