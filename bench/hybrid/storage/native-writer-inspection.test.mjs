import assert from "node:assert/strict"
import test from "node:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  abortNativeWorkspaceWriter,
  applyWorkspaceEdits,
  createWorkspace,
  inspectNativeWorkspaceWriter,
  publishWorkspaceEditsWithWriter,
  readWorkspaceHead,
  readWorkspaceWriters,
  reserveNativeWorkspaceWriter,
  tryReserveNativeWorkspaceWriter,
} from "./workspace.mjs"
import { decoder, memoryApi } from "./workspace-test-helpers.mjs"
import { startNativeWorkspaceStore } from "./native-service.mjs"

function request(expectedRevision) {
  return {
    jobID: crypto.randomUUID(), expectedRevision,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "1".repeat(64),
  }
}

function stopEvidence(owner, identity = "2".repeat(64)) {
  return {
    verified: true, jobID: owner.jobID, expectedRevision: owner.expectedRevision,
    candidateRevisionID: owner.candidateRevisionID, fence: owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: identity,
  }
}

function inspectValue(owner, evidence) {
  return { ...owner, verifiedStopEvidence: evidence }
}

test("try-reserve reports busy and stale without writes or queue admission", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "base.txt", data: "base" }])
  const first = request(base.revisionID), second = request(base.revisionID)
  const reserved = await reserveNativeWorkspaceWriter(api, first)
  assert.equal(reserved.status, "owner")
  const beforeBusy = api.writeCount()
  assert.deepEqual(await tryReserveNativeWorkspaceWriter(api, second), { status: "busy" })
  assert.equal(api.writeCount(), beforeBusy)
  assert.deepEqual((await readWorkspaceWriters(api)).queue, [], "busy try-reserve never admits work to the queue")

  const waiting = applyWorkspaceEdits(api, base.revisionID, [{ path: "later.txt", data: "later" }])
  const queued = await waiting
  assert.equal(queued.status, "queued")
  assert.deepEqual((await readWorkspaceWriters(api)).queue.map(row => row.jobID), [queued.candidateRevision])

  const finishEvidence = stopEvidence(reserved.owner)
  await publishWorkspaceEditsWithWriter(api, {
    ...first, fence: reserved.owner.fence, edits: [{ path: "base.txt", data: "native" }], verifiedStopEvidence: finishEvidence,
  })
  const beforeStale = api.writeCount()
  const stale = await tryReserveNativeWorkspaceWriter(api, request(base.revisionID))
  assert.equal(stale.status, "conflict")
  assert.equal(stale.headRevision, (await readWorkspaceHead(api)).revisionID)
  assert.equal(api.writeCount(), beforeStale)
})

test("read-only inspection distinguishes stopped, durable publication and failure across interrupted settlement", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])

  const publishRequest = request(base.revisionID)
  const publishOwner = await reserveNativeWorkspaceWriter(api, publishRequest)
  const publishEvidence = stopEvidence(publishOwner.owner)
  let writes = api.writeCount()
  assert.deepEqual(await inspectNativeWorkspaceWriter(api, inspectValue(publishOwner.owner, publishEvidence)), { status: "stopped" })
  assert.equal(api.writeCount(), writes, "stopped inspection is read-only")

  const originalPut = api.put.bind(api)
  let interruptedPublish = true
  api.put = async (key, data, options = {}) => {
    if (key === `workspace/revisions/${publishRequest.candidateRevisionID}` && interruptedPublish) {
      interruptedPublish = false
      throw new Error("injected crash before native candidate stage")
    }
    return originalPut(key, data, options)
  }
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...publishRequest, fence: publishOwner.owner.fence,
    edits: [{ path: "README.md", data: "native\n", executable: true }], verifiedStopEvidence: publishEvidence,
  }), /injected crash/)
  api.put = originalPut
  writes = api.writeCount()
  assert.deepEqual(await inspectNativeWorkspaceWriter(api, inspectValue(publishOwner.owner, publishEvidence)), { status: "publishing" })
  assert.equal(api.writeCount(), writes, "publishing inspection is read-only")

  const wrongPublicationEvidence = { ...publishEvidence, identitySHA256: "3".repeat(64) }
  await assert.rejects(inspectNativeWorkspaceWriter(api, inspectValue(publishOwner.owner, wrongPublicationEvidence)), /evidence changed/)
  assert.equal(api.writeCount(), writes, "wrong identity inspection cannot mutate storage")

  const recovered = await publishWorkspaceEditsWithWriter(api, {
    ...publishRequest, fence: publishOwner.owner.fence,
    edits: [{ path: "README.md", data: "native\n", executable: true }], verifiedStopEvidence: publishEvidence,
  })
  assert.equal(recovered.status, "committed")
  await applyWorkspaceEdits(api, recovered.revisionID, [{ path: "later.txt", data: "later" }])
  writes = api.writeCount()
  assert.deepEqual(await inspectNativeWorkspaceWriter(api, inspectValue(publishOwner.owner, publishEvidence)), {
    status: "committed", revisionID: publishRequest.candidateRevisionID, parentRevision: base.revisionID,
  })
  assert.equal(api.writeCount(), writes, "later-head ancestry inspection is read-only")

  const failedRequest = request((await readWorkspaceHead(api)).revisionID)
  const failedOwner = await reserveNativeWorkspaceWriter(api, failedRequest)
  const failedEvidence = stopEvidence(failedOwner.owner, "4".repeat(64))
  const failedSettlement = {
    ...failedRequest, fence: failedOwner.owner.fence, verifiedStopEvidence: failedEvidence, outcome: "failed",
  }
  let interruptFailure = true
  api.put = async (key, data, options = {}) => {
    if (key === `workspace/native-failures/${failedRequest.jobID}` && interruptFailure) {
      interruptFailure = false
      throw new Error("injected crash before native failure receipt")
    }
    return originalPut(key, data, options)
  }
  const pendingFailure = await abortNativeWorkspaceWriter(api, failedSettlement)
  api.put = originalPut
  assert.equal(pendingFailure.status, "unknown")
  writes = api.writeCount()
  assert.deepEqual(await inspectNativeWorkspaceWriter(api, inspectValue(failedOwner.owner, failedEvidence)), { status: "discarding" })
  assert.equal(api.writeCount(), writes, "fenced failure inspection is read-only")

  const wrongFailureEvidence = { ...failedEvidence, identitySHA256: "5".repeat(64) }
  await assert.rejects(inspectNativeWorkspaceWriter(api, inspectValue(failedOwner.owner, wrongFailureEvidence)), /evidence changed/)
  assert.equal(api.writeCount(), writes, "wrong failed identity cannot mutate storage")

  const durableFailure = await abortNativeWorkspaceWriter(api, failedSettlement)
  assert.equal(durableFailure.status, "failed")
  writes = api.writeCount()
  assert.deepEqual(await inspectNativeWorkspaceWriter(api, inspectValue(failedOwner.owner, failedEvidence)), durableFailure)
  assert.equal(api.writeCount(), writes, "durable failure receipt inspection is read-only")
  assert.match(decoder.decode(api.objects.get(`workspace/native-failures/${failedRequest.jobID}`).data), /failed/)
})

test("separate pinned Stow service recovers native writer publication and failure proofs after restart", {
  skip: process.env.ABOITEAU_NATIVE_WRITER_STOW !== "1",
}, async () => {
  const repoRoot = resolve(import.meta.dirname, "../../..")
  const cacheRoot = resolve(process.env.ABOITEAU_NATIVE_WRITER_CACHE_ROOT ?? "")
  const reportPath = resolve(process.env.ABOITEAU_NATIVE_WRITER_REPORT ?? "")
  assert.ok(process.env.ABOITEAU_NATIVE_WRITER_CACHE_ROOT, "ABOITEAU_NATIVE_WRITER_CACHE_ROOT is required")
  assert.ok(process.env.ABOITEAU_NATIVE_WRITER_REPORT, "ABOITEAU_NATIVE_WRITER_REPORT is required")
  const fixtureRoot = await mkdtemp(join(tmpdir(), "aboiteau-native-writer-stow-"))
  const dataDir = join(fixtureRoot, "data")
  const cacheDir = join(fixtureRoot, "cache")
  await mkdir(dataDir)
  await mkdir(cacheDir)

  let service
  const generations = []
  const stopped = []
  const stopService = async () => {
    if (!service) return
    const result = await service.stop()
    stopped.push({ generation: generations.at(-1)?.generation, ...result })
    service = undefined
  }
  const startService = async () => {
    const generation = generations.length + 1
    service = await startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir })
    generations.push({ generation, binaryVersion: service.ready.binaryVersion,
      endpointHost: new URL(service.ready.endpoint).hostname, capabilities: service.ready.capabilities })
    return service
  }

  try {
    const first = await startService()
    const base = await first.api("workspace-create", { files: [
      { path: "README.md", data: Array.from(new TextEncoder().encode("base\n")) },
      { path: "bin/tool", data: [0, 255, 7, 9], executable: true },
    ] })
    assert.equal(base.status, "committed")
    const firstRequest = { jobID: randomUUID(), expectedRevision: base.revisionID,
      candidateRevisionID: randomUUID(), intentSHA256: "1".repeat(64) }
    const ownerResult = await first.api("workspace-try-native-writer", firstRequest)
    assert.equal(ownerResult.status, "owner")
    const headAfterOwner = await first.api("workspace-head")
    assert.equal(headAfterOwner.revisionID, base.revisionID)
    const writesBeforeBusy = first.api.writeCount()
    const busy = await first.api("workspace-try-native-writer", { ...firstRequest, jobID: randomUUID(), candidateRevisionID: randomUUID() })
    assert.deepEqual(busy, { status: "busy" })
    assert.equal(first.api.writeCount(), writesBeforeBusy, "busy reservation has no Stow writes")
    assert.deepEqual(await first.api("workspace-head"), headAfterOwner, "busy reservation leaves head unchanged")

    const owner = ownerResult.owner
    const evidence = { verified: true, jobID: owner.jobID, expectedRevision: owner.expectedRevision,
      candidateRevisionID: owner.candidateRevisionID, fence: owner.fence, vmStarted: true,
      qemuStopped: true, cleanupConfirmed: true, identitySHA256: "2".repeat(64) }
    const publish = { ...firstRequest, fence: owner.fence, edits: [
      { path: "README.md", data: Array.from(new TextEncoder().encode("committed native\n")) },
    ], verifiedStopEvidence: evidence }
    let lostAcknowledgement
    try {
      const actual = await first.api("workspace-publish-native-edits", publish)
      assert.equal(actual.status, "committed")
      throw new Error("simulated lost response after the Stow operation committed")
    } catch (error) {
      assert.match(String(error), /simulated lost response/)
      lostAcknowledgement = "publication committed in Stow; caller acknowledgement deliberately dropped by local wrapper"
    }
    await stopService()

    const second = await startService()
    const inspected = await second.api("workspace-inspect-native-writer", {
      jobID: owner.jobID, expectedRevision: owner.expectedRevision, candidateRevisionID: owner.candidateRevisionID,
      intentSHA256: owner.intentSHA256, fence: owner.fence, verifiedStopEvidence: evidence,
    })
    assert.deepEqual(inspected, { status: "committed", revisionID: owner.candidateRevisionID, parentRevision: base.revisionID })
    await assert.rejects(second.api("workspace-inspect-native-writer", {
      jobID: owner.jobID, expectedRevision: owner.expectedRevision, candidateRevisionID: owner.candidateRevisionID,
      intentSHA256: owner.intentSHA256, fence: owner.fence,
      verifiedStopEvidence: { ...evidence, identitySHA256: "3".repeat(64) },
    }), /evidence changed|identity changed/)
    const committed = await second.api("workspace-read", { revisionID: owner.candidateRevisionID })
    const committedFiles = Object.fromEntries(committed.files.map(file => [file.path, file]))
    assert.deepEqual(committedFiles["README.md"]?.data, Array.from(new TextEncoder().encode("committed native\n")))
    assert.equal(committedFiles["bin/tool"]?.executable, true)
    assert.deepEqual(committedFiles["bin/tool"]?.data, [0, 255, 7, 9])

    const failedRequest = { jobID: randomUUID(), expectedRevision: owner.candidateRevisionID,
      candidateRevisionID: randomUUID(), intentSHA256: "4".repeat(64) }
    const failedOwner = await second.api("workspace-try-native-writer", failedRequest)
    assert.equal(failedOwner.status, "owner")
    const failedEvidence = { verified: true, jobID: failedOwner.owner.jobID, expectedRevision: failedOwner.owner.expectedRevision,
      candidateRevisionID: failedOwner.owner.candidateRevisionID, fence: failedOwner.owner.fence, vmStarted: true,
      qemuStopped: true, cleanupConfirmed: true, identitySHA256: "5".repeat(64) }
    const beforeFailureHead = await second.api("workspace-head")
    const failureReceipt = await second.api("workspace-abort-native-writer", {
      ...failedRequest, fence: failedOwner.owner.fence, outcome: "failed", verifiedStopEvidence: failedEvidence,
    })
    assert.equal(failureReceipt.status, "failed")
    await stopService()

    const third = await startService()
    const failureInspection = await third.api("workspace-inspect-native-writer", {
      jobID: failedOwner.owner.jobID, expectedRevision: failedOwner.owner.expectedRevision,
      candidateRevisionID: failedOwner.owner.candidateRevisionID, intentSHA256: failedOwner.owner.intentSHA256,
      fence: failedOwner.owner.fence, verifiedStopEvidence: failedEvidence,
    })
    assert.deepEqual(failureInspection, failureReceipt)
    assert.deepEqual(await third.api("workspace-head"), beforeFailureHead, "discarded proof did not publish an edit")
    const finalBytes = await third.api("workspace-read", { revisionID: owner.candidateRevisionID })
    assert.deepEqual(finalBytes, committed, "committed files and modes remain unchanged after failed writer proof")

    await stopService()
    const { resolveStowBinary } = await import(join(cacheRoot, "node_modules/@chester-hill-solutions/stow-s3/dist/index.js"))
    const binaryPath = resolveStowBinary()
    const binarySHA256 = createHash("sha256").update(await readFile(binaryPath)).digest("hex")
    const sourcePaths = [
      "bench/hybrid/storage/native-service.mjs", "bench/hybrid/storage/native-writer-inspection.test.mjs",
      "bench/hybrid/storage/workspace-api.mjs", "runtime/stow/workspace.mjs", "runtime/stow/workspace-core.mjs",
      "runtime/stow/workspace-format.mjs", "runtime/stow/workspace-writers.mjs",
    ]
    const sources = await Promise.all(sourcePaths.map(async path => ({ path,
      sha256: createHash("sha256").update(await readFile(join(repoRoot, path))).digest("hex") })))
    const sourceSHA256 = createHash("sha256").update(sources.map(source => `${source.path}\0${source.sha256}\n`).join("")).digest("hex")
    const report = { schemaVersion: 1, date: new Date().toISOString().slice(0, 10), result: "passed",
      qualification: "real local Stow 0.4.4 native-service writer reservation, settlement inspection and restart recovery; no VM executed",
      command: "ABOITEAU_NATIVE_WRITER_STOW=1 ABOITEAU_NATIVE_WRITER_CACHE_ROOT=/private/tmp/aboiteau-stow-044.r7i9gF ABOITEAU_NATIVE_WRITER_REPORT=docs/evidence/hybrid-native-writer-inspection-2026-12-02.json node --test bench/hybrid/storage/native-writer-inspection.test.mjs",
      runtime: { node: process.version, platform: process.platform, architecture: process.arch, stow: "0.4.4", binarySHA256 },
      source: { sha256: sourceSHA256, files: sources },
      process: { generations, stopped, samePersistentDataDirectory: true, stoppedAndRestartedTwice: generations.length === 3,
        serviceFixtureDirectory: "private disposable temp directory" },
      machineExecutionCount: 0, writer: { baseRevision: base.revisionID,
        requestID: owner.jobID, candidateRevisionID: owner.candidateRevisionID, ownerFence: owner.fence,
        identitySHA256: evidence.identitySHA256, failureRequestID: failedOwner.owner.jobID,
        failureIdentitySHA256: failedEvidence.identitySHA256,
        tryReserve: ownerResult.status, busyTryReserve: busy, headUnchangedOnBusy: true, busyWrites: 0,
        lostAcknowledgement, recoveryInspection: inspected, changedProofRefused: true,
        committedFiles: committedFiles, failureReceipt: failureReceipt, failureInspection,
        headUnchangedAfterFailure: true, committedBytesAndModesRetained: true },
      limitations: ["Stop evidence uses the native writer protocol's bounded synthetic fixture witness; no guest VM or task execution was launched."] }
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
  } finally {
    await stopService()
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test("separate pinned Stow service cancels only the exact unissued owner and recovers after an acknowledgement drop", {
  skip: process.env.ABOITEAU_NATIVE_WRITER_CANCEL_STOW !== "1",
}, async () => {
  const cacheRoot = resolve(process.env.ABOITEAU_NATIVE_WRITER_CACHE_ROOT ?? "")
  const reportPath = resolve(process.env.ABOITEAU_NATIVE_WRITER_CANCEL_REPORT ?? "")
  assert.ok(process.env.ABOITEAU_NATIVE_WRITER_CACHE_ROOT, "ABOITEAU_NATIVE_WRITER_CACHE_ROOT is required")
  assert.ok(process.env.ABOITEAU_NATIVE_WRITER_CANCEL_REPORT, "ABOITEAU_NATIVE_WRITER_CANCEL_REPORT is required")
  const fixtureRoot = await mkdtemp(join(tmpdir(), "aboiteau-native-writer-cancel-"))
  const dataDir = join(fixtureRoot, "data"), cacheDir = join(fixtureRoot, "cache")
  await mkdir(dataDir)
  await mkdir(cacheDir)
  let service
  const generations = [], stops = []
  const stopService = async () => {
    if (!service) return
    stops.push({ generation: generations.at(-1)?.generation, ...(await service.stop()) })
    service = undefined
  }
  const startService = async () => {
    service = await startNativeWorkspaceStore({ cacheRoot, dataDir, cacheDir })
    generations.push({ generation: generations.length + 1, binaryVersion: service.ready.binaryVersion,
      endpointHost: new URL(service.ready.endpoint).hostname })
    return service
  }

  try {
    const first = await startService()
    const base = await first.api("workspace-create", { files: [
      { path: "README.md", data: Array.from(new TextEncoder().encode("base\n")) },
    ] })
    assert.equal(base.status, "committed")
    const ownerRequest = { jobID: randomUUID(), expectedRevision: base.revisionID,
      candidateRevisionID: randomUUID(), intentSHA256: "a".repeat(64) }
    const owned = await first.api("workspace-try-native-writer", ownerRequest)
    assert.equal(owned.status, "owner")
    const queued = await first.api("workspace-edit", { expected: base.revisionID,
      edits: [{ path: "queued.txt", data: "queued editor\n" }] })
    assert.equal(queued.status, "queued")
    await stopService()

    const second = await startService()
    const beforeFirstCancel = second.api.writeCount()
    let actualCancellation
    try {
      actualCancellation = await second.api("workspace-cancel-unissued-native-writer", ownerRequest)
      assert.deepEqual(actualCancellation, { status: "cancelled" })
      throw new Error("simulated lost cancellation acknowledgement")
    } catch (error) {
      assert.match(String(error), /simulated lost cancellation acknowledgement/)
    }
    assert.ok(second.api.writeCount() > beforeFirstCancel)
    const droppedReply = "Stow durably cancelled the owner; the local transport wrapper deliberately discarded its acknowledgement"
    await stopService()

    const third = await startService()
    const beforeReplay = third.api.writeCount()
    const recoveredCancellation = await third.api("workspace-cancel-unissued-native-writer", ownerRequest)
    assert.deepEqual(recoveredCancellation, { status: "cancelled" })
    assert.equal(third.api.writeCount(), beforeReplay, "durable cancellation receipt replay is read-only")
    const promotedHead = await third.api("workspace-head")
    assert.equal(promotedHead.revisionID, queued.candidateRevision)
    const promotedFiles = await third.api("workspace-read", { revisionID: queued.candidateRevision })
    assert.deepEqual(promotedFiles.files.find(file => file.path === "queued.txt")?.data,
      Array.from(new TextEncoder().encode("queued editor\n")))
    const delayedReserve = await third.api("workspace-try-native-writer", ownerRequest)
    assert.deepEqual(delayedReserve, { status: "cancelled", settled: true })

    const foreignCandidateRequest = { jobID: randomUUID(), expectedRevision: base.revisionID,
      candidateRevisionID: queued.candidateRevision, intentSHA256: "b".repeat(64) }
    const beforeForeignCandidate = await third.api("workspace-head")
    await assert.rejects(third.api("workspace-cancel-unissued-native-writer", foreignCandidateRequest), /candidate already exists/)
    assert.deepEqual(await third.api("workspace-head"), beforeForeignCandidate, "foreign candidate cancellation does not change head")

    const foreignOwnerRequest = { jobID: randomUUID(), expectedRevision: promotedHead.revisionID,
      candidateRevisionID: randomUUID(), intentSHA256: "c".repeat(64) }
    const foreignOwner = await third.api("workspace-try-native-writer", foreignOwnerRequest)
    assert.equal(foreignOwner.status, "owner")
    const forgedCancel = { ...foreignOwnerRequest, candidateRevisionID: randomUUID(), intentSHA256: "d".repeat(64) }
    await assert.rejects(third.api("workspace-cancel-unissued-native-writer", forgedCancel), /issued or changed native writer cannot be cancelled/)
    const probeWhileForeignOwnsSlot = { jobID: randomUUID(), expectedRevision: promotedHead.revisionID,
      candidateRevisionID: randomUUID(), intentSHA256: "e".repeat(64) }
    assert.deepEqual(await third.api("workspace-try-native-writer", probeWhileForeignOwnsSlot), { status: "busy" },
      "forged cancellation cannot release a foreign owner's slot")
    const beforeOldReplay = third.api.writeCount()
    assert.deepEqual(await third.api("workspace-cancel-unissued-native-writer", ownerRequest), { status: "cancelled" })
    assert.equal(third.api.writeCount(), beforeOldReplay, "old tombstone cannot clear or rewrite a foreign owner")
    assert.deepEqual(await third.api("workspace-try-native-writer", probeWhileForeignOwnsSlot), { status: "busy" },
      "replaying an older tombstone cannot release a foreign owner's slot")
    await stopService()

    const stowRoot = join(cacheRoot, "node_modules/@chester-hill-solutions/stow-s3")
    const { resolveStowBinary } = await import(join(stowRoot, "dist/index.js"))
    const binarySHA256 = createHash("sha256").update(await readFile(resolveStowBinary())).digest("hex")
    const report = { schemaVersion: 1, result: "passed",
      scope: "standalone loopback Stow 0.4.4 unissued-native-writer cancellation, durable receipt replay and FIFO editor promotion; no task VM",
      runtime: { node: process.version, platform: process.platform, architecture: process.arch,
        stow: "0.4.4", binarySHA256 },
      service: { generations, cleanStops: stops, samePersistentDataDirectory: true,
        restarts: generations.length - 1, noVMStarts: 0 },
      owner: { jobID: ownerRequest.jobID, candidateRevisionID: ownerRequest.candidateRevisionID,
        baseRevision: base.revisionID, fence: owned.owner.fence, cancellation: actualCancellation,
        lostAcknowledgement: droppedReply, recoveredCancellation, delayedReserve,
        queuedEditorCandidate: queued.candidateRevision, promotedHead: promotedHead.revisionID,
        queuedEditorCommitted: true },
      refusals: { foreignCandidateRefused: true, foreignOwnerPreserved: true,
        foreignOwnerJobID: foreignOwnerRequest.jobID, foreignOwnerFence: foreignOwner.owner.fence,
        forgedOwnerCancellationRefused: true, oldCancellationDidNotClearForeignOwner: true } }
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
  } finally {
    await stopService()
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
