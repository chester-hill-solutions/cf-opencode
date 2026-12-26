import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { qualifyWorkspace } from "./workspace-check.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const CACHED_PACKAGE = "@chester-hill-solutions/stow-s3"
const BINARY_LIMITS = { bytes: 1_000_000, objects: 16 }
const ENGINE_FILES = ["workspace.mjs", "workspace-core.mjs", "workspace-format.mjs", "workspace-writers.mjs"]
const STAGED_FILES = ["worker.js", "contract.mjs", "backup.mjs", "workspace-api.mjs", ...ENGINE_FILES, "workspace-check.mjs", "content-adapter.ts", "wrangler.json", "package.json", "bun.lock"]

function packageRoot(cacheRoot) {
  return join(resolve(cacheRoot), "node_modules", ...CACHED_PACKAGE.split("/"))
}

async function stageEmbeddedWorker(staging, stowRoot, cacheRoot, sourceRoot) {
  for (const file of STAGED_FILES) {
    if (ENGINE_FILES.includes(file)) {
      await cp(join(REPO_ROOT, "runtime/stow", file), join(staging, file))
      continue
    }
    try { await cp(join(sourceRoot, file), join(staging, file)) }
    catch (error) {
      if (error?.code !== "ENOENT") throw error
      await cp(join(REPO_ROOT, "bench/hybrid/storage", file), join(staging, file))
    }
  }
  const assets = join(staging, "assets")
  await mkdir(assets)
  await cp(join(stowRoot, "dist/wasm_exec.js"), join(assets, "wasm_exec.js"))
  await cp(join(stowRoot, "dist/stow-runtime.wasm"), join(assets, "stow-runtime.wasm"))
  await symlink(join(cacheRoot, "node_modules"), join(staging, "node_modules"), "dir")
}

export function makeNativeAPI(client, commands, writeCounter) {
  const { CreateBucketCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } = commands
  return {
    create: () => client.send(new CreateBucketCommand({ Bucket: "repo" })),
    put(key, data, options = {}) {
      writeCounter.count++
      return client.send(new PutObjectCommand({ Bucket: "repo", Key: key, Body: data,
        ContentType: options.contentType ?? "application/octet-stream", Metadata: options.metadata,
        IfMatch: options.ifMatch, IfNoneMatch: options.ifNoneMatch }))
    },
    async get(key) {
      const response = await client.send(new GetObjectCommand({ Bucket: "repo", Key: key }))
      return { data: await response.Body.transformToByteArray(), etag: response.ETag,
        contentType: response.ContentType, metadata: response.Metadata }
    },
    async list(cursor) {
      const page = await client.send(new ListObjectsV2Command({ Bucket: "repo", MaxKeys: 3, ContinuationToken: cursor }))
      if (page.IsTruncated && !page.NextContinuationToken) throw new Error("native service returned a truncated page without a cursor")
      return { keys: (page.Contents ?? []).map(item => item.Key), next: page.NextContinuationToken }
    },
    async inventory() {
      const keys = []
      let cursor
      do {
        const page = await this.list(cursor)
        keys.push(...page.keys)
        cursor = page.next
      } while (cursor)
      let payloadBytes = 0
      for (const key of keys) payloadBytes += (await this.get(key)).data.byteLength
      return { objects: keys.length, payloadBytes }
    },
    writeCount: () => writeCounter.count,
    precondition: error => error?.$metadata?.httpStatusCode === 412,
  }
}

async function startNative({ stowRoot, binaryPath, dataDir, cacheDir, generation }) {
  const { waitForReady } = await import(join(stowRoot, "dist/ready-reader.js"))
  const child = spawn(binaryPath, ["serve", "--mode", "local", "--host", "127.0.0.1", "--port", "0",
    "--data-dir", dataDir, "--cache-dir", cacheDir, "--backend", "filesystem", "--ready-fd", "3",
    "--parent-pid", String(process.pid), "--max-bytes", String(BINARY_LIMITS.bytes), "--max-objects", String(BINARY_LIMITS.objects)], {
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmpdir(), LANG: "C",
      STOW_LOCAL_ACCESS_KEY_ID: "native-service-fixture", STOW_LOCAL_SECRET_ACCESS_KEY: "native-service-fixture-secret" },
  })
  const exited = once(child, "exit")
  try {
    const { message } = await waitForReady(child, 10_000)
    assert.equal(message.protocolVersion, 1)
    assert.equal(message.mode, "local")
    assert.equal(message.backend, "filesystem")
    assert.equal(message.capabilities.persistent, true)
    assert.equal(message.capabilities.conditionalWrites, true)
    assert.equal(message.capabilities.maxBytes, BINARY_LIMITS.bytes)
    assert.equal(message.capabilities.maxObjects, BINARY_LIMITS.objects)
    assert.equal(new URL(message.endpoint).hostname, "127.0.0.1")
    const { Stow } = await import(join(stowRoot, "dist/index.js"))
    const connection = Stow.connect({ endpoint: message.endpoint, accessKeyId: message.accessKeyId,
      secretAccessKey: message.secretAccessKey, region: message.region })
    return { child, exited, connection,
      message, generation }
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
    throw error
  }
}

async function killAbruptly(service, reason) {
  service.connection.disconnect()
  assert.equal(service.child.kill("SIGKILL"), true, `${reason}: could not send SIGKILL`)
  const [, signal] = await service.exited
  assert.equal(signal, "SIGKILL", `${reason}: service did not stop abruptly`)
  return { generation: service.generation, signal, reason }
}

/** Start one local 0.4.4 service for another trusted fixture to use through the workspace API. */
export async function startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir, generation = 1 }) {
  assert.ok(typeof cacheRoot === "string" && resolve(cacheRoot), "cacheRoot is required")
  assert.ok(typeof dataDir === "string" && dataDir.startsWith("/"), "dataDir must be an absolute fixture path")
  assert.ok(typeof cacheDir === "string" && cacheDir.startsWith("/"), "cacheDir must be an absolute fixture path")
  const root = resolve(cacheRoot), stowRoot = packageRoot(root)
  const packageJSON = JSON.parse(await readFile(join(stowRoot, "package.json"), "utf8"))
  assert.equal(packageJSON.version, "0.4.4", "fixture must use pinned Stow 0.4.4")
  const { resolveStowBinary } = await import(join(stowRoot, "dist/index.js"))
  const commandModules = createRequire(join(stowRoot, "package.json"))("@aws-sdk/client-s3")
  const launched = await startNative({ stowRoot, binaryPath: resolveStowBinary(), dataDir, cacheDir, generation })
  const writes = { count: 0 }
  const storageAPI = makeNativeAPI(launched.connection.client, commandModules, writes)
  const { workspacePhase } = await import("./workspace-api.mjs")
  let stopped = false
  const api = (name, payload = {}) => workspacePhase(storageAPI, name, payload)
  api.s3 = launched.connection.client
  api.writeCount = () => writes.count
  async function stop() {
    if (stopped) return { signal: null, alreadyStopped: true }
    launched.connection.disconnect()
    launched.child.kill("SIGTERM")
    let timer
    const result = await Promise.race([
      launched.exited.then(([code, signal]) => ({ code, signal })),
      new Promise(resolveTimeout => { timer = setTimeout(() => resolveTimeout(null), 5000) }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (result) { stopped = true; return result }
    launched.child.kill("SIGKILL")
    const [code, signal] = await launched.exited
    stopped = true
    return { code, signal, timedOut: true }
  }
  async function crash(reason) {
    const result = await killAbruptly(launched, reason)
    stopped = true
    return result
  }
  return { api, objects: storageAPI, crash, stop, ready: launched.message, dataDir, cacheDir }
}

function compareWorkspaceProof(native, embedded) {
  assert.equal(native.status, "passed")
  assert.equal(embedded.status, "passed")
  assert.equal(native.gitTree, embedded.gitTree, "native S3 tree differs from embedded tree")
  assert.deepEqual(native.files, embedded.files, "native and embedded workspace bytes/modes differ")
  assert.equal(native.conflict.status, embedded.conflict.status)
  assert.equal(native.conflict.candidateRetained, true)
  return { sameGitTree: true, sameFilesAndModes: true, nativeGitTree: native.gitTree, embeddedGitTree: embedded.gitTree }
}

export async function qualifyNativeService(cacheRoot, sourceRoot = join(REPO_ROOT, "bench/hybrid/storage")) {
  const root = resolve(cacheRoot)
  const stowRoot = packageRoot(root)
  const packageJSON = JSON.parse(await readFile(join(stowRoot, "package.json"), "utf8"))
  assert.equal(packageJSON.name, CACHED_PACKAGE)
  assert.equal(packageJSON.version, "0.4.4", "fixture must use pinned Stow 0.4.4")
  const requireStow = createRequire(join(stowRoot, "package.json"))
  const commandModules = requireStow("@aws-sdk/client-s3")
  const { resolveStowBinary } = await import(join(stowRoot, "dist/index.js"))
  const binaryPath = resolveStowBinary()
  const binarySHA256 = createHash("sha256").update(await readFile(binaryPath)).digest("hex")
  const requireRoot = createRequire(join(REPO_ROOT, "package.json"))
  const wranglerEntry = requireRoot.resolve("wrangler")
  const wranglerPackage = JSON.parse(await readFile(join(dirname(dirname(wranglerEntry)), "package.json"), "utf8"))
  const staging = await mkdtemp(join(tmpdir(), "aboiteau-standalone-stow-worker-"))
  const persistent = await mkdtemp(join(tmpdir(), "aboiteau-standalone-stow-data-"))
  const dataDir = join(persistent, "repository")
  const cacheDir = join(persistent, "cache")
  const priorMetrics = process.env.WRANGLER_SEND_METRICS
  const priorLogPath = process.env.WRANGLER_LOG_PATH
  process.env.WRANGLER_SEND_METRICS = "false"
  process.env.WRANGLER_LOG_PATH = join(staging, "wrangler-logs")
  let service, worker
  const generations = [], abruptStops = [], writeCounters = []
  let embeddedUsage
  let committedEditRestarts = 0, losingCandidateRestarts = 0, editIntentRestarts = 0
  try {
    await mkdir(cacheDir)
    await stageEmbeddedWorker(staging, stowRoot, root, resolve(sourceRoot))
    const { workspacePhase } = await import(pathToFileURL(join(staging, "workspace-api.mjs")).href)
    const sourceFiles = []
    for (const file of STAGED_FILES) sourceFiles.push({ path: ENGINE_FILES.includes(file) ? `runtime/stow/${file}` : `storage/${file}`, sha256: createHash("sha256").update(await readFile(join(staging, file))).digest("hex") })
    for (const file of ["bench/hybrid/storage/native-service.mjs", "bench/hybrid/storage/native-service.test.mjs", "bench/hybrid/storage/workspace-check.mjs"]) {
      sourceFiles.push({ path: file, sha256: createHash("sha256").update(await readFile(join(REPO_ROOT, file))).digest("hex") })
    }
    sourceFiles.sort((left, right) => left.path.localeCompare(right.path))
    const sourceSHA256 = createHash("sha256").update(sourceFiles.map(file => `${file.path}\0${file.sha256}\n`).join("")).digest("hex")
    const { createTestHarness } = await import("wrangler")
    worker = createTestHarness({ root: staging, workers: [{ configPath: join(staging, "wrangler.json") }] })
    await worker.listen()

    async function ensureNative() {
      if (service) return
      const launched = await startNative({ stowRoot, binaryPath, dataDir, cacheDir, generation: generations.length + 1 })
      const writes = { count: 0 }
      writeCounters.push(writes)
      service = { ...launched, api: makeNativeAPI(launched.connection.client, commandModules, writes) }
      generations.push({ generation: launched.generation, endpointHost: new URL(launched.message.endpoint).hostname,
        binaryVersion: launched.message.binaryVersion, dataDir: "persistent private fixture directory",
        cacheDir: "persistent private fixture directory", capabilities: launched.message.capabilities,
        binarySHA256 })
    }

    async function nativeCall(name, payload = {}) {
      await ensureNative()
      const result = await workspacePhase(service.api, name, payload)
      if (name === "workspace-edit" && result.status === "committed" && committedEditRestarts === 0) {
        committedEditRestarts++
        abruptStops.push(await killAbruptly(service, "after committed edit"))
        service = undefined
      } else if (name === "workspace-edit" && result.status === "conflict" && losingCandidateRestarts++ === 0) {
        abruptStops.push(await killAbruptly(service, "after staged losing candidate"))
        service = undefined
      } else if (name === "workspace-edit" && ["first edit\n", "later edit\n"].includes(payload.edits?.[0]?.data)) {
        editIntentRestarts++
        abruptStops.push(await killAbruptly(service, `after ${payload.edits[0].data.trim()} recovery write`))
        service = undefined
      }
      return result
    }

    const nativeProof = await qualifyWorkspace(nativeCall)
    assert.equal(committedEditRestarts, 1, "expected restart after committed edit")
    assert.equal(losingCandidateRestarts, 1, "expected restart after losing candidate staging")
    assert.equal(editIntentRestarts, 2, "expected restarts around edit recovery reconciliation")
    assert.equal(generations.length, 5, "expected initial service plus four restarts")
    assert.equal(abruptStops.length, 4)
    assert.equal(new Set(generations.map(item => item.binaryVersion)).size, 1, "service binary version changed across restart")
    assert.ok(service, "native service should be running after final reconciliation")
    const nativeInventory = await service.api.inventory()
    assert.ok(nativeInventory.objects <= BINARY_LIMITS.objects, "native service exceeded the object limit")
    if (service) {
      abruptStops.push(await killAbruptly(service, "final fixture cleanup"))
      service = undefined
    }

    const embeddedCalls = []
    const doName = `native-service-${crypto.randomUUID()}`
    const doWorker = worker.getWorker()
    const env = await doWorker.getEnv()
    const stub = env.WORKSPACE.getByName(doName)
    async function embeddedCall(name, payload = {}) {
      let observation
      try {
        const response = await stub.fetch(new Request(`http://workspace.local/${name}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        }))
        assert.equal(response.status, 200, (await response.clone().text()).slice(0, 1200))
        observation = await response.json()
        embeddedUsage = observation.usage
        if (observation.capabilities) assert.equal(observation.capabilities.maxObjects, BINARY_LIMITS.objects)
      } finally {
        await doWorker.evictDurableObject("Workspace", { name: doName })
      }
      embeddedCalls.push(name)
      return observation.observed
    }
    const embeddedProof = await qualifyWorkspace(embeddedCall)
    const compared = compareWorkspaceProof(nativeProof, embeddedProof)
    return {
      schemaVersion: 1,
      stow: packageJSON.version,
      runtime: { node: process.version, platform: process.platform, architecture: process.arch, wrangler: wranglerPackage.version },
      source: { sha256: sourceSHA256, files: sourceFiles },
      nativeBinary: { sha256: binarySHA256, resolvedName: "pinned platform package stow-s3" },
      service: "standalone native Stow binary over authenticated S3-compatible HTTP",
      mode: "local",
      backend: "filesystem",
      limits: BINARY_LIMITS,
      native: { ...nativeProof, generations, abruptStops, inventory: nativeInventory,
        objectWrites: writeCounters.reduce((sum, item) => sum + item.count, 0),
        persistenceDirectory: "temporary isolated directory; same repository path reused across all 5 service generations" },
      embedded: embeddedProof,
      embeddedUsage,
      embeddedCalls: embeddedCalls.length,
      comparison: compared,
      safety: { localOnly: true, taskVM: false, deployment: false, externalNetwork: false,
        commands: ["stow serve", "S3 protocol calls", "local Git tree verification"] },
    }
  } finally {
    if (service) await killAbruptly(service, "cleanup")
    if (worker) await worker.close()
    try {
      await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      await rm(persistent, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } finally {
      if (priorMetrics === undefined) delete process.env.WRANGLER_SEND_METRICS
      else process.env.WRANGLER_SEND_METRICS = priorMetrics
      if (priorLogPath === undefined) delete process.env.WRANGLER_LOG_PATH
      else process.env.WRANGLER_LOG_PATH = priorLogPath
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cacheRoot = process.argv[2] ?? process.env.STOW_FIXTURE_CACHE
  if (!cacheRoot) throw new Error("Provide the parent directory containing node_modules via argv[2] or STOW_FIXTURE_CACHE")
  process.stdout.write(`${JSON.stringify(await qualifyNativeService(cacheRoot, process.argv[3] ?? join(REPO_ROOT, "bench/hybrid/storage")), null, 2)}\n`)
}
