import assert from "node:assert/strict"
import test from "node:test"
import { encoder, decoder, HEAD, memoryApi, storedHead } from "./workspace-test-helpers.mjs"
import {
  applyWorkspaceEdits,
  abortNativeWorkspaceWriter,
  createWorkspace,
  drainWorkspaceWriters,
  publishWorkspaceCheck,
  publishWorkspaceEditsWithWriter,
  readWorkspaceWriters,
  reserveNativeWorkspaceWriter,
  readWorkspaceFile,
  readWorkspaceHead,
  readWorkspaceRevision,
  reconcileWorkspaceEdit,
  WORKSPACE_LIMITS,
} from "./workspace.mjs"

function forkApi(api) {
  const fork = memoryApi()
  for (const [key, value] of api.objects) {
    fork.objects.set(key, { ...value, data: new Uint8Array(value.data) })
  }
  return fork
}

test("creates and reads text, binary, executable files at an immutable revision", async () => {
  const api = memoryApi()
  const binary = new Uint8Array([0, 255, 13, 10])
  const created = await createWorkspace(api, [
    { path: "README.md", data: "hello\n" },
    { path: "bin/tool", data: binary, executable: true },
  ])
  assert.equal(created.status, "committed")
  binary.fill(0)

  const revision = await readWorkspaceRevision(api, created.revisionID)
  assert.equal(revision.parentRevision, null)
  assert.equal(decoder.decode(revision.files[0].data), "hello\n")
  assert.deepEqual([...revision.files[1].data], [0, 255, 13, 10])
  assert.equal(revision.files[1].executable, true)
  assert.deepEqual(await readWorkspaceFile(api, created.revisionID, "missing.txt"), undefined)
  assert.deepEqual([...(await readWorkspaceFile(api, created.revisionID, "bin/tool")).data], [0, 255, 13, 10])
})

test("empty initialization creates a readable versioned workspace", async () => {
  const api = memoryApi()
  const created = await createWorkspace(api)
  assert.equal(created.status, "committed")
  assert.deepEqual(await readWorkspaceHead(api), { revisionID: created.revisionID })
  const revision = await readWorkspaceRevision(api, created.revisionID)
  assert.equal(revision.parentRevision, null)
  assert.deepEqual(revision.files, [])
})

test("create accepts a stable root candidate, recovers a lost manifest acknowledgement, and never retargets a later head", async () => {
  const api = memoryApi(), candidateRevisionID = "88888888-8888-4888-8888-888888888888"
  const put = api.put.bind(api)
  let loseManifestAck = true
  api.put = async (key, data, options) => {
    const result = await put(key, data, options)
    if (loseManifestAck && key === `workspace/revisions/${candidateRevisionID}`) {
      loseManifestAck = false
      throw new Error("manifest acknowledgement lost after durable write")
    }
    return result
  }
  const files = [{ path: "README.md", data: "imported base\n" }]
  const created = await createWorkspace(api, files, candidateRevisionID)
  assert.deepEqual(created, { status: "committed", revisionID: candidateRevisionID, parentRevision: null })
  assert.equal(await storedHead(api), candidateRevisionID)

  const repeated = await createWorkspace(api, files, candidateRevisionID)
  assert.deepEqual(repeated, { status: "committed", revisionID: candidateRevisionID, parentRevision: null })
  const later = await applyWorkspaceEdits(api, candidateRevisionID, [{ path: "later.txt", data: "later\n" }])
  assert.equal(later.status, "committed")
  const beforeRetry = await storedHead(api)
  const retry = await createWorkspace(api, files, candidateRevisionID)
  assert.equal(retry.status, "conflict")
  assert.equal(retry.headRevision, beforeRetry)
  assert.equal(await storedHead(api), beforeRetry)
})

test("create refuses a stable root candidate already holding different bytes", async () => {
  const api = memoryApi(), candidateRevisionID = "99999999-9999-4999-8999-999999999999"
  await createWorkspace(api, [{ path: "README.md", data: "trusted\n" }], candidateRevisionID)
  const head = await storedHead(api)
  await assert.rejects(createWorkspace(api, [{ path: "README.md", data: "foreign\n" }], candidateRevisionID), /candidate root ID already belongs/)
  assert.equal(await storedHead(api), head)
  assert.equal(decoder.decode((await readWorkspaceRevision(api, head)).files[0].data), "trusted\n")
})

test("applies a bounded multi-file edit without mutating caller bytes and preserves old reads", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [
    { path: "README.md", data: "old" },
    { path: "src/main.js", data: "export default 1\n" },
  ])
  const input = new Uint8Array([0, 255, 32])
  const pending = applyWorkspaceEdits(api, base.revisionID, [
    { path: "README.md", data: "new" },
    { path: "src/main.js", data: input, executable: true },
    { path: "remove.me", data: "temporary" },
  ])
  input.fill(7)
  const first = await pending
  assert.equal(first.status, "committed")
  const firstRead = await readWorkspaceRevision(api, first.revisionID)
  assert.equal(decoder.decode(firstRead.files.find(file => file.path === "README.md").data), "new")
  assert.deepEqual([...firstRead.files.find(file => file.path === "src/main.js").data], [0, 255, 32])
  assert.equal(firstRead.files.find(file => file.path === "src/main.js").executable, true)

  const second = await applyWorkspaceEdits(api, first.revisionID, [
    { path: "remove.me", delete: true },
    { path: "src/main.js", data: "#!/bin/sh\n", executable: false },
  ])
  assert.equal(second.status, "committed")
  const secondRead = await readWorkspaceRevision(api, second.revisionID)
  assert.equal(secondRead.files.some(file => file.path === "remove.me"), false)
  assert.equal(secondRead.files.find(file => file.path === "src/main.js").executable, false)
  assert.equal(decoder.decode((await readWorkspaceFile(api, base.revisionID, "README.md")).data), "old")
  assert.equal(decoder.decode((await readWorkspaceFile(api, first.revisionID, "README.md")).data), "new")
})

test("rejects traversal, aliases, duplicate edits and exceeded bounds before publication", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "safe/file.txt", data: "ok" }])
  const before = api.objects.size
  for (const path of ["../outside", "safe/../outside", "/absolute", "safe//file", "safe\\file", ".", "safe/.", "safe/é"]) {
    await assert.rejects(applyWorkspaceEdits(api, base.revisionID, [{ path, data: "bad" }]))
  }
  await assert.rejects(applyWorkspaceEdits(api, base.revisionID, [
    { path: "safe/a", data: "one" }, { path: "SAFE/A", data: "two" },
  ]), /duplicate or case-alias/)
  await assert.rejects(applyWorkspaceEdits(api, base.revisionID, [{ path: "oversized", data: new Uint8Array(WORKSPACE_LIMITS.maxFileBytes + 1) }]), /per-file byte limit/)
  await assert.rejects(applyWorkspaceEdits(api, base.revisionID, [{ path: "safe/file.txt", delete: true, data: "bad" }]))
  await assert.rejects(
    applyWorkspaceEdits(api, base.revisionID, Array.from({ length: 5 }, (_, index) => ({
      path: `large-${index}`,
      data: new Uint8Array(WORKSPACE_LIMITS.maxFileBytes),
    }))),
    /total byte limit/,
  )
  assert.equal(api.objects.size, before)
})

test("refuses control and protected-secret path components, including case variants", async () => {
  const api = memoryApi()
  const before = api.objects.size
  for (const path of [
    ".git/config", ".Git/config", "src/.STOW/head", "src/.ssh/id_rsa", "src/.state/config",
    ".env", "config/.ENV.production", "node_modules/pkg/index.js",
  ]) {
    await assert.rejects(createWorkspace(api, [{ path, data: "secret" }]), /reserved for workspace control or protected data/)
  }
  assert.equal(api.objects.size, before)
})

test("rejects file/directory prefix collisions and case-alias ancestors before writes", async () => {
  const api = memoryApi()
  const fileBase = await createWorkspace(api, [{ path: "config", data: "file" }])
  let before = api.objects.size
  await assert.rejects(applyWorkspaceEdits(api, fileBase.revisionID, [{ path: "config/settings.json", data: "{}" }]), /file conflicts with a directory/)
  assert.equal(api.objects.size, before)

  const directoryApi = memoryApi()
  const directoryBase = await createWorkspace(directoryApi, [{ path: "Settings/old.json", data: "old" }])
  before = directoryApi.objects.size
  await assert.rejects(applyWorkspaceEdits(directoryApi, directoryBase.revisionID, [{ path: "settings/new.json", data: "new" }]), /directory has a case-alias/)
  assert.equal(directoryApi.objects.size, before)

  await assert.rejects(createWorkspace(memoryApi(), [
    { path: "folder", data: "file" }, { path: "Folder/child", data: "child" },
  ]), /file conflicts with a directory/)
})

test("racing edits keep both immutable candidates while exactly one head CAS wins", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "shared.txt", data: "base" }])
  const rawGet = api.get.bind(api)
  let reads = 0
  let release
  let waiting = new Promise(resolve => { release = resolve })
  api.get = async key => {
    const snapshot = await rawGet(key)
    if (key === HEAD && reads < 2) {
      reads++
      if (reads === 2) release()
      await waiting
    }
    return snapshot
  }
  const leftID = crypto.randomUUID(), rightID = crypto.randomUUID()
  const [leftInitial, rightInitial] = await Promise.all([
    applyWorkspaceEdits(api, base.revisionID, [{ path: "left.txt", data: "left candidate" }], leftID),
    applyWorkspaceEdits(api, base.revisionID, [{ path: "right.txt", data: "right candidate" }], rightID),
  ])
  await drainWorkspaceWriters(api)
  const [left, right] = await Promise.all([
    reconcileWorkspaceEdit(api, { revisionID: leftID, parentRevision: base.revisionID }),
    reconcileWorkspaceEdit(api, { revisionID: rightID, parentRevision: base.revisionID }),
  ])
  assert.ok([leftInitial.status, rightInitial.status].some(status => status === "queued") ||
    [leftInitial.status, rightInitial.status].includes("conflict"))
  assert.deepEqual([left.status, right.status].sort(), ["committed", "conflict"])
  const winner = left.status === "committed" ? left : right
  const loser = left.status === "conflict" ? left : right
  assert.equal(await storedHead(api), winner.revisionID)
  assert.equal(loser.parentRevision, base.revisionID)
  assert.notEqual(loser.candidateRevision, winner.revisionID)

  const winnerRead = await readWorkspaceRevision(api, winner.revisionID)
  const loserRead = await readWorkspaceRevision(api, loser.candidateRevision)
  assert.equal(winnerRead.parentRevision, base.revisionID)
  assert.equal(loserRead.parentRevision, base.revisionID)
  const winningPath = left.status === "committed" ? "left.txt" : "right.txt"
  const losingPath = left.status === "conflict" ? "left.txt" : "right.txt"
  assert.ok(winnerRead.files.some(file => file.path === winningPath))
  assert.ok(loserRead.files.some(file => file.path === losingPath))
  assert.equal(winnerRead.files.some(file => file.path === losingPath), false)
  assert.equal(loserRead.files.some(file => file.path === winningPath), false)
  const headRead = await readWorkspaceRevision(api, await storedHead(api))
  assert.ok(headRead.files.some(file => file.path === winningPath))
})

test("ambiguous first publication is committed only when a later head proves its ancestry", async () => {
  const api = memoryApi()
  const rawPut = api.put.bind(api)
  let injected = false
  api.put = async (key, data, options = {}) => {
    const result = await rawPut(key, data, options)
    if (key === HEAD && options.ifNoneMatch === "*" && !injected) {
      injected = true
      const candidate = JSON.parse(decoder.decode(data)).revisionID
      const successor = await applyWorkspaceEdits(api, candidate, [{ path: "successor.txt", data: "next" }])
      assert.equal(successor.status, "committed")
      throw new Error("first head acknowledgement lost after successor committed")
    }
    return result
  }
  const created = await createWorkspace(api, [{ path: "first.txt", data: "first" }])
  assert.equal(created.status, "committed")
  assert.equal((await readWorkspaceRevision(api, created.revisionID)).parentRevision, null)
  const current = await readWorkspaceRevision(api, (await readWorkspaceHead(api)).revisionID)
  assert.equal(current.parentRevision, created.revisionID)
  assert.ok(current.files.some(file => file.path === "successor.txt"))
})

test("ambiguous first publication with unrelated current head stays unknown", async () => {
  const api = memoryApi()
  const rawPut = api.put.bind(api)
  const rawGet = api.get.bind(api)
  let injected = false
  api.put = async (key, data, options = {}) => {
    const result = await rawPut(key, data, options)
    if (key === HEAD && options.ifNoneMatch === "*" && !injected) {
      injected = true
      const unrelatedID = crypto.randomUUID()
      await rawPut(`workspace/revisions/${unrelatedID}`, encoder.encode(JSON.stringify({
        schemaVersion: 1, revisionID: unrelatedID, parentRevision: null, createdAt: 1, files: [],
      })), { ifNoneMatch: "*" })
      const current = await rawGet(HEAD)
      await rawPut(HEAD, encoder.encode(JSON.stringify({ schemaVersion: 1, revisionID: unrelatedID })), { ifMatch: current.etag })
      throw new Error("first head acknowledgement lost; another root now heads the workspace")
    }
    return result
  }
  const result = await createWorkspace(api, [{ path: "candidate.txt", data: "candidate" }])
  assert.equal(result.status, "unknown")
  assert.notEqual(result.status, "conflict")
  assert.ok(await readWorkspaceRevision(api, result.candidateRevision))
})

test("native owner queues FIFO light edits and drains them as retained stale conflicts", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "shared.txt", data: "base" }])
  const ownerID = crypto.randomUUID(), ownerRevision = crypto.randomUUID()
  const owner = await reserveNativeWorkspaceWriter(api, {
    jobID: ownerID, expectedRevision: base.revisionID, candidateRevisionID: ownerRevision, intentSHA256: "a".repeat(64),
  })
  assert.equal(owner.status, "owner")
  const firstID = crypto.randomUUID(), secondID = crypto.randomUUID()
  const firstQueued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "first.txt", data: "first bytes" }], firstID)
  const secondQueued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "second.txt", data: "second bytes" }], secondID)
  const nextNative = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "b".repeat(64),
  }
  const nativeQueued = await reserveNativeWorkspaceWriter(api, nextNative)
  assert.deepEqual([firstQueued.status, secondQueued.status], ["queued", "queued"])
  assert.deepEqual([firstQueued.queuePosition, secondQueued.queuePosition], [1, 2])
  assert.equal(nativeQueued.status, "queued")
  assert.equal(nativeQueued.queuePosition, 3)
  const writesBeforeInspection = api.writeCount()
  assert.equal((await reconcileWorkspaceEdit(api, { revisionID: firstID, parentRevision: base.revisionID })).status, "queued")
  assert.equal(api.writeCount(), writesBeforeInspection, "queue inspection must not write")

  const result = await publishWorkspaceEditsWithWriter(api, {
    jobID: ownerID, expectedRevision: base.revisionID, candidateRevisionID: ownerRevision,
    intentSHA256: "a".repeat(64), fence: owner.owner.fence,
    edits: [{ path: "native.txt", data: "native bytes" }],
    verifiedStopEvidence: {
      verified: true, jobID: ownerID, expectedRevision: base.revisionID, candidateRevisionID: ownerRevision,
      fence: owner.owner.fence, vmStarted: true, qemuStopped: true, cleanupConfirmed: true,
      identitySHA256: "c".repeat(64),
    },
  })
  assert.equal(result.status, "committed")
  const first = await reconcileWorkspaceEdit(api, { revisionID: firstID, parentRevision: base.revisionID })
  const second = await reconcileWorkspaceEdit(api, { revisionID: secondID, parentRevision: base.revisionID })
  const staleNative = await reserveNativeWorkspaceWriter(api, nextNative)
  assert.equal(first.status, "conflict")
  assert.equal(second.status, "conflict")
  assert.equal(staleNative.status, "conflict")
  assert.equal(staleNative.settled, true, "a queued native job must not start after its expected revision goes stale")
  assert.equal((await reconcileWorkspaceEdit(api, {
    revisionID: nextNative.candidateRevisionID, parentRevision: base.revisionID,
  })).staleBeforeExecution, true)
  const writerState = await readWorkspaceWriters(api)
  assert.deepEqual(writerState.completed.slice(-4).map(row => row.request.jobID), [ownerID, firstID, secondID, nextNative.jobID])
  const retainedCandidate = await readWorkspaceRevision(api, firstID)
  assert.equal(retainedCandidate.parentRevision, base.revisionID)
  assert.equal(decoder.decode(retainedCandidate.files.find(file => file.path === "first.txt").data), "first bytes")
})

test("native writer persists stop proof and output identity before recoverable publication", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  const jobID = crypto.randomUUID(), candidateRevisionID = crypto.randomUUID(), intentSHA256 = "d".repeat(64)
  const reservation = await reserveNativeWorkspaceWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
  })
  assert.equal(reservation.status, "owner")
  const stopEvidence = {
    verified: true, jobID, expectedRevision: base.revisionID, candidateRevisionID, fence: reservation.owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "e".repeat(64),
  }
  const edits = [{ path: "README.md", data: "native output\n", executable: true }]

  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits,
    verifiedStopEvidence: { ...stopEvidence, cleanupConfirmed: false },
  }), /verified matching executor stop evidence/)
  assert.deepEqual(await readWorkspaceHead(api), { revisionID: base.revisionID })

  const rawPut = api.put.bind(api)
  let loseCandidateManifest = true
  api.put = async (key, data, options = {}) => {
    if (key === `workspace/revisions/${candidateRevisionID}` && loseCandidateManifest) {
      loseCandidateManifest = false
      throw new Error("candidate staging interrupted after stop evidence was recorded")
    }
    return rawPut(key, data, options)
  }
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
  }), /candidate staging interrupted/)
  assert.equal((await drainWorkspaceWriters(api)).status, "unknown", "authorized owner without its candidate must remain held")
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits: [{ path: "README.md", data: "changed output\n" }],
    verifiedStopEvidence: stopEvidence,
  }), /output or stop evidence changed/)

  const committed = await publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
  })
  assert.equal(committed.status, "committed")
  const writes = api.writeCount()
  assert.deepEqual(await publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
  }), committed)
  assert.equal(api.writeCount(), writes, "settled native replay is read-only")
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits: [{ path: "README.md", data: "changed output\n" }],
    verifiedStopEvidence: stopEvidence,
  }), /output files differ/)
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence + 1, edits, verifiedStopEvidence: { ...stopEvidence, fence: reservation.owner.fence + 1 },
  }), /settled writer receipt/)
  const result = await readWorkspaceRevision(api, candidateRevisionID)
  assert.equal(decoder.decode(result.files[0].data), "native output\n")
  assert.equal(result.files[0].mode, 0o755)
})

test("verified native failure durably settles without publishing and releases queued file edits", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  const jobID = crypto.randomUUID(), candidateRevisionID = crypto.randomUUID(), intentSHA256 = "8".repeat(64)
  const reservation = await reserveNativeWorkspaceWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
  })
  const stopEvidence = {
    verified: true, jobID, expectedRevision: base.revisionID, candidateRevisionID, fence: reservation.owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "9".repeat(64),
  }
  const failure = {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, verifiedStopEvidence: stopEvidence, outcome: "failed",
  }
  const queuedEdit = await applyWorkspaceEdits(api, base.revisionID, [{ path: "after-failure.txt", data: "allowed" }])
  assert.equal(queuedEdit.status, "queued")

  await assert.rejects(abortNativeWorkspaceWriter(api, {
    ...failure, verifiedStopEvidence: { ...stopEvidence, qemuStopped: false },
  }), /verified matching executor stop evidence/)
  const held = await readWorkspaceWriters(api)
  assert.equal(held.owner.fence, reservation.owner.fence, "unknown stop keeps the same owner fence")
  assert.equal(held.owner.failureEvidenceSHA256, null)

  const rawPut = api.put.bind(api)
  let loseFailureRecord = true
  api.put = async (key, data, options = {}) => {
    if (key === `workspace/native-failures/${jobID}` && loseFailureRecord) {
      loseFailureRecord = false
      throw new Error("failure tombstone write interrupted after fencing")
    }
    return rawPut(key, data, options)
  }
  const uncertain = await abortNativeWorkspaceWriter(api, failure)
  assert.equal(uncertain.status, "unknown")
  assert.equal((await readWorkspaceWriters(api)).owner.failureEvidenceSHA256 !== null, true)
  const blockedReplay = await reserveNativeWorkspaceWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
  })
  assert.equal(blockedReplay.status, "failed_pending", "a durable failure fence must prevent another VM start")
  api.put = rawPut
  const failed = await abortNativeWorkspaceWriter(api, failure)
  assert.deepEqual(failed, {
    status: "failed", candidateRevision: candidateRevisionID, parentRevision: base.revisionID,
    headRevision: base.revisionID, identitySHA256: stopEvidence.identitySHA256,
  })
  assert.equal((await readWorkspaceHead(api)).revisionID, queuedEdit.candidateRevision,
    "queued light work drains against the unchanged base after failed settlement")
  assert.equal(api.objects.has(`workspace/revisions/${candidateRevisionID}`), false,
    "failed jobs do not publish a workspace revision")
  const writes = api.writeCount()
  assert.deepEqual(await abortNativeWorkspaceWriter(api, failure), failed)
  assert.equal(api.writeCount(), writes, "failed replay is read-only after settlement")
  assert.deepEqual(await reserveNativeWorkspaceWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
  }), { status: "failed", settled: true, result: failed })
  await assert.rejects(abortNativeWorkspaceWriter(api, {
    ...failure, verifiedStopEvidence: { ...stopEvidence, identitySHA256: "a".repeat(64) },
  }), /failure replay evidence changed/)
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits: [{ path: "after-failure.txt", data: "forged" }],
    verifiedStopEvidence: stopEvidence,
  }), /already settled as failed/)

  let head = queuedEdit.candidateRevision
  for (let index = 0; index < 70; index++) {
    const next = await applyWorkspaceEdits(api, head, [{ path: "rollover.txt", data: String(index) }])
    head = next.revisionID
  }
  const rolloverWrites = api.writeCount()
  assert.equal((await reserveNativeWorkspaceWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
  })).status, "failed", "the permanent tombstone survives the bounded completed-history ring")
  assert.equal(api.writeCount(), rolloverWrites)
})

test("native committed proof survives completed-history rollover through its immutable candidate", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  const jobID = crypto.randomUUID(), candidateRevisionID = crypto.randomUUID(), intentSHA256 = "1".repeat(64)
  const reservation = await reserveNativeWorkspaceWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
  })
  const stopEvidence = {
    verified: true, jobID, expectedRevision: base.revisionID, candidateRevisionID, fence: reservation.owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "2".repeat(64),
  }
  const edits = [{ path: "README.md", data: "native\n", executable: true }]
  assert.equal((await publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
  })).status, "committed")

  let parent = candidateRevisionID
  for (let index = 0; index < 70; index++) {
    const next = await applyWorkspaceEdits(api, parent, [{ path: "later.txt", data: String(index) }])
    assert.equal(next.status, "committed")
    parent = next.revisionID
  }
  const settled = JSON.parse(decoder.decode(api.objects.get(`workspace/revisions/${candidateRevisionID}`).data)).nativePublication
  assert.deepEqual(settled, {
    schemaVersion: 1, jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, stopEvidenceSHA256: settled.stopEvidenceSHA256,
    outputFilesSHA256: settled.outputFilesSHA256,
  })
  assert.match(settled.stopEvidenceSHA256, /^[a-f0-9]{64}$/)
  assert.match(settled.outputFilesSHA256, /^[a-f0-9]{64}$/)
  assert.equal((await readWorkspaceWriters(api)).completed.some(row => row.request.jobID === jobID), false,
    "the bounded completion history should have rolled past the native receipt")

  const writes = api.writeCount()
  const replay = await publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
  })
  assert.deepEqual(replay, { status: "committed", revisionID: candidateRevisionID, parentRevision: base.revisionID })
  assert.equal(api.writeCount(), writes, "proof-based replay after receipt eviction is read-only")
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits: [{ path: "README.md", data: "tampered\n" }],
    verifiedStopEvidence: stopEvidence,
  }), /output files differ/)
  const stored = api.objects.get(`workspace/revisions/${candidateRevisionID}`)
  const tampered = JSON.parse(decoder.decode(stored.data))
  tampered.nativePublication.outputFilesSHA256 = "f".repeat(64)
  stored.data = encoder.encode(JSON.stringify(tampered))
  await assert.rejects(readWorkspaceRevision(api, candidateRevisionID), /does not match the immutable result files/)
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
  }), /immutable candidate witness/)
})

test("native replay finishes its owned candidate after stage or head CAS acknowledgement loss", async () => {
  for (const crashPoint of ["after-stage", "after-head-cas"]) {
    const api = memoryApi()
    const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
    const jobID = crypto.randomUUID(), candidateRevisionID = crypto.randomUUID(), intentSHA256 = "6".repeat(64)
    const reservation = await reserveNativeWorkspaceWriter(api, {
      jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
    })
    const stopEvidence = {
      verified: true, jobID, expectedRevision: base.revisionID, candidateRevisionID,
      fence: reservation.owner.fence, vmStarted: true, qemuStopped: true,
      cleanupConfirmed: true, identitySHA256: "7".repeat(64),
    }
    const edits = [{ path: "README.md", data: "native\n", executable: true }]
    const queued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "light.txt", data: "light\n" }])
    assert.equal(queued.status, "queued")

    if (crashPoint === "after-stage") {
      const get = api.get.bind(api)
      let interrupted = false
      api.get = async key => {
        if (!interrupted && key === `workspace/revisions/${candidateRevisionID}` && api.objects.has(key)) {
          interrupted = true
          throw new Error("simulated host replacement after candidate stage")
        }
        return get(key)
      }
      await assert.rejects(publishWorkspaceEditsWithWriter(api, {
        jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
        fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
      }), /simulated host replacement/)
      api.get = get
      assert.equal(interrupted, true)
      assert.equal((await readWorkspaceHead(api)).revisionID, base.revisionID)
    } else {
      const get = api.get.bind(api)
      let interrupted = false
      api.get = async key => {
        const current = api.objects.get(HEAD)
        const decoded = current && JSON.parse(decoder.decode(current.data))
        if (!interrupted && key === HEAD && decoded?.revisionID === candidateRevisionID && decoded.writers.owner?.jobID === jobID) {
          interrupted = true
          throw new Error("simulated host replacement after head CAS")
        }
        return get(key)
      }
      await assert.rejects(publishWorkspaceEditsWithWriter(api, {
        jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
        fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
      }), /simulated host replacement/)
      api.get = get
      assert.equal(interrupted, true)
      assert.equal((await readWorkspaceHead(api)).revisionID, candidateRevisionID)
    }

    assert.equal((await readWorkspaceWriters(api)).owner.jobID, jobID)
    const replay = await publishWorkspaceEditsWithWriter(api, {
      jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
      fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
    })
    assert.deepEqual(replay, { status: "committed", revisionID: candidateRevisionID, parentRevision: base.revisionID })
    assert.equal((await readWorkspaceWriters(api)).owner, null)
    assert.equal((await readWorkspaceHead(api)).revisionID, candidateRevisionID,
      "recovery finishes the owned candidate before releasing the queued editor")
    assert.equal((await reconcileWorkspaceEdit(api, { revisionID: queued.candidateRevision, parentRevision: base.revisionID })).status, "conflict")

    const next = await applyWorkspaceEdits(api, candidateRevisionID, [{ path: "after-recovery.txt", data: crashPoint }])
    assert.equal(next.status, "committed")
    assert.equal((await readWorkspaceHead(api)).revisionID, next.revisionID)
    const writes = api.writeCount()
    assert.deepEqual(await publishWorkspaceEditsWithWriter(api, {
      jobID, expectedRevision: base.revisionID, candidateRevisionID, intentSHA256,
      fence: reservation.owner.fence, edits, verifiedStopEvidence: stopEvidence,
    }), replay)
    assert.equal(api.writeCount(), writes, "settled native replay performs no writes")
  }
})

test("evicted stale native queue entries cannot acquire execution ownership", async () => {
  const api = memoryApi()
  let current = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  for (let index = 0; index < 64; index++) {
    current = await applyWorkspaceEdits(api, current.revisionID, [{ path: "fill.txt", data: String(index) }])
  }
  const baseRevision = current.revisionID
  const ownerID = crypto.randomUUID(), ownerCandidate = crypto.randomUUID(), ownerIntent = "3".repeat(64)
  const owner = await reserveNativeWorkspaceWriter(api, {
    jobID: ownerID, expectedRevision: baseRevision, candidateRevisionID: ownerCandidate, intentSHA256: ownerIntent,
  })
  const queued = Array.from({ length: 64 }, () => ({
    jobID: crypto.randomUUID(), expectedRevision: baseRevision, candidateRevisionID: crypto.randomUUID(), intentSHA256: "4".repeat(64),
  }))
  for (const request of queued) assert.equal((await reserveNativeWorkspaceWriter(api, request)).status, "queued")
  const committed = await publishWorkspaceEditsWithWriter(api, {
    jobID: ownerID, expectedRevision: baseRevision, candidateRevisionID: ownerCandidate, intentSHA256: ownerIntent,
    fence: owner.owner.fence, edits: [{ path: "owner.txt", data: "done" }],
    verifiedStopEvidence: {
      verified: true, jobID: ownerID, expectedRevision: baseRevision, candidateRevisionID: ownerCandidate,
      fence: owner.owner.fence, vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "5".repeat(64),
    },
  })
  assert.equal(committed.status, "committed")
  let rolloverHead = ownerCandidate
  for (let index = 0; index < 64; index++) {
    const next = await applyWorkspaceEdits(api, rolloverHead, [{ path: "fill.txt", data: String(index) }])
    assert.equal(next.status, "committed")
    rolloverHead = next.revisionID
  }
  assert.equal((await readWorkspaceWriters(api)).completed.some(row => row.request.jobID === queued[0].jobID), false,
    "the first stale tombstone should have been evicted by bounded receipt compaction")
  const writes = api.writeCount()
  const replay = await reserveNativeWorkspaceWriter(api, queued[0])
  assert.equal(replay.status, "conflict")
  assert.notEqual(replay.status, "owner")
  assert.equal(api.writeCount(), writes, "stale replay must not be re-enqueued or executed")
  assert.equal((await readWorkspaceWriters(api)).owner, null)
})

test("a contended check stays out of the writer FIFO and cannot block a later file edit", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  const native = await reserveNativeWorkspaceWriter(api, {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "6".repeat(64),
  })
  assert.equal(native.status, "owner")
  const checkRequest = { requestID: crypto.randomUUID(), inputRevision: base.revisionID, completionSHA256: "7".repeat(64) }
  const queuedCheck = await publishWorkspaceCheck(api, checkRequest)
  assert.equal(queuedCheck.status, "queued")
  const edit = await applyWorkspaceEdits(api, base.revisionID, [{ path: "later.txt", data: "file editor" }])
  assert.equal(edit.status, "queued")
  const beforeRelease = await readWorkspaceWriters(api)
  assert.deepEqual(beforeRelease.queue.map(entry => entry.kind), ["edit"], "the attestation does not occupy a FIFO slot")

  // Model a resolved owner that leaves the same committed head; the durable native check
  // remains the retry handle, while an already queued file editor can make progress.
  const headObject = await api.get(HEAD)
  const headRecord = JSON.parse(decoder.decode(headObject.data))
  const nextRequest = headRecord.writers.queue.shift()
  headRecord.writers.owner = {
    ...nextRequest, fence: headRecord.writers.nextFence++, stopEvidenceSHA256: null, outputFilesSHA256: null,
  }
  await api.put(HEAD, encoder.encode(JSON.stringify(headRecord)), { ifMatch: headObject.etag, contentType: "application/json" })
  const drained = await drainWorkspaceWriters(api)
  assert.equal(drained.status, "idle")
  assert.equal((await readWorkspaceHead(api)).revisionID, edit.candidateRevision)
  assert.equal((await readWorkspaceRevision(api, checkRequest.requestID)).checkSHA256, checkRequest.completionSHA256)
  assert.equal((await reconcileWorkspaceEdit(api, { revisionID: checkRequest.requestID, parentRevision: base.revisionID })).status, "conflict")
})

test("lost edit acknowledgement stays unknown when the parent is still head", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "shared.txt", data: "base" }])
  const rawPut = api.put.bind(api)
  let candidateRevision
  let writesAtLostAck
  api.put = async (key, data, options = {}) => {
    if (key.startsWith("workspace/revisions/") && !candidateRevision) {
      const stored = await rawPut(key, data, options)
      const manifest = JSON.parse(decoder.decode(data))
      if (manifest.parentRevision === base.revisionID) candidateRevision = manifest.revisionID
      return stored
    }
    if (key === HEAD && options.ifMatch && candidateRevision && JSON.parse(decoder.decode(data)).revisionID === candidateRevision) {
      writesAtLostAck = api.writeCount()
      throw new Error("head write acknowledgement was lost without a successor")
    }
    return rawPut(key, data, options)
  }
  const result = await applyWorkspaceEdits(api, base.revisionID, [{ path: "candidate.txt", data: "candidate bytes" }])
  assert.deepEqual(result, { status: "unknown", candidateRevision, parentRevision: base.revisionID, headRevision: base.revisionID })
  assert.equal(api.writeCount(), writesAtLostAck)
})

test("a committed candidate stays committed under a later head; bounded or corrupt ancestry stays unknown", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "base.txt", data: "base" }])
  const candidate = await applyWorkspaceEdits(api, base.revisionID, [{ path: "candidate.txt", data: "candidate" }])
  const successor = await applyWorkspaceEdits(api, candidate.revisionID, [{ path: "later.txt", data: "later" }])
  assert.equal((await reconcileWorkspaceEdit(api, { revisionID: candidate.revisionID, parentRevision: base.revisionID })).status, "committed")
  assert.equal(decoder.decode((await readWorkspaceRevision(api, candidate.revisionID)).files.find(file => file.path === "candidate.txt").data), "candidate")

  const successorManifest = JSON.parse(decoder.decode(api.objects.get(`workspace/revisions/${successor.revisionID}`).data))
  const laterBlob = successorManifest.files.find(file => file.path === "later.txt").blob
  const savedBlob = api.objects.get(`workspace/blobs/${laterBlob}`)
  api.objects.set(`workspace/blobs/${laterBlob}`, { ...savedBlob, data: encoder.encode("corrupted") })
  assert.equal((await reconcileWorkspaceEdit(api, { revisionID: candidate.revisionID, parentRevision: base.revisionID })).status, "unknown")
  api.objects.set(`workspace/blobs/${laterBlob}`, savedBlob)

  const boundedAPI = memoryApi()
  const boundedBase = await createWorkspace(boundedAPI, [{ path: "base.txt", data: "base" }])
  const siblingAPI = forkApi(boundedAPI)
  const sibling = await applyWorkspaceEdits(siblingAPI, boundedBase.revisionID, [{ path: "candidate.txt", data: "candidate" }])
  const siblingManifestKey = `workspace/revisions/${sibling.revisionID}`
  const siblingManifest = JSON.parse(decoder.decode(siblingAPI.objects.get(siblingManifestKey).data))
  boundedAPI.objects.set(siblingManifestKey, siblingAPI.objects.get(siblingManifestKey))
  for (const file of siblingManifest.files) {
    const key = `workspace/blobs/${file.blob}`
    if (siblingAPI.objects.has(key)) boundedAPI.objects.set(key, siblingAPI.objects.get(key))
  }

  const manifest = JSON.parse(decoder.decode(boundedAPI.objects.get(`workspace/revisions/${boundedBase.revisionID}`).data))
  let previous = boundedBase.revisionID
  for (let index = 0; index < 257; index++) {
    const revisionID = crypto.randomUUID()
    boundedAPI.objects.set(`workspace/revisions/${revisionID}`, {
      data: encoder.encode(JSON.stringify({ ...manifest, revisionID, parentRevision: previous, createdAt: index + 1 })),
      etag: `bound-${index}`,
    })
    previous = revisionID
  }
  const head = await boundedAPI.get(HEAD)
  await boundedAPI.put(HEAD, encoder.encode(JSON.stringify({ schemaVersion: 1, revisionID: previous })), { ifMatch: head.etag })
  const before = boundedAPI.writeCount()
  const bounded = await reconcileWorkspaceEdit(boundedAPI, { revisionID: sibling.revisionID, parentRevision: boundedBase.revisionID })
  assert.equal(bounded.status, "unknown")
  assert.equal(boundedAPI.writeCount(), before)
})
