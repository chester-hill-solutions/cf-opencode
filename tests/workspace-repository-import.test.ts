import { loopbackGitRunner } from "../bench/hybrid/harness/repository-import-transport"
import { describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { WorkspaceRepositoryHost, executeRepositoryAction } from "../workspace-repository"
import { importWorkspaceRepository, workspaceRepositoryImportRevisionID, type WorkspaceRepositoryImportStore } from "../workspace-repository-import"
import { readWorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import { StowWorkspaceCheckSource } from "../src/stow-workspace-check-source"
import type { WorkspaceRepositoryBinding } from "../src/workspace-repository"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"

const credential = "gpx_" + "a".repeat(64)
const selection = { repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "aboiteau/import" }
const uuid = () => randomUUID()
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_ALLOW_PROTOCOL: "file:https" }

function git(args: string[], cwd: string): string {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  if (result.exitCode !== 0) throw new Error(`Git fixture failed: ${result.stderr.toString().slice(0, 500)}`)
  return result.stdout.toString().trim()
}

function parseCGI(wire: Buffer): { status: number; headers: Record<string, string>; body: Buffer } {
  const separator = wire.indexOf("\r\n\r\n")
  if (separator < 0 || separator > 8192) throw new Error("Git HTTP backend returned malformed CGI headers")
  const headers: Record<string, string> = {}
  let status = 200
  for (const line of wire.subarray(0, separator).toString("latin1").split("\r\n")) {
    const index = line.indexOf(":")
    if (index < 0) continue
    const name = line.slice(0, index).trim().toLowerCase(), value = line.slice(index + 1).trim()
    if (name === "status") status = Number.parseInt(value, 10)
    else headers[name] = value
  }
  return { status, headers, body: wire.subarray(separator + 4) }
}

async function httpBackend(root: string, request: import("node:http").IncomingMessage, body: Buffer): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const child = Bun.spawn(["git", "http-backend"], {
    cwd: root,
    env: { ...gitEnv, GIT_ALLOW_PROTOCOL: "", GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", GATEWAY_INTERFACE: "CGI/1.1",
      SERVER_PROTOCOL: "HTTP/1.1", SERVER_SOFTWARE: "aboiteau-loopback-fixture", SERVER_NAME: "127.0.0.1", SERVER_PORT: "80",
      REQUEST_METHOD: request.method ?? "GET", PATH_INFO: new URL(request.url ?? "/", "http://127.0.0.1").pathname,
      QUERY_STRING: new URL(request.url ?? "/", "http://127.0.0.1").search.slice(1), REMOTE_ADDR: "127.0.0.1",
      REMOTE_USER: "operator", CONTENT_TYPE: String(request.headers["content-type"] ?? ""), CONTENT_LENGTH: String(body.length),
      ...(request.headers["git-protocol"] ? { HTTP_GIT_PROTOCOL: String(request.headers["git-protocol"]) } : {}) },
    stdin: new Blob([Uint8Array.from(body)]), stdout: "pipe", stderr: "ignore",
  })
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()])
  if (code !== 0) throw new Error("Git HTTP backend failed")
  return parseCGI(Buffer.from(output))
}

async function serveGit(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, projectRoot: string) {
  const chunks: Buffer[] = []
  for await (const part of request) chunks.push(Buffer.from(part))
  const result = await httpBackend(projectRoot, request, Buffer.concat(chunks))
  response.writeHead(result.status, result.headers)
  response.end(result.body)
}

async function makeGitFixture(root: string) {
  const source = join(root, "source"), projectRoot = join(root, "projects"), remote = join(projectRoot, "fixture", "private.git")
  mkdirSync(source, { recursive: true }); mkdirSync(join(projectRoot, "fixture"), { recursive: true })
  git(["init", "-b", "main"], source)
  git(["config", "user.name", "Private Import Fixture"], source)
  git(["config", "user.email", "fixture@example.invalid"], source)
  writeFileSync(join(source, "README.md"), "private base\n")
  mkdirSync(join(source, "bin"))
  writeFileSync(join(source, "bin/run"), "#!/bin/sh\necho imported\n", { mode: 0o755 })
  git(["add", "."], source); git(["commit", "-m", "private base"], source)
  const baseCommit = git(["rev-parse", "HEAD"], source)
  git(["init", "--bare", "--", remote], root)
  git(["push", remote, "HEAD:refs/heads/main"], source)
  let accepted = 0, rejected = 0
  const expected = `Basic ${Buffer.from(`x-access-token:${credential}`).toString("base64")}`
  const server = createServer((request, response) => {
    if (request.headers.authorization?.replace(/^basic /i, "Basic ") !== expected) {
      rejected++
      response.writeHead(401, { "www-authenticate": 'Basic realm="private fixture"', "cache-control": "no-store" }).end()
      request.resume()
      return
    }
    accepted++
    void serveGit(request, response, projectRoot).catch(() => response.writeHead(500).end())
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("loopback fixture did not bind a TCP port")
  return { source, projectRoot, baseCommit, url: `http://127.0.0.1:${address.port}/fixture/private.git`, server,
    counts: () => ({ accepted, rejected }), close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
}

type StowModule = {
  createWorkspace(api: StowAPI, files: Array<{ path: string; data: Uint8Array; executable: boolean }>, candidateRevisionID: string): Promise<{ status: string; revisionID: string }>
  readWorkspaceHead(api: StowAPI): Promise<{ revisionID: string }>
  readWorkspaceRevision(api: StowAPI, revisionID: string): Promise<{ revisionID: string; parentRevision: string | null; files: Array<{ path: string; mode: number; data: Uint8Array }> }>
}
type StowAPI = {
  create(): Promise<void>
  get(key: string): Promise<{ data: Uint8Array; etag: string }>
  put(key: string, value: Uint8Array, options: { ifNoneMatch?: string; ifMatch?: string }): Promise<void>
}
const stowModule = await (new Function("path", "return import(path)") as (path: string) => Promise<StowModule>)(new URL("../bench/hybrid/storage/workspace.mjs", import.meta.url).href)

function stowProcess(shared: Map<string, Uint8Array>): {
  store: Parameters<typeof importWorkspaceRepository>[0]["store"]
  read: (revisionID: string) => ReturnType<StowModule["readWorkspaceRevision"]>
  api: StowAPI
} {
  const api: StowAPI = {
    create: async () => {},
    get: async key => {
      const data = shared.get(key)
      if (!data) throw Object.assign(new Error("missing"), { status: 404 })
      return { data: new Uint8Array(data), etag: createHash("sha256").update(data).digest("hex") }
    },
    put: async (key, data, options) => {
      const current = shared.get(key)
      if ((options.ifNoneMatch === "*" && current) || (options.ifMatch && (!current || createHash("sha256").update(current).digest("hex") !== options.ifMatch))) {
        throw Object.assign(new Error("precondition"), { code: "precondition_failed" })
      }
      shared.set(key, new Uint8Array(data))
    },
  }
  const read = (revisionID: string) => stowModule.readWorkspaceRevision(api, revisionID)
  const head = async () => {
    try { return (await stowModule.readWorkspaceHead(api)).revisionID }
    catch (error) {
      const status = (error as { status?: number; $metadata?: { httpStatusCode?: number }; Code?: string }).status ??
        (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (status === 404 || (error as { Code?: string }).Code === "NoSuchKey") return null
      throw error
    }
  }
  return {
    api,
    read,
    store: {
      create: (files, candidateRevisionID) => stowModule.createWorkspace(api, files, candidateRevisionID),
      head,
      read: async revisionID => read(revisionID),
    },
  }
}

function prepareHost(root: string, fixture: Awaited<ReturnType<typeof makeGitFixture>>, token: string, onAuth = () => {}) {
  const workspace = join(root, "workspace"), stateRoot = join(root, "state"), runDir = join(root, "run")
  mkdirSync(workspace); mkdirSync(join(workspace, ".stow")); mkdirSync(stateRoot)
  const binding: WorkspaceRepositoryBinding = { ...selection, schemaVersion: 1, bindingID: uuid(), status: "pending", baseCommit: null }
  const runner = loopbackGitRunner(fixture.url, selection.repository)
  const host = new WorkspaceRepositoryHost({ workspace, stateRoot, runDir,
    authorization: () => { onAuth(); return token },
    perform: input => executeRepositoryAction(input, runner),
  })
  host.configure(binding)
  return { workspace, stateRoot, runDir, binding, host }
}

describe("managed Stow blob conflicts", () => {
  test("reuses verified identical content across distinct paths and file modes", async () => {
    const shared = new Map<string, Uint8Array>()
    const { api, read } = stowProcess(shared)
    const revisionID = uuid(), data = Uint8Array.of(0, 255)
    const files = [{ path: "one", data, executable: false }, { path: "two", data, executable: true }]
    expect(await stowModule.createWorkspace(api, files, revisionID)).toMatchObject({ status: "committed", revisionID })
    expect([...shared.keys()].filter(key => key.startsWith("workspace/blobs/"))).toHaveLength(1)
    expect((await read(revisionID)).files).toMatchObject([{ path: "one", mode: 0o644, data }, { path: "two", mode: 0o755, data }])
  })

  test("refuses conflicting bytes and unrelated write failures before publishing a revision", async () => {
    const data = Uint8Array.of(0, 255), files = [{ path: "one", data, executable: false }]
    const key = "workspace/blobs/" + createHash("sha256").update(data).digest("hex")
    const shared = new Map([[key, Uint8Array.of(255, 0)]])
    const { api } = stowProcess(shared)
    await expect(stowModule.createWorkspace(api, files, uuid())).rejects.toThrow("immutable blob key contains different bytes")
    shared.set(key, data)
    const unavailable: StowAPI = { ...api, async put(name, bytes, options) {
      if (name === key) throw new Error("storage unavailable")
      await api.put(name, bytes, options)
    } }
    await expect(stowModule.createWorkspace(unavailable, files, uuid())).rejects.toThrow("storage unavailable")
    expect([...shared.keys()]).toEqual([key])
  })
})

describe("authenticated private Git import into Stow", () => {
  test("materializes through the repository controller and restores the named Stow base after restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "aboiteau-private-import-")), fixture = await makeGitFixture(root)
    const shared = new Map<string, Uint8Array>()
    let authorizationCalls = 0
    try {
      const host = prepareHost(root, fixture, credential, () => { authorizationCalls++ })
      const firstProcess = stowProcess(shared)
      let dropCreateAcknowledgement = true, createCalls = 0
      const store: WorkspaceRepositoryImportStore = { ...firstProcess.store, create: async (files, candidateRevisionID) => {
        createCalls++
        const result = await firstProcess.store.create(files, candidateRevisionID)
        if (dropCreateAcknowledgement) { dropCreateAcknowledgement = false; throw new Error("synthetic lost Stow acknowledgement") }
        return result
      } }
      const imported = await importWorkspaceRepository({ host: host.host, workspace: host.workspace, store })
      expect(imported.reused).toBe(true)
      expect(imported.binding.baseCommit).toBe(fixture.baseCommit)
      expect(imported.commit).toBe(fixture.baseCommit)
      expect(imported.files.map(file => [file.path, file.mode])).toEqual([["README.md", "100644"], ["bin/run", "100755"]])
      const stableRoot = workspaceRepositoryImportRevisionID(imported.binding, imported.commit, imported.tree, imported.snapshotSHA256)
      expect(imported.revisionID).toBe(stableRoot)
      expect(workspaceRepositoryImportRevisionID({ ...imported.binding, bindingID: uuid() }, imported.commit, imported.tree, imported.snapshotSHA256)).not.toBe(stableRoot)
      expect(authorizationCalls).toBe(1)
      const intent = readFileSync(join(host.runDir, "workspace-repository.json"), "utf8")
      expect(intent).not.toContain(credential)
      const mirror = readFileSync(join(host.stateRoot, "workspace-repository.json"), "utf8")
      expect(mirror).not.toContain(credential)
      const readsAfterRestart = stowProcess(shared)
      const named = await readsAfterRestart.read(imported.revisionID)
      expect(named.parentRevision).toBeNull()
      expect(named.files.map(file => [file.path, file.mode, Buffer.from(file.data).toString()])).toEqual([
        ["README.md", 0o644, "private base\n"], ["bin/run", 0o755, "#!/bin/sh\necho imported\n"],
      ])
      const source = new StowWorkspaceCheckSource({ head: async () => {
        const current = await readsAfterRestart.store.head()
        if (!current) throw new Error("Stow head missing after restart")
        return current
      }, read: readsAfterRestart.store.read,
        base: async () => ({ revisionID: imported.revisionID, snapshot: await readWorkspaceCheckSnapshot(host.workspace, imported.binding, imported.binding.baseCommit) }) })
      const projected = await source.snapshot(imported.revisionID, imported.binding)
      expect(projected.commit).toBe(imported.commit)
      expect((await verifyWorkspaceCheckSnapshot(projected)).snapshotSHA256).toBe(imported.snapshotSHA256)
      const duplicate = await importWorkspaceRepository({ host: new WorkspaceRepositoryHost({
        workspace: host.workspace, stateRoot: host.stateRoot, runDir: host.runDir,
        perform: input => executeRepositoryAction(input, loopbackGitRunner(fixture.url, selection.repository)),
      }), workspace: host.workspace, store: readsAfterRestart.store })
      expect(duplicate.reused).toBe(true)
      expect(duplicate.revisionID).toBe(imported.revisionID)
      expect(createCalls).toBe(1)
      expect(fixture.counts().accepted).toBeGreaterThan(0)
    } finally {
      await fixture.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("rejects a non-matching gpx grant at the loopback proxy before Stow head publication", async () => {
    const root = mkdtempSync(join(tmpdir(), "aboiteau-private-import-denied-")), fixture = await makeGitFixture(root)
    const shared = new Map<string, Uint8Array>()
    let writes = 0
    try {
      const wrongCredential = "gpx_" + "b".repeat(64)
      // The old direct GitHub Basic header is refused by the loopback proxy.
      const old = await fetch(fixture.url + "/info/refs?service=git-upload-pack", {
        headers: { authorization: `Basic ${Buffer.from("x-access-token:real-github-token").toString("base64")}` },
      })
      expect(old.status).toBe(401)
      const host = prepareHost(root, fixture, wrongCredential)
      const store = stowProcess(shared)
      await expect(importWorkspaceRepository({ host: host.host, workspace: host.workspace, store: {
        ...store.store,
        create: async (files, candidateRevisionID) => { writes++; return store.store.create(files, candidateRevisionID) },
      } })).rejects.toThrow()
      // The loopback proxy accepts only the issued gpx_ grant; the old direct GitHub header is refused.
      expect(fixture.counts().rejected).toBeGreaterThan(0)
      expect(writes).toBe(0)
      expect(await import("node:fs/promises").then(fs => fs.readdir(host.workspace))).toEqual([".stow"])
      expect(shared.size).toBe(0)
      expect(readFileSync(join(host.runDir, "workspace-repository.json"), "utf8")).not.toContain(wrongCredential)
    } finally {
      await fixture.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
