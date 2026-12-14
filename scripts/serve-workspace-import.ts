import { Database } from "bun:sqlite"
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { ownedDirectory, parseImportScope, parseManagedImportScope, parseManagedStowConfig, privateJSON, privateText, stowReadiness } from "./importer-scope"
import { provisionImportScope, provisionManagedImportScope } from "./provision-import-scope"
import { startManagedStow } from "./managed-stow"
import { verifyManagedStowAuthority } from "./managed-stow-authority"
import { managedWorkspaceRoute } from "./managed-workspace-routes"
import { MAX_WORKSPACE_REQUEST_BYTES } from "../src/workspace-file-limits"
import { createWorkspaceRepositoryImportHandler } from "../workspace-repository-import-service"
import { stowWorkspaceObjectAPI } from "../workspace-repository-import-stow"
import { createGitProxyGrant, proxyGitRequest, type GitProxyScope } from "../src/git-egress"
import { configureGitProxyBase } from "../src/git-clone-env"
import type { WorkspaceReadiness } from "../stow-workspace"

function settings(directory: string, port: number) {
  const root = realpathSync(directory)
  ownedDirectory(root, 0o077)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid importer port")
  const configPath = join(root, "managed-stow.json")
  const managed = lstatSync(configPath, { throwIfNoEntry: false }) ? parseManagedStowConfig(privateJSON(configPath)) : undefined
  if (managed && lstatSync(join(root, "stow-ready.json"), { throwIfNoEntry: false })) throw new Error("Import scope has conflicting storage authorities")
  const parseScope = managed ? parseManagedImportScope : parseImportScope
  const scope = parseScope(privateJSON(join(root, "scope.json")))
  const peerToken = privateText(join(root, "peer-token"))
  if (!peerToken) throw new Error("Importer peer credential is empty")
  if (lstatSync(join(root, "github-token"), { throwIfNoEntry: false })) {
    throw new Error("Private workspace import requires the Worker git proxy; a direct GitHub token file is not accepted.")
  }
  return { root, scope, peerToken, port, managed }
}

type Settings = ReturnType<typeof settings>

/** A SQLite writer lock is released by the OS even when the Bun host is killed. */
function ownScope({ root, scope, managed }: Settings) {
  const db = new Database(join(root, "import-owner.sqlite"), { create: true })
  try {
    db.exec("BEGIN IMMEDIATE")
    db.exec("CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, identity TEXT NOT NULL)")
    const identity = JSON.stringify({ ...scope, binding: { ...scope.binding, status: "pending", baseCommit: null },
      ...(managed && { storageAuthority: "managed-stow-v1" }) })
    db.query("INSERT OR IGNORE INTO owner VALUES (1, ?)").run(identity)
    const saved = db.query<{ identity: string }, []>("SELECT identity FROM owner WHERE id = 1").get()
    if (saved?.identity !== identity) throw new Error("Importer scope differs from the persisted owner")
    db.exec("COMMIT")
    db.exec("BEGIN IMMEDIATE")
    return db
  } catch (error) { db.close(); throw error }
}


/** Loopback proxy that accepts only a host-issued gpx_ grant and injects the
 * operator credential at the boundary. Credentials are read once and scrubbed. */
export function localGitProxy(root: string) {
  const credential = (() => {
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
  })()
  if (!credential) throw new Error("Private workspace import requires ABOITEAU_GIT_CREDENTIAL or _FILE")
  let scope: GitProxyScope | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 120,
    fetch(request) {
      if (!scope) return new Response(null, { status: 503 })
      const url = new URL(request.url)
      const rewritten = new Request("http://git.aboiteau" + url.pathname + url.search, request)
      return proxyGitRequest(rewritten, scope, { credential: async () => credential, fetch })
    },
  })
  const base = configureGitProxyBase(`http://127.0.0.1:${server.port}`)
  delete process.env.GIT_PROXY_BASE_URL
  return { base, use: (next: GitProxyScope) => { scope = next }, async close() { scope = undefined; await server.stop(true); configureGitProxyBase(undefined) } }
}

function listen(input: Settings, ready: () => WorkspaceReadiness) {
  const { root, scope, peerToken, port } = input
  const workspace = join(root, "checkout"), stateRoot = join(root, "state"), runDir = join(root, "run")
  for (const directory of [workspace, stateRoot, runDir]) {
    mkdirSync(directory, { mode: 0o700, recursive: true })
    // Git may preserve the checkout's read/execute bits inside the private root.
    ownedDirectory(directory, directory === workspace ? 0o022 : 0o077)
  }
  const proxy = localGitProxy(root)
  const handle = createWorkspaceRepositoryImportHandler({ peerToken, scopes: { async resolve(identity) {
    if (identity.tenantID !== scope.tenantID || identity.conversationID !== scope.conversationID) return undefined
    const grant = await createGitProxyGrant(`${identity.tenantID}:${identity.conversationID}`, "fetch")
    proxy.use(grant.scope)
    return { workspace, stateRoot, runDir, binding: scope.binding, readiness: ready(), authorization: () => grant.token }
  } } })
  const server = Bun.serve({ hostname: "127.0.0.1", port,
    maxRequestBodySize: input.managed ? MAX_WORKSPACE_REQUEST_BYTES : 8192, idleTimeout: 180,
    fetch(request) {
      const url = new URL(request.url)
      if (url.search) return new Response(null, { status: 404 })
      if (url.pathname === "/workspace/repository/import") return handle(request)
      return input.managed ? managedWorkspaceRoute(request, url.pathname, peerToken, () => stowWorkspaceObjectAPI(ready())) : new Response(null, { status: 404 })
    } })
  return Object.assign(server, { gitProxyClose: proxy.close })
}

function externalHost(input: Settings) {
  const db = ownScope(input)
  try {
    const server = listen(input, () => stowReadiness(input.root, input.scope, privateJSON(join(input.root, "stow-ready.json"))))
    return { url: server.url, async stop() { await server.stop(true); await (server as typeof server & { gitProxyClose(): Promise<void> }).gitProxyClose(); db.close() } }
  } catch (error) { db.close(); throw error }
}

/** Existing synchronous API for installations supplied with an independently managed service. */
export function serveWorkspaceImport(directory: string, port: number) {
  const input = settings(directory, port)
  if (input.managed) throw new Error("Managed Stow requires asynchronous startup")
  return externalHost(input)
}

async function managedHost(input: Settings, config: NonNullable<Settings["managed"]>) {
  const db = ownScope(input)
  let storage: Awaited<ReturnType<typeof startManagedStow>> | undefined
  try {
    const child = await startManagedStow(input.root, config, input.scope)
    storage = child
    let live = true
    const exited = child.exited.finally(() => { live = false })
    const ready = () => {
      if (!live) throw new Error("Managed Stow stopped")
      return child.readiness
    }
    await verifyManagedStowAuthority(input.root, input.peerToken, stowWorkspaceObjectAPI(ready()))
    ready()
    const server = listen(input, ready)
    let stopping: Promise<void> | undefined
    async function drain() {
      try { await server.stop() }
      finally { try { await child.stop() } finally { db.close() } }
    }
    function stop() { return stopping ??= drain() }
    const finished = exited.then(async () => {
      const requested = Boolean(stopping)
      await stop()
      return requested ? 0 : 1
    })
    return { url: server.url, stop, finished }
  } catch (error) {
    try { await storage?.stop() } finally { db.close() }
    throw error
  }
}

async function launch() {
  const args = process.argv.slice(2)
  if (args[0] === "init" || args[0] === "init-managed") {
    const initialize = args[0] === "init" ? provisionImportScope : provisionManagedImportScope
    const status = initialize(args.slice(1))
    process.stdout.write(JSON.stringify({ status }) + "\n")
    return
  }
  const [directory, port] = args
  if (!directory || !port || !/^\d{1,5}$/.test(port) || args.length !== 2) {
    throw new Error("Usage: bun scripts/serve-workspace-import.ts SCOPE_DIRECTORY PORT")
  }
  const input = settings(directory, Number(port))
  const host: { url: URL; stop(): Promise<void>; finished?: Promise<number> } =
    input.managed ? await managedHost(input, input.managed) : externalHost(input)
  process.stdout.write(JSON.stringify({ listening: host.url.origin }) + "\n")
  const stop = () => { void host.stop().then(() => process.exit(0)) }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  if (host.finished) process.exitCode = await host.finished
}

if (import.meta.main) await launch()
