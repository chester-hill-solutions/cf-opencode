import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import { execFileSync, spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createTestHarness } from "wrangler"
import { startNativeWorkspaceStore } from "../storage/native-service.mjs"
const repo = resolve(import.meta.dirname, "../../..")
const workerRoot = resolve(process.argv[2] ?? join(repo, "bench/hybrid/harness"))
const cacheRoot = resolve(process.argv[3] ?? process.env.STOW_FIXTURE_CACHE ?? "")
if (!process.argv[3] && !process.env.STOW_FIXTURE_CACHE) throw new Error("Pass STOW_FIXTURE_CACHE or the parent containing pinned node_modules")
const key = "repository-import-public-local"
const apiToken = "local-repository-import-api-token"
const peerToken = randomUUID().replaceAll("-", "")
const gitToken = "localprivategitcredential2026"
const selection = { repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "aboiteau/import" }
const digest = value => createHash("sha256").update(value).digest("hex")
const safeEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_ALLOW_PROTOCOL: "file:https" }
const temporary = await mkdtemp(join(tmpdir(), "aboiteau-public-repository-import-"))
const persistent = join(temporary, "native-stow")
const dataDir = join(persistent, "repository"), cacheDir = join(persistent, "cache")
const workspace = join(temporary, "workspace"), stateRoot = join(temporary, "repository-state"), runDir = join(temporary, "repository-run")
await Promise.all([mkdir(cacheDir, { recursive: true }), mkdir(join(workspace, ".stow"), { recursive: true })])
const fixture = await privateGitFixture(temporary)
const phases = [], counts = { importAttempts: 0, imports: 0, privateCalls: 0 }
const stowWrites = { count: 0, bytes: 0, keys: [] }
let service, proxyServer, harness, readyBinding, conversationID, conversationGeneration
let stowMeter
let failBeforeImport = true, dropImportReply = true
const hostImportObservations = []
const hostResponses = []

const source = await fingerprintCandidate()
try {
  service = await startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir })
  await createBucket(service, cacheRoot)
  stowMeter = await startStowMeter(service.ready.endpoint, stowWrites)
  const readiness = { version: 1, workspace_id: "private-import-local", root: workspace, working_directory: workspace,
    registry_dir: join(workspace, ".stow"), bucket: "repo", endpoint: stowMeter.endpoint,
    region: service.ready.region, access_key_id: service.ready.accessKeyId, secret_access_key: service.ready.secretAccessKey }
  const importer = async request => runPeer({
    scope: { workspace, stateRoot, runDir, readiness, binding: readyBinding },
    tenantID: "private-import-local", conversationID, gitURL: fixture.url, gitToken, peerToken,
    authorization: request.headers.get("authorization") ?? "", body: await request.text(),
  })
  proxyServer = createServer((request, response) => { void privateHost(request, response, importer) })
  proxyServer.listen(0, "127.0.0.1"); await once(proxyServer, "listening")
  const address = proxyServer.address()
  assert.ok(address && typeof address !== "string")
  const privateHostURL = `http://127.0.0.1:${address.port}`
  harness = createTestHarness({ root: resolve(workerRoot, "../../.."), workers: [
    { configPath: join(workerRoot, "wrangler.repository-import.json"),
      vars: { API_TOKEN: apiToken, WORKSPACE_IMPORTER_PEER_TOKEN: peerToken } },
    { configPath: join(workerRoot, "wrangler.repository-import-proxy.json"),
      vars: { PRIVATE_HOST_URL: privateHostURL, PRIVATE_PEER_TOKEN: peerToken } },
    { configPath: join(workerRoot, "wrangler.repository-import-no-host.json"),
      vars: { API_TOKEN: apiToken } },
  ] })
  await harness.listen()

  const denied = await harness.fetch(`/api/conversations/${key}/workspace/repository`)
  assert.equal(denied.status, 401); await denied.body?.cancel()
  const env = await harness.getWorker().getEnv()
  let conversation = env.CONVERSATION.getByName(key)
  const configured = await conversation.fetch("https://conversation/fixture/configure", { method: "POST" })
  assert.equal(configured.status, 200)
  await configured.arrayBuffer()
  const initial = await publicRequest("GET", `/api/conversations/${key}/workspace/repository`)
  assert.equal(initial.workspaceRepository, null)
  assert.equal(counts.imports, 0)
  assert.equal(phases.length, 0)
  const selectedResponse = await publicRequest("PUT", `/api/conversations/${key}/workspace/repository`, selection)
  assert.equal(selectedResponse.status, 201)
  readyBinding = selectedResponse.body.workspaceRepository
  assert.equal(readyBinding.status, "pending")
  const identityResponse = await conversation.fetch("https://conversation/fixture/identity")
  const identity = await identityResponse.json()
  conversationID = identity.conversationID
  conversationGeneration = identity.generation
  assert.equal(counts.imports, 0, "public PUT must only record the repository selection")
  assert.equal(phases.length, 0, "public GET and PUT must not touch Stow")

  const message = { text: "Use CodeMode to read the selected repository README, append the verification line, and verify the committed revision.",
    delivery: "queue", idempotencyKey: "aboiteau-public-repository-import-v1" }
  const unavailable = await publicRequest("POST", `/api/conversations/${key}/messages`, message)
  assert.equal(unavailable.status, 503, JSON.stringify(unavailable.body))
  assert.equal(counts.importAttempts, 1)
  assert.equal(counts.imports, 0)
  assert.equal(phases.length, 0, "import failure must happen before workspace tools are dispatched")
  assert.equal(service.api.writeCount(), 0, "import failure must not publish a Stow snapshot")
  assert.equal(stowWrites.count, 0, "failed pre-operation import must not issue a Stow object PUT")
  await assertPendingWithoutDispatch(conversation)

  const lostAcknowledgement = await publicRequest("POST", `/api/conversations/${key}/messages`, message)
  assert.equal(lostAcknowledgement.status, 503, JSON.stringify({ body: lostAcknowledgement.body, hostResponses, git: fixture.counts(), writes: stowWrites }))
  assert.equal(counts.imports, 1, `the trusted host must materialize before the reply is dropped: ${JSON.stringify({status: lostAcknowledgement.status, body: lostAcknowledgement.body, attempts: counts.importAttempts, hostResponses})}`)
  assert.equal(phases.length, 0, "lost importer acknowledgement must hold model and workspace dispatch")
  assert.ok(stowWrites.count > 0, "the host must have durably written the snapshot before losing the acknowledgement")
  const lostAckWrites = stowWrites.count
  const lostAckGitRequests = fixture.counts().accepted
  await assertPendingWithoutDispatch(conversation)

  const admitted = await publicRequest("POST", `/api/conversations/${key}/messages`, message)
  assert.ok(admitted.status === 200 || admitted.status === 202, JSON.stringify(admitted.body))
  assert.equal(counts.importAttempts, 3)
  assert.equal(counts.imports, 2, "host retry should reuse the materialized import after its lost acknowledgement")
  const completed = await waitForTurn(key, admitted.body.turn.id)
  assert.equal(completed.turn.state, "completed", JSON.stringify(completed))
  assert.equal(completed.turn.accounting.state, "settled")
  assert.equal(completed.phase, "idle")
  const reply = await publicRequest("GET", `/api/conversations/${key}/turns/${encodeURIComponent(admitted.body.turn.id)}/reply`)
  assert.equal(reply.status, 200)
  const result = JSON.parse(reply.body.reply)
  assert.equal(result.sourceVerified, true)
  assert.equal(result.editVerified, true)
  assert.notEqual(result.importedRevision, result.revisionID)
  assert.equal(result.parentRevision, result.importedRevision)
  assert.equal(hostImportObservations.length, 2)
  assert.equal(hostImportObservations[0].reused, false)
  assert.equal(hostImportObservations[1].reused, true)
  assert.notEqual(hostImportObservations[0].pid, hostImportObservations[1].pid,
    "each trusted host attempt must run in a fresh Bun process")
  assert.equal(hostImportObservations[0].credentialLookups, 1)
  assert.equal(hostImportObservations[1].credentialLookups, 0,
    "receipt recovery must not request the Git credential again")
  assert.equal(hostImportObservations[1].gitRequestsBefore, hostImportObservations[1].gitRequestsAfter,
    "host receipt recovery must not clone Git again")
  assert.equal(hostImportObservations[1].writesBefore, hostImportObservations[1].writesAfter,
    "host receipt recovery must not rewrite Stow objects")
  assert.equal(hostImportObservations[1].writesBefore, lostAckWrites)
  assert.equal(hostImportObservations[1].gitRequestsBefore, lostAckGitRequests)

  const imported = await harness.getWorker().getEnv().then(current => current.CONVERSATION.getByName(key)
    .fetch("https://conversation/fixture/inspect")).then(response => response.json())
  assert.equal(imported.workspaceRepository.status, "bound")
  assert.equal(imported.workspaceRepositoryImport.bindingID, readyBinding.bindingID)
  assert.equal(imported.workspaceRepositoryImport.revisionID, result.importedRevision)
  assert.equal(imported.captureProof.importedRevision, result.importedRevision)
  assert.equal(imported.captureProof.finalRevision, result.revisionID)
  assert.equal(imported.nativeBinding, false)
  assert.equal(imported.modelCalls, 2)
  assert.equal(phases.filter(item => item.path === "/workspace-edit").length, 1)
  assert.ok(phases.filter(item => item.path === "/workspace-head").length >= 2)
  assert.ok(phases.filter(item => item.path === "/workspace-file").length >= 3)
  assert.ok(phases.filter(item => item.path === "/workspace-file").every(item => item.payload.path === "README.md"))

  const head = await service.api("workspace-head")
  assert.equal(head.revisionID, result.revisionID)
  const final = await service.api("workspace-read", { revisionID: result.revisionID })
  const readme = final.files.find(file => file.path === "README.md")
  assert.ok(readme)
  assert.equal(Buffer.from(readme.data).toString(), "private base\nVerified through the selected Stow revision.\n")
  assert.equal(final.parentRevision, result.importedRevision)
  assert.equal(fixture.counts().rejected, 0)

  const beforeRestartWrites = service.api.writeCount()
  assert.equal((await service.stop()).signal, null)
  service = undefined
  service = await startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir })
  const persistedHead = await service.api("workspace-head")
  assert.equal(persistedHead.revisionID, result.revisionID)
  const persisted = await service.api("workspace-read", { revisionID: result.revisionID })
  assert.deepEqual(persisted.files, final.files)
  const restartRequest = await conversation.fetch("https://conversation/fixture/restart", { method: "POST" }).then(response => response.json())
  assert.equal(restartRequest.scheduled, true)
  assert.equal(restartRequest.generation, conversationGeneration)
  const afterGeneration = await waitForConversationRestart(env.CONVERSATION, key, conversationGeneration)
  assert.notEqual(afterGeneration, conversationGeneration, "fixture must construct a fresh Conversation after abort")
  conversation = env.CONVERSATION.getByName(key)
  const replay = await publicRequest("POST", `/api/conversations/${key}/messages`, message)
  assert.ok(replay.status === 200 || replay.status === 202)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.turn.id, admitted.body.turn.id)
  const afterRestart = await harness.getWorker().getEnv().then(current => current.CONVERSATION.getByName(key)
    .fetch("https://conversation/fixture/inspect")).then(response => response.json())
  assert.deepEqual(afterRestart.workspaceRepositoryImport, imported.workspaceRepositoryImport)
  assert.equal(afterRestart.modelCalls, 2)
  assert.equal(counts.imports, 2, "idempotent replay after eviction must reuse the durable import identity")
  assert.equal(service.api.writeCount(), 0, "Stow service API reads and Conversation replay must not rewrite objects")
  assert.equal(beforeRestartWrites > 0, true)

  await verifyMissingImporter(harness)

  assert.deepEqual(await fingerprintCandidate(), source, "candidate changed while the public verifier was running")
  console.log(JSON.stringify({ schemaVersion: 1, result: "passed", source,
    scope: "authenticated public repository selection and message admission trigger trusted private Git import into standalone Stow, then embedded CodeMode consumes and edits that exact revision",
    localOnly: true, taskVM: false, deployment: false, externalProvider: false,
    public: { unauthorizedStatus: denied.status, selectionStatus: selectedResponse.status,
      selectionStatusBeforeAdmission: readyBinding.status, messageStatus: admitted.status,
      messageTurn: admitted.body.turn.id, turnState: completed.turn.state, accounting: completed.turn.accounting.state,
      replyRevision: result.revisionID },
    private: { importAttempts: counts.importAttempts, successfulImports: counts.imports,
      preOperationUnavailableNoDispatch: true, lostAcknowledgementRecovered: true,
      importerReplay: hostImportObservations, unavailableRetryNoDispatch: true,
      workspacePhases: phases.map(item => item.path), allowedReadPath: "README.md",
      importRevision: imported.workspaceRepositoryImport.revisionID, editedRevision: result.revisionID,
      noVM: imported.nativeBinding === false, modelCalls: imported.modelCalls },
    stow: { version: service.ready.binaryVersion, backend: "standalone native filesystem", samePersistentDataDir: true,
      importCommit: imported.workspaceRepositoryImport.commit, tree: imported.workspaceRepositoryImport.tree,
      snapshotSHA256: imported.workspaceRepositoryImport.snapshotSHA256, finalTreeRevision: persistedHead.revisionID,
      readmeSHA256: digest(Buffer.from(readme.data)), parentRevision: persisted.parentRevision,
      signedImportPutCount: stowWrites.count, writeCountBeforeRestart: beforeRestartWrites,
      writeCountAfterRestartReplay: service.api.writeCount() },
    noImporter: { pendingSelectionReturns503: true, modelCalls: 0, remainsPending: true },
    restart: { serviceRestarted: true, conversationRestarted: true,
      generationChanged: afterGeneration !== conversationGeneration, sameImportIdentity: true, replayedTurn: replay.body.turn.id,
      importerCallsAfterReplay: counts.imports },
    git: { fixtureHost: "127.0.0.1", authenticatedRequests: fixture.counts().accepted, rejectedRequests: fixture.counts().rejected },
  }, null, 2))
} finally {
  if (harness) await harness.close()
  if (service) await service.stop()
  if (stowMeter?.server.listening) await new Promise(resolveClose => stowMeter.server.close(() => resolveClose()))
  if (proxyServer?.listening) await new Promise((resolveClose, reject) => proxyServer.close(error => error ? reject(error) : resolveClose()))
  await new Promise(resolveClose => fixture.server.close(() => resolveClose()))
  await rm(temporary, { recursive: true, force: true })
}

async function privateHost(request, response, importer) {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname
  const parts = []
  let size = 0
  for await (const part of request) { size += part.length; if (size > 32 * 1024) { response.writeHead(413).end(); return } parts.push(Buffer.from(part)) }
  const body = Buffer.concat(parts)
  if (path === "/workspace/repository/import") {
    counts.importAttempts++
    if (failBeforeImport) { failBeforeImport = false; response.writeHead(503).end(); return }
    const writesBefore = stowWrites.count, gitRequestsBefore = fixture.counts().accepted
    const result = await importer(new Request(`http://private${path}`, { method: "POST",
      headers: { authorization: String(request.headers.authorization ?? ""), "content-type": "application/json" }, body }))
    const text = await result.text()
    hostResponses.push({ status: result.status, body: result.status === 200 ? "receipt" : text.slice(0, 200) })
    if (result.status === 200) {
      counts.imports++
      const receipt = JSON.parse(text)
      const observation = { status: result.status, reused: receipt.reused,
        pid: Number(result.headers.get("x-fixture-host-pid")),
        credentialLookups: Number(result.headers.get("x-fixture-credential-lookups")),
        writesBefore, writesAfter: stowWrites.count, gitRequestsBefore, gitRequestsAfter: fixture.counts().accepted }
      hostImportObservations.push(observation)
      if (dropImportReply) { dropImportReply = false; response.destroy(); return }
    }
    response.writeHead(result.status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(text); return
  }
  if (!["/workspace-head", "/workspace-file", "/workspace-edit", "/workspace-inspect"].includes(path)) { response.writeHead(404).end(); return }
  counts.privateCalls++
  const payload = body.length ? JSON.parse(body.toString("utf8")) : {}
  phases.push({ path, payload })
  try {
    const observed = await service.api(path.slice(1), payload)
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ observed }))
  } catch {
    response.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "workspace operation refused" }))
  }
}

async function createBucket(native, root) {
  const require = createRequire(join(root, "node_modules/@chester-hill-solutions/stow-s3/package.json"))
  const { CreateBucketCommand } = require("@aws-sdk/client-s3")
  await native.api.s3.send(new CreateBucketCommand({ Bucket: "repo" }))
}

async function startStowMeter(endpoint, counts) {
  const upstream = new URL(endpoint)
  const server = createServer((incoming, outgoing) => {
    if (incoming.method === "PUT") {
      counts.count++
      counts.bytes += Number(incoming.headers["content-length"] ?? 0)
      counts.keys.push(new URL(incoming.url ?? "/", endpoint).pathname.replace(/^\/repo\//, ""))
    }
    const target = new URL(incoming.url ?? "/", endpoint)
    const forward = httpRequest({ hostname: upstream.hostname, port: Number(upstream.port), path: target.pathname + target.search,
      method: incoming.method, headers: { ...incoming.headers, host: incoming.headers.host } }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(outgoing)
    })
    forward.on("error", () => outgoing.writeHead(502).end())
    incoming.pipe(forward)
  })
  server.listen(0, "127.0.0.1"); await once(server, "listening")
  const address = server.address(); assert.ok(address && typeof address !== "string")
  return { server, endpoint: `http://127.0.0.1:${address.port}` }
}

async function publicRequest(method, path, body) {
  const response = await harness.fetch(path, { method, headers: {
    authorization: `Bearer ${apiToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { text: text.slice(0, 1500) } }
  return { status: response.status, body: parsed, ...parsed }
}

async function waitForTurn(conversationKey, turnID) {
  const deadline = Date.now() + 120_000
  let latest
  while (Date.now() < deadline) {
    latest = await publicRequest("GET", `/api/conversations/${conversationKey}/turns`)
    const turn = latest.body.turns?.find(item => item.id === turnID)
    if (["completed", "failed"].includes(turn?.state) && latest.body.phase === "idle") return { ...latest.body, turn }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  assert.fail(`public Conversation turn failed to settle: ${JSON.stringify(latest)}`)
}

async function assertPendingWithoutDispatch(conversation) {
  const state = await conversation.fetch("https://conversation/fixture/status").then(response => response.json())
  assert.equal(state.workspaceRepository.status, "pending")
  assert.equal(state.workspaceRepositoryImport, null)
  assert.equal(state.modelCalls, 0, "repository import failure must precede model execution")
}

async function waitForConversationRestart(namespace, name, previousGeneration) {
  const deadline = Date.now() + 30_000
  let latest
  while (Date.now() < deadline) {
    try {
      latest = await namespace.getByName(name).fetch("https://conversation/fixture/identity").then(response => response.json())
      if (latest.generation !== previousGeneration) return latest.generation
    } catch { /* the Worker is between generations */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  assert.fail(`Conversation did not restart after its fixture abort: ${JSON.stringify(latest)}`)
}

async function verifyMissingImporter(server) {
  const worker = server.getWorker("aboiteau-local-private-import-no-host")
  const noHostKey = "repository-import-no-host-local"
  const path = `/api/conversations/${noHostKey}/workspace/repository`
  const headers = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" }
  const selectedResponse = await worker.fetch(path, { method: "PUT", headers, body: JSON.stringify(selection) })
  assert.equal(selectedResponse.status, 201)
  const selected = await selectedResponse.json()
  assert.equal(selected.workspaceRepository.status, "pending")
  const response = await worker.fetch(`/api/conversations/${noHostKey}/messages`, { method: "POST", headers,
    body: JSON.stringify({ text: "Use CodeMode to inspect the repository.", delivery: "queue", idempotencyKey: "no-importer-v1" }) })
  const responseBody = await response.text()
  assert.equal(response.status, 503, `${responseBody}\n${JSON.stringify(server.getLogs().slice(-20))}`)
  const env = await worker.getEnv()
  const status = await env.CONVERSATION.getByName(noHostKey).fetch("https://conversation/fixture/status").then(value => value.json())
  assert.equal(status.workspaceRepository.status, "pending")
  assert.equal(status.workspaceRepositoryImport, null)
  assert.equal(status.modelCalls, 0)
}

async function privateGitFixture(root) {
  const source = join(root, "source"), projects = join(root, "projects"), remote = join(projects, "fixture", "private.git")
  await mkdir(source, { recursive: true }); await mkdir(dirname(remote), { recursive: true })
  git(["init", "-b", "main"], source); git(["config", "user.name", "Private Fixture"], source)
  git(["config", "user.email", "private@example.invalid"], source)
  await writeFile(join(source, "README.md"), "private base\n")
  git(["add", "."], source); git(["commit", "-m", "private base"], source)
  git(["init", "--bare", "--", remote], root); git(["push", remote, "HEAD:refs/heads/main"], source)
  const gitCounts = { accepted: 0, rejected: 0 }
  const server = createServer((request, response) => { void serveGit(projects, request, response, gitCounts) })
  server.listen(0, "127.0.0.1"); await once(server, "listening")
  const address = server.address(); assert.ok(address && typeof address !== "string")
  return { url: `http://127.0.0.1:${address.port}/fixture/private.git`, server, counts: () => ({ ...gitCounts }) }
}

function git(args, cwd) {
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: safeEnv,
    stdio: ["ignore", "ignore", "pipe"], timeout: 20_000 })
}

async function serveGit(projects, request, response, counts) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const expectedAuthorization = `Basic ${Buffer.from(`x-access-token:${gitToken}`).toString("base64")}`
  const authorization = request.headers.authorization?.replace(/^basic /i, "Basic ")
  if (authorization !== expectedAuthorization) {
    counts.rejected++; request.resume(); response.writeHead(401).end(); return
  }
  counts.accepted++
  const chunks = []
  for await (const part of request) chunks.push(Buffer.from(part))
  const body = Buffer.concat(chunks)
  const output = execFileSync("git", ["http-backend"], { cwd: projects, env: { ...safeEnv, GIT_ALLOW_PROTOCOL: "",
    GIT_PROJECT_ROOT: projects, GIT_HTTP_EXPORT_ALL: "1", GATEWAY_INTERFACE: "CGI/1.1", SERVER_PROTOCOL: "HTTP/1.1",
    SERVER_SOFTWARE: "private-repository-fixture", SERVER_NAME: "127.0.0.1", SERVER_PORT: "80",
    REQUEST_METHOD: request.method ?? "GET", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REMOTE_ADDR: "127.0.0.1",
    CONTENT_TYPE: String(request.headers["content-type"] ?? ""), CONTENT_LENGTH: String(body.length) },
    input: body, encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 20_000 })
  const boundary = output.indexOf("\r\n\r\n")
  if (boundary < 0 || boundary > 8192) { response.writeHead(500).end(); return }
  const headers = {}, lines = output.subarray(0, boundary).toString("latin1").split("\r\n")
  let status = 200
  for (const line of lines) {
    const colon = line.indexOf(":"); if (colon < 0) continue
    const name = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1).trim()
    if (name === "status") status = Number.parseInt(value, 10); else headers[name] = value
  }
  response.writeHead(status, headers).end(output.subarray(boundary + 4))
}

async function runPeer(packet) {
  const peer = spawn("bun", ["--no-install", join(repo, "bench/hybrid/harness/repository-import-peer.ts")], {
    env: { PATH: safeEnv.PATH, TMPDIR: tmpdir() }, stdio: ["pipe", "pipe", "inherit"], timeout: 90_000,
  })
  const exited = once(peer, "exit")
  peer.stdin.end(JSON.stringify(packet))
  const chunks = []
  for await (const bytes of peer.stdout) chunks.push(bytes)
  const [code] = await exited
  assert.equal(code, 0, "the private Bun host must exit cleanly")
  const result = JSON.parse(Buffer.concat(chunks).toString())
  return new Response(result.body, { status: result.status, headers: { "content-type": "application/json",
    "x-fixture-host-pid": String(result.pid), "x-fixture-credential-lookups": String(result.credentialLookups) } })
}

async function fingerprintCandidate() {
  const stagedRoot = resolve(workerRoot, "../../..")
  const inputs = [
    ...["src/index.ts", "src/conversation.ts", "src/conversation/session-host.ts", "src/conversation/session-owner.ts",
      "src/conversation/message-pipeline.ts", "src/conversation/workspace-file-tools.ts", "src/conversation/repository-import.ts",
      "src/conversation/workspace-repository-route.ts", "src/state.ts", "src/workspace-repository.ts"].map(path => [stagedRoot, path]),
    ...["provider.ts", "repository-import-program.ts", "repository-import-conversation.ts", "repository-import-entry.ts",
      "repository-import-proxy.ts", "wrangler.repository-import.json", "wrangler.repository-import-proxy.json",
      "wrangler.repository-import-no-host.json"].map(path => [stagedRoot, "bench/hybrid/harness/" + path]),
    ...["workspace-repository.ts", "workspace-check-snapshot.ts", "workspace-repository-import.ts", "workspace-repository-import-service.ts",
      "workspace-repository-import-stow.ts", "src/stow-workspace-check-source.ts", "runtime/stow/s3-signing.ts", "runtime/stow/workspace.mjs",
      "runtime/stow/workspace-core.mjs", "runtime/stow/workspace-format.mjs", "runtime/stow/workspace-writers.mjs",
      "bench/hybrid/storage/native-service.mjs", "bench/hybrid/harness/repository-import-public-verify.mjs", "bench/hybrid/harness/repository-import-peer.ts",
      "bench/hybrid/harness/repository-import-transport.ts", "bench/hybrid/harness/bun.lock", "bench/hybrid/storage/bun.lock",
      "bench/hybrid/acceptance.json"].map(path => [repo, path]),
  ]
  const files = await Promise.all(inputs.map(async ([root, path]) => ({ path, sha256: digest(await readFile(join(root, path))) })))
  return { sha256: digest(JSON.stringify(files)), files }
}
