import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { createTestHarness } from "wrangler"
import { phase } from "./contract.mjs"
import { exportObjects, restoreObjects } from "./backup.mjs"
import { coldRestore, coldRestoreWorkspace } from "./cold-restore.mjs"
import { workspacePhase } from "./workspace-api.mjs"
import { qualifyWorkspace, qualifyWorkspaceCheck } from "./workspace-check.mjs"

const root = resolve(process.argv[2] ?? import.meta.dirname)
const require = createRequire(join(root, "package.json"))
const dist = join(root, "node_modules/@chester-hill-solutions/stow-s3/dist")
const { resolveStowBinary } = await import(join(dist, "index.js"))
const { waitForReady } = await import(join(dist, "ready-reader.js"))
const { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand, ListObjectsV2Command } = require("@aws-sdk/client-s3")
const dataDir = await mkdtemp(join(tmpdir(), "aboiteau-stow-native-data-"))
const cases = ["stage", "publish", "later", "reconcile", "reconcile-missing", "reconcile-truncated"]

async function nativePhase(name, { directory = dataDir, snapshot } = {}) {
  const child = spawn(resolveStowBinary(), ["serve", "--mode", "local", "--host", "127.0.0.1", "--port", "0", "--data-dir", directory,
    "--backend", "filesystem", "--ready-fd", "3", "--parent-pid", String(process.pid), "--max-bytes", "1000000", "--max-objects", "16"],
    { stdio: ["ignore", "pipe", "pipe", "pipe"], env: { STOW_LOCAL_ACCESS_KEY_ID: "fixture", STOW_LOCAL_SECRET_ACCESS_KEY: "local-fixture-secret" } })
  const exit = once(child, "exit")
  let client, observed, writes = 0
  try {
    const { message } = await waitForReady(child, 10000)
    assert.equal(message.mode, "local")
    assert.equal(message.backend, "filesystem")
    assert.equal(new URL(message.endpoint).hostname, "127.0.0.1")
    client = new S3Client({ endpoint: message.endpoint, region: message.region, forcePathStyle: true, maxAttempts: 1,
      credentials: { accessKeyId: message.accessKeyId, secretAccessKey: message.secretAccessKey } })
    const api = {
      create: () => client.send(new CreateBucketCommand({ Bucket: "repo" })),
      put: (key, data, options) => { writes++; return client.send(new PutObjectCommand({ Bucket: "repo", Key: key, Body: data, ContentType: options.contentType ?? "application/octet-stream", Metadata: options.metadata, IfMatch: options.ifMatch, IfNoneMatch: options.ifNoneMatch })) },
      get: async key => {
        const r = await client.send(new GetObjectCommand({ Bucket: "repo", Key: key }))
        return { data: await r.Body.transformToByteArray(), etag: r.ETag, metadata: r.Metadata, contentType: r.ContentType }
      },
      list: async cursor => {
        const page = await client.send(new ListObjectsV2Command({ Bucket: "repo", MaxKeys: 3, ContinuationToken: cursor }))
        if (page.IsTruncated && !page.NextContinuationToken) throw new Error("incomplete native listing")
        return { keys: (page.Contents ?? []).map(item => item.Key), next: page.NextContinuationToken }
      },
      writeCount: () => writes,
      precondition: error => error?.$metadata?.httpStatusCode === 412,
    }
    if (name === "export") observed = await exportObjects(api)
    else if (name === "restore") observed = await restoreObjects(api, snapshot)
    else if (name.startsWith("workspace-")) observed = await workspacePhase(api, name, snapshot)
    else observed = await phase(api, name)
  } catch (error) {
    error.storageWrites = writes
    error.storagePhase = name
    throw error
  } finally {
    client?.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    const [, signal] = await exit
    if (observed) assert.equal(signal, "SIGKILL")
  }
  return { name, observed, writes, termination: "SIGKILL" }
}

const native = []
for (const name of cases) native.push(await nativePhase(name))
const embedded = []
const server = createTestHarness({ root, workers: [{configPath: join(root, "wrangler.json")}] })
try {
  await server.listen()
  async function embeddedPhase(name, target = "repo", snapshot) {
    const prefix = {
      repo: "/", restored: "/cold/", files: "/files/",
      "backup-native-source": "/backup-native-source/",
      "backup-native-dest": "/backup-native-dest/",
      "backup-native-interrupt": "/backup-native-interrupt/",
      "backup-embedded-source": "/backup-embedded-source/",
      "backup-embedded-dest": "/backup-embedded-dest/",
      "backup-embedded-interrupt": "/backup-embedded-interrupt/",
    }[target]
    const path = prefix + name
    try {
      const response = await server.fetch(path, { method: "POST", body: JSON.stringify(snapshot ?? {}), signal: AbortSignal.timeout(15000) })
      assert.equal(response.status, 200, (await response.clone().text()).slice(0, 1500))
      const row = await response.json()
      await server.getWorker().evictDurableObject("Workspace", { name: target })
      return row
    } catch (error) {
      error.storagePhase = `${target}:${name}`
      throw error
    }
  }
  for (const name of cases) {
    const row = await embeddedPhase(name)
    assert.equal(row.capabilities.backend, "host")
    if (name === "reconcile") {
      const nativePrior = native.find(item => item.name === "later").observed.parent
      const embeddedPrior = embedded.find(item => item.name === "later").observed.parent
      for (const [result, prior] of [[row.observed, embeddedPrior], [native[embedded.length].observed, nativePrior]]) {
        assert.equal(result.status, "resolved")
        assert.ok(["job-alpha", "job-beta"].includes(result.winner))
        assert.equal(result.winner, prior, "reconciliation disagrees with this host's later revision parent")
        assert.equal(result.head, "job-later")
        assert.deepEqual(result.ancestry, ["job-later", prior, "base"])
        assert.equal(result.priorBase, "verified")
        assert.equal(result.losingCandidate, "not-in-committed-ancestry")
        assert.equal(result.reconciliationWrites, 0)
      }
    } else if (name === "reconcile-missing" || name === "reconcile-truncated") {
      for (const result of [row.observed, native[embedded.length].observed]) {
        assert.equal(result.status, "unknown")
        assert.equal(result.winner, "unknown")
        assert.equal(result.priorBase, "unknown")
        assert.equal(result.losingCandidate, "unknown")
        assert.ok(result.unknownReason)
        assert.equal(result.reconciliationWrites, 0)
      }
    } else if (name === "later") {
      assert.equal(row.observed.laterHead, "job-later")
      assert.ok(["job-alpha", "job-beta"].includes(row.observed.parent))
      assert.equal(row.observed.laterHead, native[embedded.length].observed.laterHead)
    } else assert.deepEqual(row.observed, native[embedded.length].observed)
    embedded.push({ name, ...row })
  }
  assert.equal(new Set(embedded.map(row => row.instance)).size, cases.length)
  const freshNative = await mkdtemp(join(tmpdir(), "aboiteau-restored-stow-"))
  const nativeToEmbedded = await coldRestore(
    async name => (await nativePhase(name)).observed,
    async (name, snapshot) => (await embeddedPhase(name, "restored", snapshot)).observed,
  )
  const embeddedToNative = await coldRestore(
    async name => (await embeddedPhase(name)).observed,
    async (name, snapshot) => (await nativePhase(name, { directory: freshNative, snapshot })).observed,
  )
  const workspaceStore = await mkdtemp(join(tmpdir(), "aboiteau-stow-workspace-"))
  const nativeWorkspace = await qualifyWorkspace(async (name, snapshot) =>
    (await nativePhase(name, { directory: workspaceStore, snapshot })).observed)
  const embeddedWorkspace = await qualifyWorkspace(async (name, payload) =>
    (await embeddedPhase(name, "files", payload)).observed)
  assert.equal(nativeWorkspace.gitTree, embeddedWorkspace.gitTree)

  const nativeCheckStore = await mkdtemp(join(tmpdir(), "aboiteau-stow-workspace-check-"))
  const nativeCheckPublication = await qualifyWorkspaceCheck(async (name, snapshot) =>
    nativePhase(name, { directory: nativeCheckStore, snapshot }))
  const checkWorker = server.getWorker()
  const checkEnv = await checkWorker.getEnv()
  const checkName = `workspace-check-${randomUUID()}`
  const checkStub = checkEnv.WORKSPACE.getByName(checkName)
  async function embeddedCheckPhase(name, payload) {
    let row
    try {
      const response = await checkStub.fetch(new Request(`http://workspace.local/${name}`, {
        method: "POST", body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
      }))
      if (!response.ok) row = { status: response.status, rejected: true, error: (await response.text()).slice(0, 1000) }
      else row = await response.json()
    } finally {
      await checkWorker.evictDurableObject("Workspace", { name: checkName })
    }
    if (row.capabilities) assert.equal(row.capabilities.maxObjects, 16)
    return row
  }
  const embeddedCheckPublication = await qualifyWorkspaceCheck(embeddedCheckPhase)
  assert.equal(nativeCheckPublication.status, "passed")
  assert.equal(embeddedCheckPublication.status, "passed")
  const nativeBackupSource = await mkdtemp(join(tmpdir(), "aboiteau-stow-native-backup-source-"))
  const nativeBackupDestination = await mkdtemp(join(tmpdir(), "aboiteau-stow-native-backup-destination-"))
  const nativeBackupInterrupted = await mkdtemp(join(tmpdir(), "aboiteau-stow-native-backup-interrupted-"))
  const nativeToEmbeddedWorkspace = await coldRestoreWorkspace(
    async (name, snapshot) => (await nativePhase(name, { directory: nativeBackupSource, snapshot })).observed,
    async (name, payload) => (await embeddedPhase(name, "backup-native-dest", payload)).observed,
    async (name, payload) => (await embeddedPhase(name, "backup-native-interrupt", payload)).observed,
  )
  const embeddedToNativeWorkspace = await coldRestoreWorkspace(
    async (name, payload) => (await embeddedPhase(name, "backup-embedded-source", payload)).observed,
    async (name, payload) => (await nativePhase(name, { directory: nativeBackupDestination, snapshot: payload })).observed,
    async (name, payload) => (await nativePhase(name, { directory: nativeBackupInterrupted, snapshot: payload })).observed,
  )
  console.log(JSON.stringify({ schemaVersion: 5, stow: "0.4.4", native, embedded, nativeToEmbedded, embeddedToNative, nativeWorkspace, embeddedWorkspace, nativeCheckPublication, embeddedCheckPublication, nativeToEmbeddedWorkspace, embeddedToNativeWorkspace }, null, 2))
} catch (error) {
  console.error(server.getLogs().slice(-8))
  throw error
} finally {
  await server.close()
}
