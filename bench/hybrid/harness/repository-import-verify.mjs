import { verifyPackagedImportRecovery } from "../standalone/import-recovery.mjs"
import { loopbackGitRunner } from "./repository-import-transport.ts"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { executeRepositoryAction, WorkspaceRepositoryHost } from "../../../workspace-repository.ts"
import { importWorkspaceRepository } from "../../../workspace-repository-import.ts"
import { readWorkspaceCheckSnapshot } from "../../../workspace-check-snapshot.ts"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot.ts"
import { StowWorkspaceCheckSource } from "../../../src/stow-workspace-check-source.ts"

const repo = resolve(import.meta.dirname, "../../..")
const digest = value => createHash("sha256").update(value).digest("hex")
const cacheRoot = resolve(process.argv[2] ?? process.env.STOW_FIXTURE_CACHE ?? "")
if (!process.argv[2] && !process.env.STOW_FIXTURE_CACHE) throw new Error("Pass the parent containing node_modules/@chester-hill-solutions/stow-s3")
const serviceModule = await import(pathToFileURL(join(repo, "bench/hybrid/storage/native-service.mjs")).href)
const stowPackage = join(cacheRoot, "node_modules/@chester-hill-solutions/stow-s3")
const stowPackageJSON = JSON.parse(await readFile(join(stowPackage, "package.json"), "utf8"))
const { resolveStowBinary } = await import(pathToFileURL(join(stowPackage, "dist/index.js")).href)
const stowBinarySHA256 = digest(await readFile(resolveStowBinary()))
const token = "privateimportfixturetoken2026"
const wrongToken = "wrongprivateimporttoken2026"
const selection = { repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "aboiteau/import" }
const safeEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_ALLOW_PROTOCOL: "file:https" }

function git(args, cwd) {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: safeEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000 })
  if (result.exitCode !== 0) throw new Error(`Git fixture command failed: ${result.stderr.toString().slice(0, 500)}`)
  return result.stdout.toString().trim()
}

function parseCGI(wire) {
  const split = wire.indexOf("\r\n\r\n")
  assert.ok(split >= 0 && split < 8192, "Git backend CGI headers are bounded")
  const headers = {}
  let status = 200
  for (const line of wire.subarray(0, split).toString("latin1").split("\r\n")) {
    const index = line.indexOf(":")
    if (index < 0) continue
    const key = line.slice(0, index).trim().toLowerCase(), value = line.slice(index + 1).trim()
    if (key === "status") status = Number.parseInt(value, 10)
    else headers[key] = value
  }
  return { status, headers, body: wire.subarray(split + 4) }
}

async function serveGit(projectRoot, request, response) {
  const parts = []
  for await (const part of request) parts.push(Buffer.from(part))
  const body = Buffer.concat(parts), url = new URL(request.url ?? "/", "http://127.0.0.1")
  const backend = Bun.spawn(["git", "http-backend"], { cwd: projectRoot, env: {
    ...safeEnv, GIT_ALLOW_PROTOCOL: "", GIT_PROJECT_ROOT: projectRoot, GIT_HTTP_EXPORT_ALL: "1", GATEWAY_INTERFACE: "CGI/1.1",
    SERVER_PROTOCOL: "HTTP/1.1", SERVER_SOFTWARE: "private-import-fixture", SERVER_NAME: "127.0.0.1", SERVER_PORT: "80",
    REQUEST_METHOD: request.method ?? "GET", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REMOTE_ADDR: "127.0.0.1",
    REMOTE_USER: "operator", CONTENT_TYPE: String(request.headers["content-type"] ?? ""), CONTENT_LENGTH: String(body.length),
    ...(request.headers["git-protocol"] ? { HTTP_GIT_PROTOCOL: String(request.headers["git-protocol"]) } : {}),
  }, stdin: new Blob([Uint8Array.from(body)]), stdout: "pipe", stderr: "ignore" })
  const [code, output] = await Promise.all([backend.exited, new Response(backend.stdout).arrayBuffer()])
  if (code !== 0) throw new Error("Git HTTP backend failed")
  const result = parseCGI(Buffer.from(output))
  response.writeHead(result.status, result.headers)
  response.end(result.body)
}

async function privateGitFixture(root) {
  const source = join(root, "source"), projectRoot = join(root, "projects"), remote = join(projectRoot, "fixture", "private.git")
  await mkdir(source, { recursive: true }); await mkdir(dirname(remote), { recursive: true })
  git(["init", "-b", "main"], source)
  git(["config", "user.name", "Local Private Import Fixture"], source)
  git(["config", "user.email", "fixture@example.invalid"], source)
  await writeFile(join(source, "README.md"), "private base\n")
  await mkdir(join(source, "bin")); await writeFile(join(source, "bin/run"), "#!/bin/sh\necho imported\n")
  await chmod(join(source, "bin/run"), 0o755)
  git(["add", "."], source); git(["commit", "-m", "private base"], source)
  const baseCommit = git(["rev-parse", "HEAD"], source)
  git(["init", "--bare", "--", remote], root); git(["push", remote, "HEAD:refs/heads/main"], source)
  const emptySource = join(root, "empty-source")
  await mkdir(emptySource)
  git(["init", "-b", "empty"], emptySource)
  git(["config", "user.name", "Local Empty Tree Fixture"], emptySource)
  git(["config", "user.email", "fixture@example.invalid"], emptySource)
  git(["commit", "--allow-empty", "-m", "empty tree"], emptySource)
  const emptyCommit = git(["rev-parse", "HEAD"], emptySource)
  git(["push", remote, "HEAD:refs/heads/empty"], emptySource)
  let accepted = 0, rejected = 0
  const expected = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
  const server = createServer((request, response) => {
    if (request.headers.authorization?.replace(/^basic /i, "Basic ") !== expected) {
      rejected++; request.resume(); response.writeHead(401, { "www-authenticate": 'Basic realm="private fixture"', "cache-control": "no-store" }).end(); return
    }
    accepted++
    void serveGit(projectRoot, request, response).catch(() => response.writeHead(500).end())
  })
  server.listen(0, "127.0.0.1"); await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return { url: `http://127.0.0.1:${address.port}/fixture/private.git`, baseCommit, emptyCommit, server,
    counts: () => ({ accepted, rejected }) }
}

function importHost(workspace, root, bindingID, fixture, credential, authCounter, selectionOverride = {}) {
  const name = basename(workspace), stateRoot = join(root, `${name}-repository-state`), runDir = join(root, `${name}-repository-run`)
  const pending = { ...selection, ...selectionOverride, schemaVersion: 1, bindingID, status: "pending", baseCommit: null }
  const host = new WorkspaceRepositoryHost({ workspace, stateRoot, runDir,
    authorization: () => { authCounter.count++; return credential },
    perform: input => executeRepositoryAction(input, loopbackGitRunner(fixture.url, selection.repository)),
  })
  host.configure(pending)
  return { host, pending, stateRoot, runDir }
}

function storePort(api, afterCreate = () => {}) {
  return {
    create: async (files, candidateRevisionID) => {
      const result = await api("workspace-create", { files: files.map(file => ({ path: file.path, data: [...file.data], executable: file.executable })), candidateRevisionID })
      await afterCreate(result)
      return result
    },
    head: async () => {
      try { return (await api("workspace-head")).revisionID }
      catch (error) {
        if ([404, "not_found", "object_not_found", "NoSuchKey", "NoSuchBucket"].includes(error?.status ?? error?.$metadata?.httpStatusCode ?? error?.code ?? error?.Code)) return null
        throw error
      }
    },
    read: async revisionID => {
      const result = await api("workspace-read", { revisionID })
      return { revisionID: result.revisionID, parentRevision: result.parentRevision, files: result.files }
    },
  }
}

async function makeWorkspace(root, label) {
  const workspace = join(root, label)
  await mkdir(join(workspace, ".stow"), { recursive: true })
  return workspace
}

const temporary = await mkdtemp(join(tmpdir(), "aboiteau-private-repository-import-"))
const fixture = await privateGitFixture(temporary)
const persistent = join(temporary, "native-stow")
const dataDir = join(persistent, "repository"), cacheDir = join(persistent, "cache")
await mkdir(cacheDir, { recursive: true })
let serverActive = true, service
let wrongWorkspace, validWorkspace
const serviceGenerations = []
const auth = { correct: { count: 0 } }, sourceFiles = [
  "workspace-repository-import.ts", "workspace-repository.ts", "workspace-check-snapshot.ts", "src/stow-workspace-check-source.ts",
  "bench/hybrid/harness/repository-import-verify.mjs", "bench/hybrid/harness/repository-import-transport.ts", "bench/hybrid/standalone/import-recovery.mjs", "scripts/serve-workspace-import.ts", "scripts/importer-scope.ts", "scripts/provision-import-scope.ts", "tests/workspace-repository-import.test.ts",
  "bench/hybrid/storage/native-service.mjs", "bench/hybrid/storage/workspace-api.mjs", "runtime/stow/workspace.mjs",
  "runtime/stow/workspace-core.mjs", "runtime/stow/workspace-format.mjs", "runtime/stow/workspace-writers.mjs",
  "bench/hybrid/storage/workspace.test.mjs",
]
async function closeFixture() {
  if (service) { await service.stop(); service = undefined }
  if (serverActive) { await new Promise((resolveClose, reject) => fixture.server.close(error => error ? reject(error) : resolveClose())); serverActive = false }
  await rm(temporary, { recursive: true, force: true })
}
try {
  await new Promise(resolveListen => fixture.server.listening ? resolveListen() : fixture.server.once("listening", resolveListen))
  // Wrong credentials fail in the real clone path before either Stow or the
  // workspace copy phase can publish anything.
  wrongWorkspace = await makeWorkspace(temporary, "wrong-workspace")
  const wrongAuth = { count: 0 }, wrongHost = importHost(wrongWorkspace, temporary, randomUUID(), fixture, wrongToken, wrongAuth)
  const deniedStore = { create: async () => { throw new Error("Stow must not be touched") }, head: async () => { throw new Error("Stow must not be touched") }, read: async () => { throw new Error("Stow must not be touched") } }
  await assert.rejects(importWorkspaceRepository({ host: wrongHost.host, workspace: wrongWorkspace, store: deniedStore }))
  assert.ok(fixture.counts().rejected > 0, "the Git HTTP fixture must reject the wrong credential")
  assert.deepEqual(await readdir(wrongWorkspace), [".stow"], "wrong credentials must fail before the checkout is copied")
  assert.equal(wrongAuth.count, 1)

  validWorkspace = await makeWorkspace(temporary, "valid-workspace")
  const bindingID = randomUUID(), correctHost = importHost(validWorkspace, temporary, bindingID, fixture, token, auth.correct)
  service = await serviceModule.startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir })
  serviceGenerations.push({ generation: 1, binaryVersion: service.ready.binaryVersion, endpointHost: new URL(service.ready.endpoint).hostname })
  const baseStore = storePort(service.api, async result => {
    // Simulate a lost acknowledgement after Stow has durably advanced head.
    assert.equal(result.status, "committed")
    throw new Error("fixture lost successful Stow acknowledgement")
  })
  const imported = await importWorkspaceRepository({ host: correctHost.host, workspace: validWorkspace, store: baseStore })
  assert.equal(imported.reused, true, "the importer must recover the committed head after the lost acknowledgement")
  assert.equal(imported.binding.baseCommit, fixture.baseCommit)
  assert.equal(imported.commit, fixture.baseCommit)
  assert.equal(imported.files.map(file => `${file.path}:${file.mode}`).join(","), "README.md:100644,bin/run:100755")
  assert.equal(auth.correct.count, 1)
  const committedRevision = imported.revisionID
  const persistedWrites = service.api.writeCount()
  assert.ok(persistedWrites > 0)
  const later = await service.api("workspace-edit", { expected: committedRevision,
    edits: [{ path: "operator-edit.txt", data: [...Buffer.from("edit after import\n")] }] })
  assert.equal(later.status, "committed")
  const laterRevision = later.revisionID
  const stopped = await service.stop()
  assert.equal(stopped.signal, null, "Stow must stop before its independent process is recreated")
  service = undefined

  service = await serviceModule.startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir })
  serviceGenerations.push({ generation: 2, binaryVersion: service.ready.binaryVersion, endpointHost: new URL(service.ready.endpoint).hostname })
  const restartedStore = storePort(service.api)
  const head = await restartedStore.head()
  assert.equal(head, laterRevision)
  const named = await restartedStore.read(committedRevision)
  assert.equal(named.parentRevision, null)
  assert.deepEqual(named.files.map(file => ({ path: file.path, mode: file.mode, sha256: digest(Buffer.from(file.data)) })), [
    { path: "README.md", mode: 0o644, sha256: digest(Buffer.from("private base\n")) },
    { path: "bin/run", mode: 0o755, sha256: digest(Buffer.from("#!/bin/sh\necho imported\n")) },
  ])
  const restartedSnapshot = await readWorkspaceCheckSnapshot(validWorkspace, imported.binding, imported.binding.baseCommit)
  const source = new StowWorkspaceCheckSource({ head: restartedStore.head, read: restartedStore.read,
    base: async () => ({ revisionID: committedRevision, snapshot: restartedSnapshot }) })
  const projected = await source.snapshot(committedRevision, imported.binding)
  const projectedVerified = await verifyWorkspaceCheckSnapshot(projected)
  assert.equal(projectedVerified.snapshotSHA256, imported.snapshotSHA256)
  assert.equal(service.api.writeCount(), 0, "restart reads must not rewrite the imported snapshot")

  // A fresh trusted host and a repeated request must resolve the same durable
  // import revision without cloning, writing, or inventing a replacement head.
  const gitRequestsBeforeRestore = fixture.counts().accepted
  const packagedRecovery = await verifyPackagedImportRecovery({ repo, temporary, host: correctHost,
    workspace: validWorkspace, service, imported, laterRevision })
  assert.equal(fixture.counts().accepted, gitRequestsBeforeRestore, "the restored import host recontacted Git")
  const retryAuth = { count: 0 }, restartedHost = importHost(validWorkspace, temporary, bindingID, fixture, token, retryAuth)
  restartedHost.host.configure(imported.binding)
  const duplicate = await importWorkspaceRepository({ host: restartedHost.host, workspace: validWorkspace, store: restartedStore })
  assert.equal(duplicate.reused, true)
  assert.equal(duplicate.revisionID, committedRevision)
  assert.equal(service.api.writeCount(), 0)
  assert.equal(auth.correct.count, 1)
  assert.equal(retryAuth.count, 0, "a bound import retry must not request the operator credential again")

  const foreignWorkspace = await makeWorkspace(temporary, "foreign-binding-workspace"), foreignAuth = { count: 0 }
  const foreignHost = importHost(foreignWorkspace, temporary, randomUUID(), fixture, token, foreignAuth)
  const foreignHead = await restartedStore.head()
  await assert.rejects(importWorkspaceRepository({ host: foreignHost.host, workspace: foreignWorkspace, store: restartedStore }),
    /not in the live Stow ancestry/)
  assert.equal(await restartedStore.head(), foreignHead, "same bytes under another binding must not replace the committed head")
  assert.equal(service.api.writeCount(), 0, "a foreign binding must not write Stow objects")
  assert.equal(foreignAuth.count, 1)

  const emptyDataDir = join(temporary, "native-stow-empty", "repository")
  const emptyCacheDir = join(temporary, "native-stow-empty", "cache")
  await mkdir(emptyCacheDir, { recursive: true })
  assert.equal((await service.stop()).signal, null)
  service = undefined
  const emptyWorkspace = await makeWorkspace(temporary, "empty-workspace"), emptyAuth = { count: 0 }
  const emptyHost = importHost(emptyWorkspace, temporary, randomUUID(), fixture, token, emptyAuth, { baseBranch: "empty", workingBranch: "aboiteau/empty" })
  service = await serviceModule.startNativeWorkspaceStore({ cacheRoot, dataDir: emptyDataDir, cacheDir: emptyCacheDir })
  serviceGenerations.push({ generation: 3, binaryVersion: service.ready.binaryVersion, endpointHost: new URL(service.ready.endpoint).hostname })
  const emptyImported = await importWorkspaceRepository({ host: emptyHost.host, workspace: emptyWorkspace, store: storePort(service.api) })
  assert.equal(emptyImported.commit, fixture.emptyCommit)
  assert.deepEqual(emptyImported.files, [])
  assert.equal((await storePort(service.api).read(emptyImported.revisionID)).files.length, 0)
  for (const file of [join(correctHost.runDir, "workspace-repository.json"), join(correctHost.stateRoot, "workspace-repository.json")]) {
    const persisted = await readFile(file, "utf8")
    assert.ok(!persisted.includes(token) && !persisted.includes(wrongToken), "repository credential must not be persisted")
  }
  const sourceManifest = await Promise.all(sourceFiles.map(async path => ({ path, sha256: digest(await readFile(join(repo, path))) })))
  console.log(JSON.stringify({ schemaVersion: 1, result: "passed", scope: "local authenticated private Git import into persistent standalone Stow filesystem backend",
    localOnly: true, taskVM: false, deployment: false, externalProvider: false,
    stow: { version: stowPackageJSON.version, binarySHA256: stowBinarySHA256, backend: "standalone native filesystem", generations: serviceGenerations },
    git: { endpointHost: "127.0.0.1", acceptedRequests: fixture.counts().accepted, rejectedRequests: fixture.counts().rejected,
      wrongCredentialNoCopy: true, correctCredentialCallsPerImport: [auth.correct.count, foreignAuth.count], noCredentialPersisted: true },
    binding: imported.binding, commit: imported.commit, tree: imported.tree, snapshotSHA256: imported.snapshotSHA256,
    stowRevision: committedRevision, restart: { processRestarted: true, sameDataDir: true, headMatches: true, namedReadVerified: true,
      fileModesAndSHA256: named.files.map(file => ({ path: file.path, mode: file.mode, sha256: digest(Buffer.from(file.data)) })),
      writeCountAfterRestart: 0, duplicateImportReused: duplicate.reused, laterHeadPreserved: laterRevision,
      foreignBindingSameBytesRefused: true, foreignBindingHeadUnchanged: true },
    packagedRecovery, emptyRepository: { commit: emptyImported.commit, tree: emptyImported.tree, revisionID: emptyImported.revisionID, files: emptyImported.files.length },
    createAckLostAndRecovered: imported.reused, initialStowWrites: persistedWrites, sourceFiles: sourceManifest }, null, 2))
} finally {
  await closeFixture()
}

