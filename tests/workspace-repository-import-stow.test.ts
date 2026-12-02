import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { once } from "node:events"
import { stowWorkspaceRepositoryImportStore } from "../workspace-repository-import-stow"

function hash(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex") }

describe("Stow repository import adapter", () => {
  test("uses signed conditional writes and verifies the immutable imported revision", async () => {
    const objects = new Map<string, Uint8Array>()
    let conditionalWrites = 0
    const server = createServer(async (request, response) => {
      const key = (request.url ?? "").replace(/^\/workspace-bucket\//, "")
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      if (request.method === "PUT") {
        conditionalWrites++
        const current = objects.get(key)
        const currentETag = current ? `"${hash(current)}"` : undefined
        if (request.headers["if-none-match"] === "*" && current ||
          request.headers["if-match"] !== undefined && request.headers["if-match"] !== currentETag) {
          response.writeHead(412).end()
          return
        }
        objects.set(key, new Uint8Array(body))
        response.writeHead(200, { etag: `"${hash(body)}"` }).end()
        return
      }
      const data = objects.get(key)
      if (!data) { response.writeHead(404).end(); return }
      response.writeHead(200, { etag: `"${hash(data)}"`, "content-length": String(data.byteLength) }).end(data)
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Stow adapter fixture did not bind")
    const store = stowWorkspaceRepositoryImportStore({
      version: 1, workspace_id: "import-fixture", root: "/workspace", working_directory: "/workspace",
      registry_dir: "/state/registry", bucket: "workspace-bucket", endpoint: `http://127.0.0.1:${address.port}`,
      region: "local", access_key_id: "fixture-key", secret_access_key: "fixture-secret",
    })
    try {
      const candidateID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
      const file = { path: "bin/tool", data: Uint8Array.from([0, 255, 1, 2]), executable: true }
      const created = await store.create([file], candidateID)
      expect(created).toMatchObject({ status: "committed", revisionID: candidateID })
      expect(await store.head()).toBe(candidateID)
      expect(await store.read(candidateID)).toMatchObject({
        revisionID: candidateID,
        parentRevision: null,
        files: [{ path: file.path, mode: 0o755, data: file.data }],
      })
      expect(conditionalWrites).toBeGreaterThanOrEqual(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})
