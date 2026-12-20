// Synthetic owner and independent Stow process only. Private local fixture data.
import { openStandaloneWorkspaceOwnership } from "../../../scripts/standalone-workspace-ownership.ts"
import { Database } from "bun:sqlite"
import { acquireLedgerWorkspace, bindLedgerWorkspace } from "./ledger-workspace-lifetime.ts"
import { acquire, bind, ownerKey } from "./workspace-lifetime.ts"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { writeSync } from "node:fs"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as commands from "@aws-sdk/client-s3"
import { EmbeddedStow, loadNodeWasmHost, resolveStowBinary, Stow } from "@chester-hill-solutions/stow-s3"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { stowWorkspaceObjectAPI } from "../../../workspace-repository-import-stow.ts"
import { verifyManagedStowAuthority } from "../../../scripts/managed-stow-authority.ts"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../../../src/conversation/workspace-file-tools.ts"
import { registeredTools } from "../harness/scoped-tool-fixture.ts"
import { embeddedAPI, phase } from "./contract.mjs"
import { makeNativeAPI, startNativeWorkspaceStore } from "./native-service.mjs"
import { workspacePhase } from "./workspace-api.mjs"
import { acquireWorkspacePublisher, applyWorkspaceEdits, createWorkspace, HEAD_KEY, REVISION_PREFIX, readWorkspaceWriters, reconcileWorkspaceEdit } from "./workspace.mjs"

const operationID = "owner-recovery-464"
const context = { sessionID: "fixture", messageID: "edit", id: "call" }
const path = "notes/count.txt"
const binary = [0, 255, 128, 17]
const content = "edited 🛶\r\n"
const cuts = ["stage", "publish", "lost-reply", "handoff", "takeover"]
const stagedCuts = new Set(["stage", "handoff", "takeover"])

// No finally blocks or ledger close on the owner crash path. Parent requires
// both the marker and actual signal; a timeout cannot count as an injection.
function crash(point, candidate, writes, held) {
  writeSync(1, JSON.stringify({ point, candidate, writes, held }))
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

async function runOwner(input, reopen) {
  if (!input.marker) return exercise(input, reopen, await openStore(input.root))
  return admission.withLockedLedger(input.root, input.marker, store => exercise(input, reopen, store))
}

function toolsFor(binding, workspace) {
  return registeredTools(createWorkspaceToolsPlugin({
    workspace, ledger: binding.ledger, operationID: async () => operationID, readPaths: [path], writePaths: [path],
  }))
}

async function exercise({ root, ready, point, expectedRevision, previous, marker, held, ledgerOwner, transport }, reopen, store) {
  const live = ledgerOwner ? await openStandaloneWorkspaceOwnership(store, { disconnect: release }) : undefined
  const turn = { sessionID: context.sessionID, turnID: "edit-turn", operationID }
  if (live) await live.bindTurn(turn)
  const { generation, state } = live ? await live.readAdmission() : await acquire(store, previous)
  let connection
  function disconnect() {
    connection?.disconnect?.()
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
  let handle = live ?? bind(controller, generation, release)
  assert.equal(state, point === "repeat" ? "released" : point === "unknown-lost" ? "draining" : "active")
  function connect({ endpoint, accessKeyId, secretAccessKey, region }) {
    assert.equal(new URL(endpoint).hostname, "127.0.0.1")
    disconnect()
    if (transport === "managed") {
      // The managed signed-HTTP adapter is stateless; release drops its handle.
      const client = managed({ endpoint, accessKeyId, secretAccessKey, region })
      connection = client
      let writes = 0
      return { ...client, writeCount: () => writes, put(...args) { writes++; return client.put(...args) } }
    }
    assert.equal(transport, "Stow.connect")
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
          const dispatch = () => handle.effect(() => api.put(key, bytes, options), turn)
          if (point === "takeover" && key === HEAD_KEY) {
            const contender = marker ? admission.requireBusy(root, marker) : "not exercised"
            crash(point, payload.candidate, api.writeCount(), {
              generation, contender, pending: await intent(store), bytes: Array.from(bytes), options,
            })
          }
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
        assert.equal(disconnects, 0)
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
    if (held) {
      // Resubmit the paused request through the successor before a competing
      // edit can invalidate its conditional PUT independently.
      assert.equal(generation, held.generation + 1)
      assert.deepEqual(await intent(store), held.pending)
      const head = await api.get(HEAD_KEY)
      assert.ok(head.etag)
      assert.equal(head.etag, held.options.ifMatch)
      assert.equal(JSON.parse(new TextDecoder().decode(head.data)).revisionID, expectedRevision)
      const stale = bind(controller, held.generation, release)
      await assert.rejects(stale.effect(() => api.put(HEAD_KEY, Uint8Array.from(held.bytes), held.options)), /stale generation/)
      await assert.rejects(stale.dispose(), /stale generation/)
      assert.equal(api.writeCount(), 0)
      assert.deepEqual(await api.get(HEAD_KEY), head)
      assert.equal(disconnects, 0)
    }
    let tools = await toolsFor(handle, workspace)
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
    assert.equal(disconnects, 0)
    assert.ok(connection)
    api = connect(await reopen(result, store))
    assert.equal(await handle.status(), "draining")
    const drainingContender = marker ? admission.requireBusy(root, marker) : "not exercised"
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
      tools = await toolsFor(handle, workspace)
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
    return { outcome, rollback, disconnects, drainingContender }
  } finally {
    if (!marker) await store.close()
    disconnect()
  }
}

function owner(root, ready, expectedRevision, point, previous = 0, marker, ledgerOwner = false, transport = "Stow.connect") {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", import.meta.path, "--owner", ...(pglite ? ["--pglite"] : [])], {
    env: { HOME: root }, stdin: Buffer.from(JSON.stringify({ root, ready, expectedRevision, point, previous, marker, ledgerOwner, transport })),
    timeout: 20000, killSignal: "SIGKILL",
  })
  if (cuts.includes(point)) {
    assert.equal(child.signalCode, "SIGKILL", `missed ${point} owner crash`)
    const observed = JSON.parse(child.stdout.toString())
    assert.equal(observed.point, point)
    assert.equal(observed.writes, stagedCuts.has(point) ? 2 : 3)
    if (point === "takeover") {
      assert.equal(observed.held.generation, 1)
      assert.equal(JSON.parse(Buffer.from(observed.held.bytes).toString()).revisionID, observed.candidate)
    }
    return observed
  }
  assert.equal(child.exitCode, 0, `owner ${point} failed`)
  const row = JSON.parse(child.stdout.toString())
  assert.equal(row.writes, 0)
  assert.deepEqual(row.calls, [])
  return row.result
}

const pglite = process.argv.includes("--pglite")
const admission = pglite && process.platform === "linux" ? await import("./locked-owner.mjs") : undefined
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

async function withStore(callback, locked = false) {
  const root = await mkdtemp(locked ? "/tmp/port-journal-" : join(tmpdir(), "aboiteau-owner-"))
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

async function readIntent(root, marker) {
  if (marker) return admission.withLockedLedger(root, marker, intent)
  const store = await openStore(root)
  try { return await intent(store) } finally { await store.close() }
}

async function editCase(point, transport) {
  const marker = admission && point === "takeover" ? crypto.randomUUID() : undefined
  return withStore(async (root, initial, restart) => {
    const peer = randomBytes(32).toString("base64url")
    if (marker) await admission.withLockedLedger(root, marker)
    else await (await openStore(root, true)).close()
    await initial.objects.create()
    await verifyManagedStowAuthority(root, peer, managed(initial.ready))
    const base = await initial.api("workspace-create", { files: [
      { path, data: "base\n" }, { path: "bin/tool", data: binary, executable: true },
    ] })
    assert.equal(base.status, "committed")
    const expected = base.revisionID
    const { candidate, held } = owner(root, initial.ready, expected, point, 0, marker, false, transport)
    const previous = point === "handoff" ? 2 : 1
    const staged = stagedCuts.has(point)
    const pending = held ? held.pending : await readIntent(root, marker)
    assert.equal(pending.operationID, operationID)
    assert.equal(pending.candidateID, candidate)
    assert.equal(pending.expectedRevision, expected)
    assert.equal(pending.result, undefined)
    const priorHead = staged ? expected : candidate
    assert.equal((await initial.api("workspace-head")).revisionID, priorHead)
    await checkBytes(initial.api, candidate, content, expected)
    // New owner, same live service. A staged candidate has no terminal status.
    let service, later
    const { outcome: recovered, rollback, disconnects, drainingContender } = await runOwner({
      root, ready: initial.ready, expectedRevision: expected, previous, marker, held, transport,
      point: staged ? "inspect" : point === "lost-reply" ? "unknown-lost" : "unknown",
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
    assert.deepEqual((await readIntent(root, marker)).result, result)
    const recoveredGeneration = previous + (rollback ? 2 : 1)
    assert.deepEqual(owner(root, service.ready, expected, "repeat", recoveredGeneration, marker, false, transport), result)
    await checkBytes(api, expected, "base\n", null)
    await checkBytes(api, candidate, content, expected)
    await checkBytes(api, later.revisionID, "later\n", priorHead)
    assert.equal((await api("workspace-head")).revisionID, later.revisionID)
    return { point, transport, operationID, expected, candidate, later: later.revisionID, outcome: recovered,
      generationAtCrash: previous, recoveredGeneration, rollback, disconnects, disposal: "draining → released",
      ownerSignal: "SIGKILL", pendingRetained: true, bytesModesAndParentsVerified: true,
      takeover: held ? { contender: held.contender, drainingContender, staleHeadRejectedWithCurrentETag: true } : undefined,
      lookupAfterServiceRestart: true, recoveryWrites: 0, replayStorageCalls: 0 }
  }, Boolean(marker))
}

// Unlike the generation-only controller matrix, use the actual SQLite lifecycle,
// its pending index and its nonce. Restart Stow before opening a replacement.
async function ledgerEditCase(point) {
  return withStore(async (root, initial, restart) => {
    await (await openStore(root, true)).close()
    const base = await initial.api("workspace-create", { files: [
      { path, data: "base\n" }, { path: "bin/tool", data: binary, executable: true },
    ] })
    const expected = base.revisionID
    const { candidate } = owner(root, initial.ready, expected, point, 0, undefined, true)
    const service = await restart("before controller recovery")
    const staged = point === "stage"
    const prior = staged ? expected : candidate
    assert.equal((await service.api("workspace-head")).revisionID, prior)
    await checkBytes(service.api, candidate, content, expected)

    let disconnects = 0
    const calls = []
    let withheld
    async function recover(store, withhold) {
      const live = await openStandaloneWorkspaceOwnership(store, { disconnect: () => { disconnects++ } })
      const workspace = live.guardWorkspace({
        async fetch(request) {
          const name = new URL(request.url).pathname.slice(1)
          calls.push(name)
          assert.equal(name, "workspace-inspect")
          const result = await service.api(name, await request.json())
          assert.equal(result.writes, 0)
          if (withhold) {
            withheld = result
            throw new Error("Lost inspection acknowledgement")
          }
          return Response.json(result)
        },
      })
      const tools = await toolsFor(live, workspace)
      const lookup = () => tools.get(workspaceToolNames.editResult).execute({ candidateRevision: candidate }, context)
        .then(reply => JSON.parse(reply.content))
      return { live, lookup }
    }

    const first = await openStore(root)
    let retired, pending
    try {
      pending = await intent(first)
      assert.equal(pending.candidateID, candidate)
      assert.equal(pending.operationID, operationID)
      assert.equal(pending.expectedRevision, expected)
      assert.equal(pending.result, undefined)
      const { live, lookup } = await recover(first, true)
      retired = live.fence
      assert.equal(await live.status(), point === "lost-reply" ? "draining" : "active")
      const unresolved = await lookup()
      assert.equal(unresolved.status, "unknown")
      assert.equal(unresolved.candidateRevision, candidate)
      assert.equal(withheld.status, staged ? "unknown" : "committed")
      assert.equal(withheld.writes, 0)
      assert.equal(await live.dispose(), "draining")
      assert.equal(disconnects, 0)
      assert.deepEqual(await intent(first), pending)
    } finally { await first.close() }

    // A separate writer advances HEAD; its writes must not count as recovery.
    const writer = managed(service.ready)
    const later = await applyWorkspaceEdits(writer, prior, [{ path, data: "later\n" }])
    assert.equal(later.status, "committed")
    const outcome = staged
      ? { status: "conflict", parentRevision: expected, candidateRevision: candidate, headRevision: later.revisionID }
      : { status: "committed", parentRevision: expected, revisionID: candidate }
    const next = await openStore(root)
    try {
      const { live, lookup } = await recover(next, false)
      assert.ok(live.fence.generation > retired.generation)
      assert.notEqual(live.fence.ownerNonce, retired.ownerNonce)
      assert.equal(await live.status(), "draining")
      const stale = bindLedgerWorkspace(next, retired, () => assert.fail("stale disconnect"))
      await assert.rejects(stale.effect(() => assert.fail("stale dispatch")), { code: "STANDALONE_LEDGER_STALE_GENERATION" })
      await assert.rejects(stale.dispose(), { code: "STANDALONE_LEDGER_STALE_GENERATION" })
      assert.equal(await live.dispose(), "draining")
      assert.equal(disconnects, 0)
      assert.deepEqual(await intent(next), pending)
      assert.deepEqual(await lookup(), outcome)
      assert.equal(await live.status(), "released")
      assert.deepEqual(await lookup(), outcome)
      assert.equal(disconnects, 1)
    } finally { await next.close() }
    assert.deepEqual(await readIntent(root), { ...pending, result: outcome })
    assert.deepEqual(calls, ["workspace-inspect", "workspace-inspect"])
    await checkBytes(service.api, candidate, content, expected)
    assert.equal(service.objects.writeCount(), 0)
    assert.equal((await service.api("workspace-head")).revisionID, later.revisionID)
    return { point, operationID, expected, candidate, outcome, recoveryWrites: 0, disconnects, drainingReopened: true }
  })
}

// Roll back only closed, private SQLite files. The Stow process and its
// object directory stay live. No lost process, key or socket is resurrected.
async function staleRestoreCase(transferFirst = false) {
  return withStore(async (root, { api, objects, ready }) => {
    await (await openStore(root, true)).close()
    await objects.create()
    const base = await api("workspace-create", { files: [{ path, data: "base\\n" }] })
    assert.equal(base.status, "committed")
    const { candidate, held } = owner(root, ready, base.revisionID, "takeover")
    const database = join(root, "workspace-tools.sqlite")
    const snapshot = join(root, "pending.sqlite")
    assert.deepEqual(await readIntent(root), held.pending)
    assert.equal(held.pending.result, undefined)
    await copyFile(database, snapshot)

    // The child supplied the request. Acquire a real lifecycle token here
    // (not the child’s generation-only fixture token) to test rollback.
    const prior = await openStore(root)
    let previous
    try { previous = await acquireLedgerWorkspace(prior) } finally { await prior.close() }
    await copyFile(snapshot, database)
    const restored = await openStore(root)
    const deliver = () => objects.put(HEAD_KEY, Uint8Array.from(held.bytes), held.options)
    try {
      const current = await acquireLedgerWorkspace(restored)
      assert.equal(current.generation, previous.generation)
      assert.notEqual(current.ownerNonce, previous.ownerNonce)
      const bindRestored = token => bindLedgerWorkspace(restored, token, () => {})
      const stale = bindRestored(previous)
      const writes = objects.writeCount()
      await assert.rejects(stale.effect(deliver), { code: "STANDALONE_LEDGER_STALE_GENERATION" })
      assert.equal(objects.writeCount(), writes)
      const live = await bindRestored(current).effect(() => objects.get(HEAD_KEY))
      assert.ok(live.etag)
      assert.equal(live.etag, held.options.ifMatch)
      assert.equal((await api("workspace-head")).revisionID, base.revisionID)
      if (transferFirst) {
        const publisher = await bindRestored(current).effect(() => acquireWorkspacePublisher(objects))
        const pinned = await objects.get(HEAD_KEY)
        assert.notEqual(pinned.etag, live.etag)
        assert.equal((await api("workspace-head")).revisionID, base.revisionID)
        await assert.rejects(deliver(), objects.precondition)
        assert.deepEqual(await objects.get(HEAD_KEY), pinned)
        const next = await applyWorkspaceEdits(publisher, base.revisionID, [{ path, data: "successor" }])
        assert.equal(next.status, "committed")
        assert.equal((await api("workspace-head")).revisionID, next.revisionID)
        return { unchangedRevision: true, delayedWriteRejected: true, successorCommitted: true }
      }
      // Storage-only control: deliver the captured conditional request as
      // if already in transit. The controller nonce is not a Stow precondition.
      await deliver()
      assert.equal((await api("workspace-head")).revisionID, candidate)
    } finally { await restored.close() }

    // No terminal ACK was recorded. Restore the pending intent behind Stow.
    await copyFile(snapshot, database)
    const pending = await readIntent(root)
    assert.deepEqual(pending, held.pending)
    assert.equal(pending.operationID, operationID)
    assert.equal(pending.candidateID, candidate)
    assert.equal(pending.expectedRevision, base.revisionID)
    const writes = objects.writeCount()
    const outcome = await reconcileWorkspaceEdit(objects, {
      revisionID: pending.candidateID, parentRevision: pending.expectedRevision,
    })
    assert.deepEqual(outcome, { status: "committed", revisionID: candidate, parentRevision: base.revisionID })
    assert.equal(objects.writeCount(), writes)
    // Separate negative control, never a recovery retry.
    await assert.rejects(deliver(), objects.precondition)
    assert.equal((await api("workspace-head")).revisionID, candidate)
    return { repeatedGeneration: previous.generation, oldNonceRejected: true,
      unchangedETagAccepted: true, changedETagRejected: true, recoveryWrites: 0, outcome }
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

async function parityContract(initial, reopen) {
  const staged = await phase(initial, "stage")
  await assert.rejects(async () => initial.put("base", Uint8Array.of(1), { ifNoneMatch: "*" }), initial.precondition)
  const published = await phase(await reopen("stage"), "publish")
  const later = await phase(await reopen("publish"), "later")
  const objects = await reopen("later")
  const before = objects.writeCount()
  const keys = []
  let cursor
  for (let page = 0; page < 3; page++) {
    const result = await objects.list(cursor)
    assert.equal(result.keys.length, 3)
    assert.equal(Boolean(result.next), page < 2)
    keys.push(...result.keys)
    cursor = result.next
  }
  assert.deepEqual(keys.sort(), ["base", "head", "job-alpha", "job-beta", "later",
    "revision/base", "revision/job-alpha", "revision/job-beta", "revision/job-later"])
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
  assert.deepEqual(recovered.ancestry, ["job-later", later.parent, "base"])
  assert.equal(objects.writeCount(), before)

  const api = (name, payload) => workspacePhase(objects, name, payload)
  const base = await createWorkspace(objects, [
    { path, data: content }, { path: "bin/tool", data: Uint8Array.from(binary), executable: true },
  ])
  assert.equal(base.status, "committed")
  await checkBytes(api, base.revisionID, content, null)
  const writes = objects.writeCount()
  await assert.rejects(api("workspace-edit", { expected: base.revisionID, edits: [{ path: "../outside", data: "bad" }] }), /traversal/)
  assert.equal(objects.writeCount(), writes)
  return { staged, published, later, missing, truncated, recovered }
}

async function contractCase() {
  const native = await withStore(async (_, initial, restart) => {
    const result = await parityContract(initial.objects, async reason => {
      const { objects, api } = await restart(reason)
      if (reason === "later") {
        assert.equal((await objects.inventory()).objects, 9)
        const incomplete = makeNativeAPI({
          async send(command) {
            return { ...await api.s3.send(command), NextContinuationToken: undefined }
          },
        }, commands, { count: 0 })
        await assert.rejects(incomplete.inventory(), /truncated page without a cursor/)
      }
      return objects
    })
    return { ...result, missingCursorRejected: true }
  })

  // The embedded JS client is in-memory. Only the native leg proves process restart.
  const host = await loadNodeWasmHost()
  try {
    const runtime = EmbeddedStow.open(host, { maxBytes: 1_000_000, maxObjects: 16 })
    try {
      const objects = embeddedAPI(runtime)
      const js = await parityContract(objects, async () => objects)
      const incomplete = embeddedAPI({
        listObjects: (...args) => ({ ...runtime.listObjects(...args), nextCursor: undefined }),
      })
      await assert.rejects(incomplete.list(), /incomplete embedded listing/)
      assert.deepEqual(js.published, native.result.published)
      assert.deepEqual(js.staged, native.result.staged)
      console.error("Stow 0.4.4 parity: native + JS; 3 pages, missing cursor refused, exact paths/bytes/modes, one CAS winner, later HEAD reconciled")
      return { ...native, embeddedJS: { ...js, missingCursorRejected: true, persistent: false } }
    } finally { runtime.close() }
  } finally { await host.close() }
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
  const managedEdits = []
  for (const point of cuts) {
    const sdk = await editCase(point, "Stow.connect")
    const http = await editCase(point, "managed")
    assert.equal(http.result.outcome.status, sdk.result.outcome.status)
    assert.equal(http.result.recoveredGeneration, sdk.result.recoveredGeneration)
    edits.push(sdk)
    managedEdits.push(http)
  }
  console.error("Stow owner parity: managed HTTP + Stow.connect; stage, publish, lost-reply, handoff, takeover; zero recovery writes")
  const ledgerEdits = []
  if (!pglite) for (const point of ["stage", "publish", "lost-reply"]) ledgerEdits.push(await ledgerEditCase(point))
  if (admission) {
    for (const matrix of [edits, managedEdits]) {
      const takeover = matrix.find(edit => edit.result.point === "takeover").result.takeover
      assert.deepEqual(takeover, { contender: "busy", drainingContender: "busy", staleHeadRejectedWithCurrentETag: true })
    }
  }
  return {
    controllerSHA256: await sha256(join(import.meta.dir, "workspace-lifetime.ts")),
    scope: `synthetic ${pglite ? "PGlite" : "SQLite"} tool owner and loopback filesystem Stow only`,
    lockedHandoff: admission ? "verified" : pglite ? "unsupported: requires Linux flock" : "not applicable",
    admissionSHA256: admission ? await sha256(join(import.meta.dir, "locked-owner.mjs")) : undefined,
    interruptedOpenCode: "not measured", machineLoss: "not measured",
    platform, bun: Bun.version, version, binarySHA256: await sha256(binaryPath),
    lockSHA256: await sha256(join(import.meta.dir, "bun.lock")), fixtureSHA256: await sha256(import.meta.path),
    ...(pglite && { controllerLockSHA256: await sha256(join(import.meta.dir, "../standalone/pglite/bun.lock")) }),
    ...(!pglite && { ledgerEdits, staleRestore: await staleRestoreCase(), fencedRestore: await staleRestoreCase(true) }),
    edits, managedEdits, writers: await fenceCase(), contract: await contractCase(),
    staleHeadDispatchRejected: true, disposalBeforeLostReply: true,
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--owner") console.log(JSON.stringify(await runOwner(await Bun.stdin.json())))
  else console.log(JSON.stringify(await run(), null, 2))
}
