// Synthetic owner and independent Stow process only. Private local fixture data.
import { Database } from "bun:sqlite"
import { acquire, bind, ownerKey } from "./workspace-lifetime.ts"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { writeSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as commands from "@aws-sdk/client-s3"
import { resolveStowBinary, Stow } from "@chester-hill-solutions/stow-s3"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { stowWorkspaceObjectAPI } from "../../../workspace-repository-import-stow.ts"
import { verifyManagedStowAuthority } from "../../../scripts/managed-stow-authority.ts"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../../../src/conversation/workspace-file-tools.ts"
import { registeredTools } from "../harness/scoped-tool-fixture.ts"
import { phase } from "./contract.mjs"
import { makeNativeAPI, startNativeWorkspaceStore } from "./native-service.mjs"
import { workspacePhase } from "./workspace-api.mjs"
import { HEAD_KEY, REVISION_PREFIX, readWorkspaceWriters } from "./workspace.mjs"

const operationID = "owner-recovery-464"
const context = { sessionID: "fixture", messageID: "edit", id: "call" }
const path = "notes/count.txt"
const binary = [0, 255, 128, 17]
const content = "edited 🛶\r\n"
const cuts = ["stage", "publish", "lost-reply", "handoff"]

// No finally blocks or ledger close on the owner crash path. Parent requires
// both the marker and actual signal; a timeout cannot count as an injection.
function crash(point, candidate, writes) {
  writeSync(1, JSON.stringify({ point, candidate, writes }))
  process.kill(process.pid, "SIGKILL")
}

function managed({ endpoint, region, accessKeyId, secretAccessKey }) {
  return stowWorkspaceObjectAPI({ endpoint, region, bucket: "repo", access_key_id: accessKeyId, secret_access_key: secretAccessKey })
}

// As in #457, let the transaction callback finish normally. A shared
// DELETE-journal reader or deferred foreign key fails the actual COMMIT.
async function rejectTerminalCommit(root, store, generation, pending, lookup, checkConnected) {
  let reader, staged
  const fault = {
    transaction(run) {
      return store.transaction(async (tx, rejectCommit) => {
        const result = await run(tx)
        const owner = await tx.get(ownerKey)
        if (owner.state !== "released") return result
        assert.deepEqual(owner, { generation, state: "released" })
        const rows = await tx.list({ prefix: "workspace-tool:v1:" })
        assert.equal(rows.size, 1)
        const receipt = { status: "committed", revisionID: pending.candidateID, parentRevision: pending.expectedRevision }
        assert.deepEqual([...rows.values()][0], { ...pending, result: receipt })
        if (pglite) await rejectCommit()
        else {
          reader = new Database(join(root, "workspace-tools.sqlite"), { readonly: true })
          reader.exec("BEGIN; SELECT * FROM kv")
        }
        checkConnected()
        staged = receipt
        return result
      })
    },
  }
  const code = pglite ? "23503" : "SQLITE_BUSY"
  try {
    await assert.rejects(lookup(fault), { code })
    assert.ok(staged)
    checkConnected()
  } finally {
    reader?.close()
  }
  return { code, staged, disconnectsBeforeRetry: 0 }
}

async function runOwner({ root, ready, point, expectedRevision, previous }, reopen) {
  let store = await openStore(root)
  const { generation, state } = await acquire(store, previous)
  let connection
  function disconnect() {
    connection?.disconnect()
    connection = undefined
  }
  let disconnects = 0
  function release() {
    disconnects++
    disconnect()
  }
  // Keep the same plugin through Stow restart and COMMIT rejection.
  // Route its old token to the reopened store to exercise the fence.
  let target = store
  const controller = { transaction: run => target.transaction(run) }
  let handle = bind(controller, generation, release)
  assert.equal(state, point === "repeat" ? "released" : point === "unknown-lost" ? "draining" : "active")
  function connect({ endpoint, accessKeyId, secretAccessKey, region }) {
    assert.equal(new URL(endpoint).hostname, "127.0.0.1")
    connection?.disconnect()
    connection = Stow.connect({ endpoint, accessKeyId, secretAccessKey, region })
    return makeNativeAPI(connection.client, commands, { count: 0 })
  }
  let api = state === "released" ? undefined : connect(ready)
  const calls = []
  let withheld
  const workspace = {
    async fetch(request) {
      if (!connection) throw new Error("workspace released")
      const name = new URL(request.url).pathname.slice(1)
      const payload = await request.json()
      calls.push(name)
      const observed = await workspacePhase({
        ...api,
        async put(key, bytes, options) {
          const dispatch = () => handle.effect(() => api.put(key, bytes, options))
          if (point === "handoff" && key === HEAD_KEY) {
            // Real intent validated, bytes staged, current ETag still good.
            await acquire(store, generation)
            await assert.rejects(dispatch(), /stale generation/)
            await assert.rejects(handle.dispose(), /stale generation/)
            crash(point, payload.candidate, api.writeCount())
          }
          const result = await dispatch()
          if (point === "stage" && key === REVISION_PREFIX + payload.candidate) crash(point, payload.candidate, api.writeCount())
          if (point === "publish" && key === HEAD_KEY) crash(point, payload.candidate, api.writeCount())
          return result
        },
      }, name, payload)
      if (point === "lost-reply" && name === "workspace-edit" && observed.status === "committed") {
        assert.equal(await handle.dispose(), "draining")
        crash(point, observed.revisionID, api.writeCount())
      }
      if (point.startsWith("unknown") && calls.length === 1) {
        withheld = observed
        throw new Error("Fixture withheld inspection response")
      }
      return Response.json(observed)
    },
  }
  try {
    const toolsFor = binding => registeredTools(createWorkspaceToolsPlugin({
      workspace, ledger: binding.ledger, operationID: async () => operationID, readPaths: [path], writePaths: [path],
    }))
    let tools = await toolsFor(handle)
    const edit = tools.get(workspaceToolNames.edit)
    const input = { expectedRevision, edits: [{ path, text: content }] }
    const result = JSON.parse((await edit.execute(input, context)).content)
    await assert.rejects(edit.execute({ ...input, edits: [{ path, text: "changed" }] }, context), /different input/)
    await assert.rejects(edit.execute({ ...input, edits: [{ path: "other", text: content }] }, context), /outside the workspace grant/)
    if (!reopen) {
      assert.equal(connection, undefined)
      assert.equal(disconnects, 0)
      return { result, calls, writes: api?.writeCount() ?? 0 }
    }
    assert.equal(result.status, "unknown")
    if (point.startsWith("unknown")) {
      assert.equal(withheld.status, "committed")
      assert.equal(withheld.revisionID, result.candidateRevision)
    } else assert.equal(result.headRevision, expectedRevision)
    assert.deepEqual(calls, ["workspace-inspect"])
    assert.equal(api.writeCount(), 0)
    // Keep this owner, plugin and controller handle alive across service death.
    // workspace-inspect counts cumulative writes on this client. The
    // later-head writer has a separate connection and counter.
    assert.equal(await handle.dispose(), "draining")
    await assert.rejects(edit.execute(input, { ...context, id: "new" }), /workspace closing/)
    await assert.rejects(handle.effect(async () => assert.fail("late write")), /workspace closing/)
    api = connect(await reopen(result, store))
    assert.equal(await handle.status(), "draining")
    const inspect = () => {
      const lookup = tools.get(workspaceToolNames.editResult)
      return lookup.execute({ candidateRevision: result.candidateRevision }, { ...context, id: "inspect" })
    }
    let rollback
    if (point === "unknown-lost") {
      const pending = await intent(store)
      assert.equal(pending.result, undefined)
      const connected = connection
      rollback = await rejectTerminalCommit(root, store, generation, pending,
        fault => {
          target = fault
          return inspect()
        }, () => {
          assert.equal(disconnects, 0)
          assert.equal(connection, connected)
          assert.equal(api.writeCount(), 0)
        })
      target = store
      assert.equal(await handle.status(), "draining")
      assert.deepEqual(await intent(store), pending)
      await store.close()
      store = await openStore(root)
      target = store
      assert.equal(await handle.status(), "draining")
      assert.deepEqual(await intent(store), pending)
      const next = await acquire(store, generation)
      assert.equal(next.state, "draining")
      await assert.rejects(handle.dispose(), /stale generation/)
      await assert.rejects(handle.effect(async () => assert.fail("stale PUT")), /stale generation/)
      await assert.rejects(inspect(), /stale generation/)
      handle = bind(controller, next.generation, release)
      tools = await toolsFor(handle)
      rollback.reopenedState = next.state
      rollback.staleLookupRejected = true
      assert.equal(disconnects, 0)
    }
    const receipt = await inspect()
    assert.deepEqual(calls, Array(rollback ? 3 : 2).fill("workspace-inspect"))
    assert.equal(api.writeCount(), 0)
    assert.equal(await handle.status(), "released")
    assert.equal(connection, undefined)
    assert.equal(disconnects, 1)
    assert.equal(await handle.dispose(), "released")
    assert.equal(disconnects, 1)
    await assert.rejects(handle.effect(async () => assert.fail("released write")), /workspace closing/)
    const outcome = JSON.parse(receipt.content)
    if (rollback) assert.deepEqual(outcome, rollback.staged)
    return { outcome, rollback, disconnects }
  } finally {
    await store.close()
    disconnect()
  }
}

function owner(root, ready, expectedRevision, point, previous = 0) {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", import.meta.path, "--owner", ...(pglite ? ["--pglite"] : [])], {
    env: { HOME: root }, stdin: Buffer.from(JSON.stringify({ root, ready, expectedRevision, point, previous })),
    timeout: 20000, killSignal: "SIGKILL",
  })
  if (cuts.includes(point)) {
    assert.equal(child.signalCode, "SIGKILL", `missed ${point} owner crash`)
    const marker = JSON.parse(child.stdout.toString())
    assert.equal(marker.point, point)
    assert.equal(marker.writes, ["stage", "handoff"].includes(point) ? 2 : 3)
    return marker
  }
  assert.equal(child.exitCode, 0, `owner ${point} failed`)
  const row = JSON.parse(child.stdout.toString())
  assert.equal(row.writes, 0)
  assert.deepEqual(row.calls, [])
  return row.result
}

const pglite = process.argv.includes("--pglite")
async function openStore(root, initialize = false) {
  if (pglite) {
    const { openFixtureLedger } = await import("../standalone/pglite/postgres-kv.ts")
    return openFixtureLedger(join(root, "controller"), initialize)
  }
  if (initialize) await provisionStandaloneWorkspaceLedger(root)
  return openStandaloneWorkspaceLedger(root)
}

async function intent(store) {
  const rows = await store.transaction(tx => tx.list({ prefix: "workspace-tool:v1:" }))
  assert.equal(rows.size, 1)
  return [...rows.values()][0]
}

async function withStore(callback) {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-owner-"))
  const options = { cacheRoot: import.meta.dir, dataDir: join(root, "data"), cacheDir: join(root, "cache") }
  const stops = []
  let service
  async function restart(reason) {
    if (service) stops.push(await service.crash(reason))
    service = await startNativeWorkspaceStore({ ...options, generation: stops.length + 1 })
    return service
  }
  try {
    const result = await callback(root, await restart(), restart)
    stops.push(await service.crash("complete"))
    return { result, stops }
  } finally {
    await service?.stop()
    await rm(root, { recursive: true, force: true })
  }
}

async function checkBytes(api, revisionID, text, parent) {
  const { files, parentRevision } = await api("workspace-read", { revisionID })
  assert.equal(parentRevision, parent)
  assert.equal(files.length, 2)
  const edited = files.find(file => file.path === path)
  assert.equal(edited.executable, false)
  assert.deepEqual(edited.data, Array.from(new TextEncoder().encode(text)))
  const exe = files.find(file => file.path === "bin/tool")
  assert.equal(exe.executable, true)
  assert.deepEqual(exe.data, binary)
}

async function editCase(point) {
  return withStore(async (root, initial, restart) => {
    const peer = randomBytes(32).toString("base64url")
    await (await openStore(root, true)).close()
    await initial.objects.create()
    await verifyManagedStowAuthority(root, peer, managed(initial.ready))
    const base = await initial.api("workspace-create", { files: [
      { path, data: "base\n" }, { path: "bin/tool", data: binary, executable: true },
    ] })
    assert.equal(base.status, "committed")
    const expected = base.revisionID
    const { candidate } = owner(root, initial.ready, expected, point)
    const previous = point === "handoff" ? 2 : 1
    const staged = point === "stage" || point === "handoff"
    const reopened = await openStore(root)
    const pending = await intent(reopened)
    await reopened.close()
    assert.equal(pending.operationID, operationID)
    assert.equal(pending.candidateID, candidate)
    assert.equal(pending.expectedRevision, expected)
    assert.equal(pending.result, undefined)
    const priorHead = staged ? expected : candidate
    assert.equal((await initial.api("workspace-head")).revisionID, priorHead)
    await checkBytes(initial.api, candidate, content, expected)
    // New owner, same live service. A staged candidate has no terminal status.
    let service, later
    const { outcome: recovered, rollback, disconnects } = await runOwner({
      root, ready: initial.ready, expectedRevision: expected, previous, point: staged ? "inspect" : point === "lost-reply" ? "unknown-lost" : "unknown",
    }, async (unknown, store) => {
      assert.equal(unknown.candidateRevision, candidate)
      assert.deepEqual(await intent(store), pending)
      service = await restart("pending intent")
      await verifyManagedStowAuthority(root, peer, managed(service.ready))
      assert.equal((await service.api("workspace-head")).revisionID, priorHead)
      later = await service.api("workspace-edit", { expected: priorHead, edits: [{ path, data: "later\n" }] })
      assert.equal(later.status, "committed")
      return service.ready
    })
    const { api } = service
    const result = staged
      ? { status: "conflict", parentRevision: expected, candidateRevision: candidate, headRevision: later.revisionID }
      : { status: "committed", parentRevision: expected, revisionID: candidate }
    assert.deepEqual(recovered, result)
    const saved = await openStore(root)
    assert.deepEqual((await intent(saved)).result, result)
    await saved.close()
    const recoveredGeneration = previous + (rollback ? 2 : 1)
    assert.deepEqual(owner(root, service.ready, expected, "repeat", recoveredGeneration), result)
    await checkBytes(api, expected, "base\n", null)
    await checkBytes(api, candidate, content, expected)
    await checkBytes(api, later.revisionID, "later\n", priorHead)
    assert.equal((await api("workspace-head")).revisionID, later.revisionID)
    return { point, operationID, expected, candidate, later: later.revisionID, outcome: recovered,
      generationAtCrash: previous, recoveredGeneration, rollback, disconnects, disposal: "draining → released",
      ownerSignal: "SIGKILL", pendingRetained: true, bytesModesAndParentsVerified: true,
      lookupAfterServiceRestart: true, recoveryWrites: 0, replayStorageCalls: 0 }
  })
}

async function fenceCase() {
  return withStore(async (_, initial, restart) => {
    const { revisionID } = await initial.api("workspace-create", { files: [{ path, data: "base" }] })
    const request = () => ({
      expectedRevision: revisionID, jobID: crypto.randomUUID(), candidateRevisionID: crypto.randomUUID(),
      intentSHA256: "1".repeat(64),
    })
    const first = request(), second = request()
    const old = await initial.api("workspace-reserve-native-writer", first)
    assert.equal(old.status, "owner")
    const prior = await initial.objects.get(HEAD_KEY)
    assert.deepEqual(await initial.api("workspace-cancel-unissued-native-writer", first), { status: "cancelled" })
    const current = await initial.api("workspace-reserve-native-writer", second)
    assert.equal(current.status, "owner")
    assert.ok(current.owner.fence > old.owner.fence)
    const { api, objects } = await restart("new writer")
    const head = await objects.get(HEAD_KEY)
    await assert.rejects(objects.put(HEAD_KEY, prior.data, { ifMatch: prior.etag }), objects.precondition)
    const writes = objects.writeCount()
    for (const handle of [first, second]) {
      await assert.rejects(api("workspace-publish-native-edits", {
        ...handle, fence: old.owner.fence, edits: [{ path, data: "stale" }],
      }), /writer ownership is stale/)
    }
    assert.deepEqual(await objects.get(HEAD_KEY), head)
    assert.deepEqual((await readWorkspaceWriters(objects)).owner, current.owner)
    assert.equal(objects.writeCount(), writes)
    assert.deepEqual(await api("workspace-cancel-unissued-native-writer", second), { status: "cancelled" })
    return { staleFence: old.owner.fence, activeFence: current.owner.fence, staleETagRejected: true,
      staleWriterRejected: true, currentIdentityOldFenceRejected: true }
  })
}

async function contractCase() {
  return withStore(async (_, initial, restart) => {
    const staged = await phase(initial.objects, "stage")
    const published = await phase((await restart("stage")).objects, "publish")
    const later = await phase((await restart("publish")).objects, "later")
    const { objects, api } = await restart("later")
    const page = await objects.list()
    assert.equal(page.keys.length, 3)
    assert.ok(page.next)
    assert.equal((await objects.inventory()).objects, 9)
    // Drop only the cursor from a real truncated response.
    const incomplete = makeNativeAPI({
      async send(command) {
        const response = await api.s3.send(command)
        return { ...response, NextContinuationToken: undefined }
      },
    }, commands, { count: 0 })
    await assert.rejects(incomplete.inventory(), /truncated page without a cursor/)
    const missing = await phase(objects, "reconcile-missing")
    const truncated = await phase(objects, "reconcile-truncated")
    for (const row of [missing, truncated]) {
      assert.equal(row.status, "unknown")
      assert.equal(row.winner, "unknown")
    }
    const recovered = await phase(objects, "reconcile")
    assert.equal(recovered.status, "resolved")
    assert.equal(recovered.winner, later.parent)
    assert.equal(recovered.losingCandidate, "not-in-committed-ancestry")
    assert.equal(objects.writeCount(), 0)
    return { staged, published, later, missing, truncated, recovered, missingCursorRejected: true }
  })
}

async function run() {
  const platform = `${process.platform}-${process.arch}`
  const pkg = join(import.meta.dir, "node_modules/@chester-hill-solutions/stow-s3-" + platform)
  const binaryPath = resolveStowBinary()
  assert.equal(binaryPath, join(pkg, "bin/stow-s3"))
  const version = (await Bun.file(join(pkg, "package.json")).json()).version
  assert.equal(version, "0.4.4")
  const sha256 = async file => new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex")
  const edits = []
  for (const point of cuts) edits.push(await editCase(point))
  return {
    controllerSHA256: await sha256(join(import.meta.dir, "workspace-lifetime.ts")),
    scope: `synthetic ${pglite ? "PGlite" : "SQLite"} tool owner and loopback filesystem Stow only`,
    platform, bun: Bun.version, version, binarySHA256: await sha256(binaryPath),
    lockSHA256: await sha256(join(import.meta.dir, "bun.lock")), fixtureSHA256: await sha256(import.meta.path),
    ...(pglite && { controllerLockSHA256: await sha256(join(import.meta.dir, "../standalone/pglite/bun.lock")) }),
    edits, writers: await fenceCase(), contract: await contractCase(),
    staleHeadDispatchRejected: true, disposalBeforeLostReply: true,
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--owner") console.log(JSON.stringify(await runOwner(await Bun.stdin.json())))
  else console.log(JSON.stringify(await run(), null, 2))
}
