import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { build } from "esbuild"
import { createTestHarness } from "wrangler"

const repo = resolve(process.env.ABOITEAU_REPO_ROOT ?? resolve(import.meta.dirname, "../../.."))
const digest = value => createHash("sha256").update(value).digest("hex")
const selection = { repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "aboiteau/managed-import" }
let apiToken, conversationKey
const bunBinary = process.env.BUN_BINARY ?? "bun"
const token = "gpx_" + digest("managed-import-loopback-fixture")
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_ALLOW_PROTOCOL: "file:https" }
const runtimeInputs = ["runtime/opencode/package.json", "runtime/opencode/provider-catalog.ts"]
const sourceFiles = [
  ...runtimeInputs,
  "bench/hybrid/standalone/prepare-managed-checkout.ts",
  "scripts/serve-workspace-import.ts", "scripts/managed-stow.ts", "scripts/managed-workspace-routes.ts",
  "scripts/managed-stow-authority.ts",
  "scripts/importer-scope.ts", "scripts/provision-import-scope.ts", "workspace-repository-import-service.ts",
  "workspace-repository-import.ts", "workspace-repository-import-stow.ts", "workspace-repository.ts",
  "workspace-check-snapshot.ts", "blood/backend/aboiteau_backend.wasm", "stow-workspace.ts", "runtime/stow/s3-signing.ts",
  "src/control-auth.ts", "src/http-json.ts", "src/workspace-file-limits.ts", "src/workspace-revision-snapshot.ts",
  "src/stow-workspace-check-source.ts", "src/workspace-check-snapshot.ts", "src/workspace-repository.ts",
  "runtime/stow/workspace.mjs", "runtime/stow/workspace-core.mjs", "runtime/stow/workspace-format.mjs",
  "runtime/stow/workspace-writers.mjs", "bench/hybrid/harness/repository-import-transport.ts",
  "bench/hybrid/harness/provider.ts", "bench/hybrid/harness/repository-import-program.ts",
  "bench/hybrid/harness/repository-import-conversation.ts", "bench/hybrid/harness/repository-import-entry.ts",
  "bench/hybrid/harness/repository-import-proxy.ts", "bench/hybrid/harness/wrangler.repository-import.json",
  "bench/hybrid/harness/wrangler.repository-import-proxy.json",
  "src/index.ts", "src/conversation.ts", "src/conversation/repository-import.ts", "src/conversation/session-host.ts",
  "src/conversation/workspace-file-tools.ts", "src/conversation/workspace-repository-route.ts",
  "src/conversation/message-pipeline.ts", "src/conversation/sessions.ts", "src/state.ts", "src/env.ts",
  "src/workspace-peer.ts",
]

function git(args, cwd) {
  try {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
    }).toString().trim()
  } catch { throw new Error("Local Git fixture failed") }
}

function parseCGI(wire) {
  const split = wire.indexOf("\r\n\r\n")
  assert.ok(split >= 0 && split < 8192, "Git backend response headers are bounded")
  let status = 200
  const headers = {}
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
  const chunks = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const body = Buffer.concat(chunks), url = new URL(request.url ?? "/", "http://127.0.0.1")
  const output = execFileSync("git", ["http-backend"], { cwd: projectRoot, env: {
    ...env, GIT_ALLOW_PROTOCOL: "", GIT_PROJECT_ROOT: projectRoot, GIT_HTTP_EXPORT_ALL: "1", GATEWAY_INTERFACE: "CGI/1.1",
    SERVER_PROTOCOL: "HTTP/1.1", SERVER_SOFTWARE: "managed-stow-fixture", SERVER_NAME: "127.0.0.1", SERVER_PORT: "80",
    REQUEST_METHOD: request.method ?? "GET", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REMOTE_ADDR: "127.0.0.1",
    REMOTE_USER: "fixture", CONTENT_TYPE: String(request.headers["content-type"] ?? ""), CONTENT_LENGTH: String(body.length),
    ...(request.headers["git-protocol"] ? { HTTP_GIT_PROTOCOL: String(request.headers["git-protocol"]) } : {}),
  }, input: body, encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 20_000 })
  const parsed = parseCGI(output)
  response.writeHead(parsed.status, parsed.headers)
  response.end(parsed.body)
}

async function privateGitFixture(root) {
  const source = join(root, "source"), projects = join(root, "projects"), remote = join(projects, "fixture", "private.git")
  await mkdir(source, { recursive: true }); await mkdir(dirname(remote), { recursive: true })
  git(["init", "-b", "main"], source)
  git(["config", "user.name", "Managed Import Fixture"], source)
  git(["config", "user.email", "fixture@example.invalid"], source)
  await writeFile(join(source, "README.md"), "private base\n")
  await mkdir(join(source, "bin")); await writeFile(join(source, "bin", "check"), "#!/bin/sh\nexit 0\n")
  await chmod(join(source, "bin", "check"), 0o755)
  git(["add", "."], source); git(["commit", "-m", "managed base"], source)
  const baseCommit = git(["rev-parse", "HEAD"], source)
  git(["init", "--bare", "--", remote], root); git(["push", remote, "HEAD:refs/heads/main"], source)
  const expected = "Basic " + Buffer.from("x-access-token:" + token).toString("base64")
  let accepted = 0, rejected = 0
  const server = createServer((request, response) => {
    if (request.headers.authorization?.replace(/^basic /i, "Basic ") !== expected) {
      rejected++; request.resume(); response.writeHead(401, { "www-authenticate": 'Basic realm="private fixture"' }).end(); return
    }
    accepted++
    void serveGit(projects, request, response).catch(() => response.writeHead(500).end())
  })
  server.listen(0, "127.0.0.1"); await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return { server, baseCommit, url: "http://127.0.0.1:" + address.port + "/fixture/private.git",
    counts: () => ({ accepted, rejected }) }
}

async function prepareBoundCheckout(root, fixture, binding) {
  const helper = join(dirname(fileURLToPath(import.meta.url)), "prepare-managed-checkout.ts")
  const child = spawn(bunBinary, ["--no-install", helper, root, fixture.url, JSON.stringify(binding), fixture.baseCommit], {
    cwd: repo, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), LANG: "C", FIXTURE_GIT_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000)
  let code, stdout, stderr
  try {
    ;[[code], stdout, stderr] = await Promise.all([once(child, "exit"), collect(child.stdout, 1024 * 1024), collect(child.stderr, 256 * 1024)])
  } finally { clearTimeout(timer) }
  assert.equal(code, 0, "prepared checkout failed: " + stderr.slice(0, 1000) + " git=" + JSON.stringify(fixture.counts()))
  const prepared = JSON.parse(stdout)
  assert.equal(prepared.imported.binding.baseCommit, fixture.baseCommit)
  assert.equal(prepared.imported.reused, false)
  return prepared
}

async function stagePublicHarness(publicRoot, cacheRoot) {
  await mkdir(publicRoot, { mode: 0o700 })
  await Promise.all([
    cp(join(repo, "src"), join(publicRoot, "src"), { recursive: true }),
    cp(join(repo, "runtime/stow"), join(publicRoot, "runtime/stow"), { recursive: true }),
    cp(join(repo, "bench/hybrid/harness"), join(publicRoot, "bench/hybrid/harness"), {
      recursive: true,
      filter: source => !source.endsWith("/.wrangler") && !source.includes("/.wrangler/") && !source.endsWith("/node_modules"),
    }),
    ...[...runtimeInputs, "workspace-repository.ts", "workspace-repository-import.ts", "workspace-repository-import-service.ts",
      "workspace-repository-import-stow.ts", "workspace-check-snapshot.ts", "workspace-sync.ts", "blood/backend/aboiteau_backend.wasm", "stow-workspace.ts"]
      .map(file => cp(join(repo, file), join(publicRoot, file))),
  ])
  // The staged Worker imports both product and harness dependencies.
  const dependencies = new Map()
  for (const [manifest, root] of [["package.json", repo], ["bench/hybrid/harness/package.json", cacheRoot]]) {
    const pkg = JSON.parse(await readFile(join(repo, manifest), "utf8"))
    for (const name of Object.keys(pkg.dependencies)) dependencies.set(name, root)
  }
  for (const [name, root] of dependencies) {
    const target = join(publicRoot, "node_modules", name)
    await mkdir(dirname(target), { recursive: true })
    await symlink(join(root, "node_modules", name), target, "dir")
  }
  const harnessDir = join(publicRoot, "bench/hybrid/harness")
  const configPath = join(harnessDir, "wrangler.repository-import.json")
  const config = JSON.parse(await readFile(configPath, "utf8"))
  config.d1_databases = [{ binding: "TENANCY", database_name: "managed-fixture", database_id: crypto.randomUUID() }]
  await writeFile(configPath, JSON.stringify(config))
  return harnessDir
}

async function configureTenant(root, env) {
  const outfile = join(root, "tenant-fixture.mjs")
  await build({
    stdin: { contents: 'export * from "./test/helpers/tenant-api-key"; export * from "./test/helpers/tenancy-schema"', resolveDir: repo },
    bundle: true, platform: "node", format: "esm", loader: { ".sql": "text" }, outfile,
  })
  const helpers = await import("file://" + outfile)
  await helpers.applyTenancySchema(env.TENANCY)
  for (const file of ["0005_tenancy_quota.sql", "0006_quota_integration.sql"]) {
    await helpers.applyMigration(env.TENANCY, await readFile(join(repo, "migrations", file), "utf8"))
  }
  apiToken = await helpers.defaultTenantKey(env)
  conversationKey = helpers.defaultConversationKey("managed-stow-public-conversation")
}

async function readLine(stream) {
  let bytes = Buffer.alloc(0)
  for await (const part of stream) {
    bytes = Buffer.concat([bytes, Buffer.from(part)])
    const newline = bytes.indexOf(0x0a)
    if (newline >= 0) {
      assert.equal(bytes.subarray(newline + 1).toString("utf8").trim(), "", "stdout may contain only listening JSON")
      return JSON.parse(bytes.subarray(0, newline).toString("utf8"))
    }
    assert.ok(bytes.length <= 2048, "managed host startup output is bounded")
  }
  throw new Error("Managed host exited before announcing its address")
}

async function collect(stream, maxBytes = 64 * 1024) {
  const chunks = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.length
    if (length > maxBytes) throw new Error("subprocess output exceeded its bound")
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString("utf8")
}

function hostEnv(packageDir) {
  return { PATH: env.PATH, HOME: packageDir, LANG: "C", ABOITEAU_GIT_CREDENTIAL: "unused-loopback-fixture",
    HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1" }
}

async function launchHost(bundle, packageDir, scope) {
  const child = spawn(bunBinary, ["--no-install", bundle, scope, "0"], {
    cwd: packageDir, env: hostEnv(packageDir),
    stdio: ["ignore", "pipe", "pipe"],
  })
  try {
    const line = await readLine(child.stdout)
    assert.equal(typeof line.listening, "string")
    const origin = new URL(line.listening)
    assert.equal(origin.hostname, "127.0.0.1")
    return { child, origin, exited: once(child, "exit").then(([code]) => code) }
  } catch (error) { child.kill("SIGKILL"); await once(child, "exit"); throw error }
}

async function post(origin, path, peer, body = {}) {
  return fetch(new URL(path, origin), { method: "POST", headers: { authorization: "Bearer " + peer, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
}

async function publicRequest(harness, method, path, body) {
  const response = await harness.fetch(path, { method, headers: { authorization: "Bearer " + apiToken,
    ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { text: text.slice(0, 1200) } }
  return { status: response.status, body: parsed, ...parsed }
}

function privateBridge(getTarget) {
  const allowed = new Set(["/workspace/repository/import", "/workspace-head", "/workspace-file", "/workspace-edit", "/workspace-inspect"])
  return createServer((incoming, outgoing) => {
    void (async () => {
      const path = new URL(incoming.url ?? "/", "http://127.0.0.1").pathname
      if (incoming.method !== "POST" || !allowed.has(path)) { outgoing.writeHead(404).end(); return }
      const chunks = []
      let size = 0
      for await (const part of incoming) {
        size += part.length
        if (size > 40 * 1024) { outgoing.writeHead(413).end(); return }
        chunks.push(Buffer.from(part))
      }
      const target = getTarget()
      if (!target) { outgoing.writeHead(503).end(); return }
      const response = await fetch(new URL(path, target.origin), { method: "POST",
        headers: { authorization: "Bearer " + target.peer, "content-type": "application/json" },
        body: Buffer.concat(chunks), signal: AbortSignal.timeout(120_000) })
      let body = Buffer.from(await response.arrayBuffer())
      if (response.ok && path !== "/workspace/repository/import") {
        body = Buffer.from(JSON.stringify({ observed: JSON.parse(body.toString("utf8")) }))
      }
      outgoing.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store" }).end(body)
    })().catch(() => { if (!outgoing.headersSent) outgoing.writeHead(503); outgoing.end() })
  })
}

async function waitForTurn(harness, turnID) {
  const deadline = Date.now() + 120_000
  let latest
  while (Date.now() < deadline) {
    latest = await publicRequest(harness, "GET", "/api/conversations/" + conversationKey + "/turns")
    const turn = latest.body.turns?.find(item => item.id === turnID)
    if (["completed", "failed"].includes(turn?.state) && latest.body.phase === "idle") return { ...latest.body, turn }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  assert.fail("public Conversation turn did not settle: " + JSON.stringify(latest))
}

async function stopHost(host) {
  if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill("SIGTERM")
  const code = await host.exited
  assert.equal(host.child.signalCode, null, "managed host must shut down cleanly")
  assert.equal(code, 0)
}

const cacheRoot = resolve(process.argv[2] ?? process.env.STOW_FIXTURE_CACHE ?? "")
if (!process.argv[2] && !process.env.STOW_FIXTURE_CACHE) throw new Error("Pass the parent containing node_modules/@chester-hill-solutions/stow-s3")
const stowCacheRoot = resolve(process.env.STOW_PACKAGE_CACHE ?? cacheRoot)
const stowPackage = join(stowCacheRoot, "node_modules/@chester-hill-solutions/stow-s3")
const stowPackageInfo = JSON.parse(await readFile(join(stowPackage, "package.json"), "utf8"))
const { resolveStowBinary } = await import("file://" + join(stowPackage, "dist/index.js"))
const stowBinary = resolveStowBinary(), stowSHA256 = digest(await readFile(stowBinary))
const temporary = await mkdtemp(join(tmpdir(), "aboiteau-managed-stow-"))
const packageDir = await mkdtemp(join(tmpdir(), "aboiteau-managed-stow-package-"))
await chmod(temporary, 0o700)
await chmod(packageDir, 0o700)
const fixture = await privateGitFixture(temporary)
let host, publicHarness, bridgeServer
let bridgeTarget
try {
  const bridgePeer = "managedstandalonepublicbridge2026"
  bridgeServer = privateBridge(() => bridgeTarget)
  bridgeServer.listen(0, "127.0.0.1")
  await once(bridgeServer, "listening")
  const bridgeAddress = bridgeServer.address()
  assert.ok(bridgeAddress && typeof bridgeAddress !== "string")
  const bridgeURL = "http://127.0.0.1:" + bridgeAddress.port
  const publicRoot = join(temporary, "public-root")
  const harnessDir = await stagePublicHarness(publicRoot, cacheRoot)
  process.stderr.write("phase: public Worker source staged\n")
  publicHarness = createTestHarness({ root: publicRoot, workers: [
    { configPath: join(harnessDir, "wrangler.repository-import.json"),
      vars: { WORKSPACE_ID: "private-import-local", WORKSPACE_IMPORTER_PEER_TOKEN: bridgePeer } },
    { configPath: join(harnessDir, "wrangler.repository-import-proxy.json"),
      vars: { PRIVATE_HOST_URL: bridgeURL, PRIVATE_PEER_TOKEN: bridgePeer } },
  ] })
  process.stderr.write("phase: starting local Conversation harness\n")
  await publicHarness.listen()
  process.stderr.write("phase: local Conversation harness ready\n")
  const workerEnv = await publicHarness.getWorker().getEnv()
  await configureTenant(temporary, workerEnv)
  const conversation = workerEnv.CONVERSATION.getByName(conversationKey)
  const configuredResponse = await conversation.fetch("https://conversation/fixture/configure", { method: "POST" })
  assert.equal(configuredResponse.status, 200)
  await configuredResponse.arrayBuffer()
  const identityResult = await conversation.fetch("https://conversation/fixture/identity")
  const conversationIdentity = await identityResult.json()
  const publicSelection = await publicRequest(publicHarness, "PUT",
    "/api/conversations/" + conversationKey + "/workspace/repository", selection)
  assert.equal(publicSelection.status, 201, JSON.stringify(publicSelection.body))
  assert.equal(publicSelection.body.workspaceRepository.status, "pending")
  const selectedBinding = publicSelection.body.workspaceRepository
  const prepared = await prepareBoundCheckout(temporary, fixture, selectedBinding)
  const scopeRoot = join(temporary, "scope")
  const identity = { tenantID: "private-import-local", conversationID: conversationIdentity.conversationID, workspaceID: "private-import-local",
    bucket: "managed-restart-proof", binding: { ...prepared.imported.binding, status: "pending", baseCommit: null } }
  const selectionFile = join(temporary, "selection.json")
  await writeFile(selectionFile, JSON.stringify({ workspaceRepository: identity.binding }), { mode: 0o600 })
  const build = spawnSync(bunBinary, ["build", join(repo, "scripts/serve-workspace-import.ts"), "--target=bun", "--outdir=" + packageDir], {
    cwd: repo, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: packageDir, LANG: "C" }, encoding: "utf8",
  })
  assert.equal(build.status, 0, "standalone importer bundle failed: " + String(build.stderr).slice(0, 1200))
  const bundlePath = join(packageDir, "serve-workspace-import.js"), bundleSHA256 = digest(await readFile(bundlePath))
  const init = spawnSync(bunBinary, ["--no-install", bundlePath, "init-managed", scopeRoot,
    identity.tenantID, identity.conversationID, identity.workspaceID, identity.bucket, selectionFile, stowBinary, stowSHA256], {
    cwd: packageDir, env: hostEnv(packageDir), encoding: "utf8",
  })
  assert.equal(init.status, 0, "managed scope initialization failed: " + String(init.stderr).slice(0, 1200))
  assert.deepEqual(JSON.parse(init.stdout), { status: "installed" })
  await Promise.all([
    cp(prepared.workspace, join(scopeRoot, "checkout"), { recursive: true }),
    cp(prepared.stateRoot, join(scopeRoot, "state"), { recursive: true }),
    cp(prepared.runDir, join(scopeRoot, "run"), { recursive: true }),
  ])
  await Promise.all([chmod(join(scopeRoot, "state"), 0o700), chmod(join(scopeRoot, "run"), 0o700)])
  const peer = (await readFile(join(scopeRoot, "peer-token"), "utf8")).trim()
  const first = await launchHost(bundlePath, packageDir, scopeRoot)
  host = first
  bridgeTarget = { origin: first.origin, peer }
  const competitor = spawn(bunBinary, ["--no-install", bundlePath, scopeRoot, "0"], {
    cwd: packageDir, env: hostEnv(packageDir),
    stdio: ["ignore", "pipe", "pipe"],
  })
  const [competitorCode, competitorOut, competitorErr] = await Promise.all([
    once(competitor, "exit").then(([code]) => code), collect(competitor.stdout), collect(competitor.stderr),
  ])
  assert.notEqual(competitorCode, 0, "competing host unexpectedly acquired managed scope")
  assert.equal(competitorOut.trim(), "", "rejected competing host must not announce an address")
  assert.ok(!competitorErr.includes(peer), "peer credential leaked in host startup failure")
  const gitRequestsBeforePublicTurn = fixture.counts().accepted
  const message = { text: "Use CodeMode to read the selected repository README, append the verification line, and verify the committed revision.",
    delivery: "queue", idempotencyKey: "managed-stow-public-turn-v1" }
  const admitted = await publicRequest(publicHarness, "POST", "/api/conversations/" + conversationKey + "/messages", message)
  assert.ok(admitted.status === 200 || admitted.status === 202, JSON.stringify(admitted.body))
  const completed = await waitForTurn(publicHarness, admitted.body.turn.id)
  assert.equal(completed.turn.state, "completed", JSON.stringify(completed))
  assert.equal(completed.turn.accounting.state, "settled")
  const reply = await publicRequest(publicHarness, "GET",
    "/api/conversations/" + conversationKey + "/turns/" + encodeURIComponent(admitted.body.turn.id) + "/reply")
  assert.equal(reply.status, 200)
  const result = JSON.parse(reply.body.reply)
  assert.equal(result.sourceVerified, true)
  assert.equal(result.editVerified, true)
  assert.notEqual(result.importedRevision, result.revisionID)
  assert.equal(result.parentRevision, result.importedRevision)
  assert.equal(result.importedRevision, prepared.imported.revisionID, JSON.stringify({
    actual: result.importedRevision, prepared: prepared.imported.revisionID,
    selectedBindingID: selectedBinding.bindingID, preparedBindingID: prepared.imported.binding.bindingID,
    selectedCommit: selectedBinding.baseCommit, preparedCommit: prepared.imported.binding.baseCommit,
  }))
  assert.equal(fixture.counts().accepted, gitRequestsBeforePublicTurn, "public import re-cloned the prepared repository")
  const fixtureInspection = await conversation.fetch("https://conversation/fixture/inspect").then(response => response.json())
  assert.equal(fixtureInspection.workspaceRepository.status, "bound")
  assert.equal(fixtureInspection.workspaceRepository.bindingID, selectedBinding.bindingID)
  assert.equal(fixtureInspection.workspaceRepositoryImport.revisionID, result.importedRevision)
  assert.equal(fixtureInspection.captureProof.importedRevision, result.importedRevision)
  assert.equal(fixtureInspection.captureProof.finalRevision, result.revisionID)
  assert.equal(fixtureInspection.nativeBinding, false)
  assert.equal(fixtureInspection.modelCalls, 2)
  const receipt = fixtureInspection.workspaceRepositoryImport
  const selectedAfter = await publicRequest(publicHarness, "GET", "/api/conversations/" + conversationKey + "/workspace/repository")
  assert.equal(selectedAfter.status, 200)
  assert.equal(selectedAfter.body.workspaceRepository.status, "bound")

  const initialHead = await (await post(first.origin, "/workspace-head", peer)).json()
  assert.equal(initialHead.revisionID, result.revisionID, "live head should be the CodeMode edit child")
  assert.notEqual(initialHead.revisionID, result.importedRevision)
  const originalResponse = await post(first.origin, "/workspace-file", peer, { revisionID: result.importedRevision, path: "README.md" })
  assert.equal(originalResponse.status, 200)
  assert.deepEqual(Buffer.from((await originalResponse.json()).file.data), Buffer.from("private base\n"))
  const edit = await (await post(first.origin, "/workspace-inspect", peer, {
    revisionID: result.revisionID, parentRevision: result.importedRevision,
  })).json()
  assert.equal(edit.status, "committed")
  assert.equal(edit.writes, 0, "public edit receipt inspection must be read-only")
  const editCandidate = result.revisionID
  const editRead = await post(first.origin, "/workspace-file", peer, { revisionID: editCandidate, path: "README.md" })
  assert.deepEqual(Buffer.from((await editRead.json()).file.data),
    Buffer.from("private base\nVerified through the selected Stow revision.\n"))
  const gitRequestsAfterTurn = fixture.counts().accepted
  await stopHost(first)
  host = undefined
  const restarted = await launchHost(bundlePath, packageDir, scopeRoot)
  host = restarted
  bridgeTarget = { origin: restarted.origin, peer }
  const replay = await publicRequest(publicHarness, "POST", "/api/conversations/" + conversationKey + "/messages", message)
  assert.ok(replay.status === 200 || replay.status === 202)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.turn.id, admitted.body.turn.id)
  const replayInspection = await conversation.fetch("https://conversation/fixture/inspect").then(response => response.json())
  assert.equal(replayInspection.workspaceRepositoryImport.revisionID, result.importedRevision)
  assert.equal(replayInspection.modelCalls, 2)
  const restartedHead = await (await post(restarted.origin, "/workspace-head", peer)).json()
  assert.equal(restartedHead.revisionID, editCandidate)
  const oldRead = await post(restarted.origin, "/workspace-file", peer, { revisionID: result.importedRevision, path: "README.md" })
  assert.deepEqual(Buffer.from((await oldRead.json()).file.data), Buffer.from("private base\n"))
  const newRead = await post(restarted.origin, "/workspace-file", peer, { revisionID: editCandidate, path: "README.md" })
  assert.deepEqual(Buffer.from((await newRead.json()).file.data),
    Buffer.from("private base\nVerified through the selected Stow revision.\n"))
  assert.equal(fixture.counts().accepted, gitRequestsAfterTurn, "restart/replay caused a Git clone")
  const authorityMarker = JSON.parse(await readFile(join(scopeRoot, "managed-stow-authority.json"), "utf8"))
  assert.equal(authorityMarker.schemaVersion, 1)
  assert.match(authorityMarker.identity, /^[a-f0-9]{64}$/)
  await stopHost(restarted)
  host = undefined
  bridgeTarget = undefined
  const restoredScope = join(temporary, "restored-complete-scope")
  await cp(scopeRoot, restoredScope, { recursive: true })
  const restored = await launchHost(bundlePath, packageDir, restoredScope)
  host = restored
  const restoredPeer = (await readFile(join(restoredScope, "peer-token"), "utf8")).trim()
  assert.equal(restoredPeer, peer)
  const copiedImport = await post(restored.origin, "/workspace/repository/import", restoredPeer, {
    schemaVersion: 1, tenantID: identity.tenantID, conversationID: identity.conversationID, binding: prepared.imported.binding,
  })
  assert.equal(copiedImport.status, 200)
  const copiedReceipt = await copiedImport.json()
  assert.equal(copiedReceipt.reused, true)
  assert.equal(copiedReceipt.revisionID, receipt.revisionID)
  assert.equal((await (await post(restored.origin, "/workspace-head", restoredPeer)).json()).revisionID, result.revisionID)
  const restoredBase = await post(restored.origin, "/workspace-file", restoredPeer, { revisionID: result.importedRevision, path: "README.md" })
  assert.deepEqual(Buffer.from((await restoredBase.json()).file.data), Buffer.from("private base\n"))
  const restoredEdit = await post(restored.origin, "/workspace-file", restoredPeer, { revisionID: result.revisionID, path: "README.md" })
  assert.deepEqual(Buffer.from((await restoredEdit.json()).file.data),
    Buffer.from("private base\nVerified through the selected Stow revision.\n"))
  await stopHost(restored)
  host = undefined
  const damagedScope = join(temporary, "missing-stow-data")
  await cp(scopeRoot, damagedScope, { recursive: true })
  await rm(join(damagedScope, "stow-data"), { recursive: true, force: true })
  const damaged = spawn(bunBinary, ["--no-install", bundlePath, damagedScope, "0"], {
    cwd: packageDir, env: hostEnv(packageDir),
    stdio: ["ignore", "pipe", "pipe"],
  })
  const [damagedCode, damagedOut, damagedErr] = await Promise.all([
    once(damaged, "exit").then(([code]) => code), collect(damaged.stdout), collect(damaged.stderr),
  ])
  assert.notEqual(damagedCode, 0, "managed host accepted missing persisted Stow data")
  assert.equal(damagedOut.trim(), "", "missing Stow data must fail before listening")
  assert.ok(!damagedErr.includes(peer), "missing-data failure leaked private peer token")
  const sourceManifest = await Promise.all(sourceFiles.map(async path => ({ path, sha256: digest(await readFile(join(repo, path))) })))
  process.stdout.write(JSON.stringify({
    schemaVersion: 1, result: "passed", scope: "public Conversation admission, CodeMode inspect/edit and restart against standalone managed filesystem Stow",
    localOnly: true, taskVMsStarted: 0, paidOrHostedOperations: false,
    stow: { version: stowPackageInfo.version, binaryPath: stowBinary, binarySHA256: stowSHA256, backend: "filesystem", scopeBucket: identity.bucket },
    package: { directory: packageDir, bundleSHA256, sourceManifest },
    host: { managedReadyBeforeListening: true, stdoutOnlyListeningRecord: true, competingOwnerRejected: true,
      generations: 2, restartReusedScope: true, peerCredentialNotReturned: true,
      persistedAuthorityMarkerVerified: true, completeQuiescentScopeCopyRecovered: true,
      copiedImportReceiptStable: true, copiedOriginalAndEditedNamedRevisionsVerified: true,
      missingStowDataRejectedBeforeListening: true },
    public: { selectionStatus: publicSelection.status, admissionStatus: admitted.status, turnState: completed.turn.state,
      accountingState: completed.turn.accounting.state, replayedTurn: replay.body.turn.id, modelCalls: replayInspection.modelCalls,
      importRevision: result.importedRevision, editedRevision: result.revisionID, editParent: result.parentRevision,
      fixtureNativeBinding: fixtureInspection.nativeBinding },
    repository: { canonicalURL: selection.repository, fixtureHost: "127.0.0.1", baseCommit: fixture.baseCommit,
      bindingID: receipt.bindingID, importRevision: receipt.revisionID, acceptedGitRequests: fixture.counts().accepted,
      gitRequestsAfterPreparation: 0, receiptStableAfterRestart: replayInspection.workspaceRepositoryImport.revisionID === receipt.revisionID },
    workspace: { initialRevision: result.importedRevision, editedRevision: editCandidate, headAfterRestart: editCandidate,
      editParent: result.parentRevision, oldNamedReadVerified: true, newNamedReadVerified: true, readOnlyInspectWrites: edit.writes },
  }, null, 2) + "\n")
} finally {
  if (host) await stopHost(host)
  if (publicHarness) await publicHarness.close()
  if (bridgeServer?.listening) await new Promise(resolveClose => bridgeServer.close(() => resolveClose()))
  await new Promise(resolveClose => fixture.server.close(() => resolveClose()))
  await rm(temporary, { recursive: true, force: true })
}
