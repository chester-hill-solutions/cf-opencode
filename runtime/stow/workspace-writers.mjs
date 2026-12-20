import {
  HEAD_KEY, REVISION_PREFIX, WORKSPACE_LIMITS, WRITER_HASH, WRITER_MAX_QUEUE, WRITER_MAX_RECEIPTS, WRITER_UUID,
  decoder, digest, equal, fail, hex, isRecord, jsonBytes, normalizedEdits,
} from "./workspace-format.mjs"
import {
  assertWorkspacePublisher, currentRevision, encodeHead, getHead, isMissingObject, isPrecondition, makeManifest, readManifest,
  readWorkspaceRevision, stageRevision, validateManifest, validateNativePublication, validateWriterState,
  verifiedAncestry, verifyRevisionBlobLengths,
} from "./workspace-core.mjs"

const encoder = new TextEncoder()
const WRITER_FAILURE_PREFIX = "workspace/native-failures/"
const WRITER_CANCEL_INTENT_PREFIX = "workspace/native-cancel-intents/"
const WRITER_CANCEL_DECISION_PREFIX = "workspace/native-cancel-decisions/"
function normalizeWriterRequest(value) {
  if (!isRecord(value) || Object.keys(value).length !== 5 ||
    !WRITER_UUID.test(value.jobID) || !(value.expectedRevision === null || WRITER_UUID.test(value.expectedRevision)) ||
    !WRITER_UUID.test(value.candidateRevisionID) || !WRITER_HASH.test(value.intentSHA256) ||
    !["edit", "check", "native"].includes(value.kind)) fail("writer reservation is invalid")
  return {
    jobID: value.jobID.toLowerCase(),
    expectedRevision: value.expectedRevision?.toLowerCase() ?? null,
    candidateRevisionID: value.candidateRevisionID.toLowerCase(),
    intentSHA256: value.intentSHA256.toLowerCase(),
    kind: value.kind,
  }
}

function sameWriterRequest(left, right) {
  return left.jobID === right.jobID && left.expectedRevision === right.expectedRevision &&
    left.candidateRevisionID === right.candidateRevisionID && left.intentSHA256 === right.intentSHA256 && left.kind === right.kind
}

function writerRequestFields(value) {
  return {
    jobID: value.jobID, expectedRevision: value.expectedRevision,
    candidateRevisionID: value.candidateRevisionID, intentSHA256: value.intentSHA256, kind: value.kind,
  }
}

async function mutateWriterState(api, mutate) {
  for (let attempt = 0; attempt < 128; attempt++) {
    const head = await getHead(api)
    const state = structuredClone(head.writers)
    const decision = await mutate(state, head)
    if (!decision.changed) return { ...decision, head }
    validateWriterState(state)
    const nextHead = encodeHead(api, head.revisionID, state)
    try {
      await api.put(HEAD_KEY, nextHead, { ifMatch: head.etag, contentType: "application/json" })
      return { ...decision, head: { ...head, writers: state } }
    } catch (error) {
      if (isPrecondition(api, error)) continue
      const observed = await getHead(api).catch(() => undefined)
      if (observed && observed.revisionID === head.revisionID && observed.etag !== head.etag &&
        JSON.stringify(observed.writers) === JSON.stringify(state)) {
        return { ...decision, head: observed }
      }
      if (!observed || observed.revisionID !== head.revisionID) throw error
    }
  }
  fail("writer state remained contended")
}

function allocateOwner(state, request) {
  if (!Number.isSafeInteger(state.nextFence + 1)) fail("writer fence exhausted")
  const owner = { ...request, fence: state.nextFence++, stopEvidenceSHA256: null, outputFilesSHA256: null, failureEvidenceSHA256: null }
  state.owner = owner
  return owner
}

/** Persist or recover a FIFO writer reservation. Same IDs must carry identical immutable intent. */
export async function reserveWorkspaceWriter(api, input, { onlyIfIdle = false } = {}) {
  const request = normalizeWriterRequest(input)
  for (let attempt = 0; attempt < 128; attempt++) {
    // This lookup deliberately follows the head read on every CAS attempt.
    // Cancellation is either in this HEAD or archived before its replacement.
    const head = await getHead(api)
    const cancel = request.kind === "native" ? await readNativeCancellation(api, request, head.writers) : undefined
    const completed = head.writers.completed.find(row => row.request.jobID === request.jobID)
    if (completed) {
      if (!sameWriterRequest(completed.request, request)) fail("writer job ID was reused with different intent")
      return { status: completed.result.status, settled: true, result: completed.result }
    }
    if (cancel?.status === "cancelled") return { status: "cancelled", settled: true }
    if (cancel?.status === "pending") return { status: "cancellation_pending" }
    if (cancel?.status === "settled") return await settledNativeReservation(api, request)
    if (request.kind === "native") {
      const failure = await readNativeFailure(api, request)
      if (failure) return { status: "failed", settled: true, result: failure.result }
    }
    const state = structuredClone(head.writers)
    const prior = state.owner?.jobID === request.jobID ? state.owner : null
    if (prior) {
      if (!sameWriterRequest(prior, request)) fail("writer job ID was reused with different intent")
      if (prior.failureEvidenceSHA256) return { status: "failed_pending", owner: prior }
      return { status: "owner", owner: prior, replay: true }
    }
    const queuedIndex = state.queue.findIndex(row => row.jobID === request.jobID)
    if (queuedIndex >= 0) {
      if (!sameWriterRequest(state.queue[queuedIndex], request)) fail("writer job ID was reused with different intent")
      return { status: "queued", queuePosition: queuedIndex + 1 }
    }
    if (state.owner === null && state.queue.length === 0) {
      if (request.kind === "native" && head.revisionID !== request.expectedRevision) {
        return { status: "conflict", headRevision: head.revisionID }
      }
      const owner = allocateOwner(state, request)
      const result = { status: "owner", owner, replay: false }
      const written = await writeWriterReservation(api, head, state, result)
      if (written) return written
      continue
    }
    if (onlyIfIdle) return { status: "busy" }
    if (state.queue.length >= WRITER_MAX_QUEUE) fail("writer queue is full")
    state.queue.push(request)
    const written = await writeWriterReservation(api, head, state, { status: "queued", queuePosition: state.queue.length })
    if (written) return written
  }
  fail("writer state remained contended")
}

async function settledNativeReservation(api, request) {
  const failure = await readNativeFailure(api, request)
  if (failure) return { status: "failed", settled: true, result: failure.result }
  let manifest
  try { manifest = await readManifest(api, request.candidateRevisionID) }
  catch (error) {
    if (isMissingObject(error)) return { status: "settled" }
    throw error
  }
  if (!manifest.nativePublication) return { status: "settled" }
  const proof = validateNativePublication(manifest.nativePublication, manifest)
  if (proof.jobID !== request.jobID || proof.expectedRevision !== request.expectedRevision ||
    proof.candidateRevisionID !== request.candidateRevisionID || proof.intentSHA256 !== request.intentSHA256) {
    fail("settled native writer witness conflicts with its cancellation identity")
  }
  const result = await reconcileWorkspaceEdit(api, {
    revisionID: request.candidateRevisionID, parentRevision: request.expectedRevision,
  })
  if (result.status === "committed" || result.status === "conflict") {
    return { status: result.status, settled: true, result }
  }
  return { status: "settled" }
}

async function writeWriterReservation(api, head, state, result) {
  validateWriterState(state)
  const nextHead = encodeHead(api, head.revisionID, state)
  try {
    await api.put(HEAD_KEY, nextHead, { ifMatch: head.etag, contentType: "application/json" })
    return result
  } catch (error) {
    if (isPrecondition(api, error)) return undefined
    const observed = await getHead(api).catch(() => undefined)
    if (observed && observed.revisionID === head.revisionID && observed.etag !== head.etag &&
      JSON.stringify(observed.writers) === JSON.stringify(state)) return result
    if (!observed || observed.revisionID !== head.revisionID) throw error
    return undefined
  }
}

export async function readWorkspaceWriters(api) {
  const head = await getHead(api)
  return { revisionID: head.revisionID, ...head.writers }
}

function cancelRecord(request, result = undefined) {
  return { schemaVersion: 1, request: writerRequestFields(request), ...(result ? { result } : {}) }
}

async function readCancelObject(api, prefix, request, { withResult = false } = {}) {
  let object
  try { object = await api.get(prefix + request.jobID) }
  catch (error) { if (isMissingObject(error)) return undefined; throw error }
  if (!(object.data instanceof Uint8Array)) fail("native cancellation record lacks bytes")
  let record
  try { record = JSON.parse(decoder.decode(object.data)) } catch { fail("native cancellation record is malformed") }
  const fields = withResult ? ["schemaVersion", "request", "result"] : ["schemaVersion", "request"]
  if (!isRecord(record) || Object.keys(record).length !== fields.length || fields.some(field => !Object.hasOwn(record, field)) ||
    record.schemaVersion !== 1 || !isRecord(record.request)) fail("native cancellation record is invalid")
  const saved = normalizeWriterRequest(record.request)
  if (saved.kind !== "native" || !sameWriterRequest(saved, request)) fail("native cancellation identity changed")
  if (withResult && (!isRecord(record.result) || !["settled", "cancelled"].includes(record.result.status))) {
    fail("native cancellation result is invalid")
  }
  if (!equal(jsonBytes(record), object.data)) fail("native cancellation record is not canonical")
  return record
}

async function persistCancelObject(api, prefix, request, result = undefined) {
  assertWorkspacePublisher(api, (await getHead(api)).writers)
  const record = cancelRecord(request, result)
  const bytes = jsonBytes(record)
  try {
    await api.put(prefix + request.jobID, bytes, { ifNoneMatch: "*", contentType: "application/json" })
    return record
  } catch (error) {
    const existing = await readCancelObject(api, prefix, request, { withResult: result !== undefined }).catch(() => undefined)
    if (existing && equal(jsonBytes(existing), bytes)) return existing
    if (isPrecondition(api, error)) fail("native cancellation record conflicts with prior decision")
    throw error
  }
}

async function readNativeCancellation(api, request, state) {
  if (state.lastCancelled?.jobID === request.jobID) {
    if (!sameWriterRequest(state.lastCancelled, request)) fail("native cancellation identity changed")
    return { status: "cancelled" }
  }
  const decision = await readCancelObject(api, WRITER_CANCEL_DECISION_PREFIX, request, { withResult: true })
  const intent = await readCancelObject(api, WRITER_CANCEL_INTENT_PREFIX, request)
  if (decision && !intent) fail("native cancellation decision lacks its intent barrier")
  if (decision) return { status: decision.result.status }
  return intent ? { status: "pending" } : undefined
}

async function settlePendingCancellation(api, request, decided) {
  if (decided?.status === "pending") {
    await persistCancelObject(api, WRITER_CANCEL_DECISION_PREFIX, request, { status: "settled" })
  }
}

/** Durable cancellation for a coordinator-proven unissued native handoff. */
export async function cancelUnissuedNativeWorkspaceWriter(api, input) {
  const fields = ["jobID", "expectedRevision", "candidateRevisionID", "intentSHA256"]
  if (!isRecord(input) || Object.keys(input).length !== fields.length || fields.some(field => !Object.hasOwn(input, field))) {
    fail("native writer cancellation request is invalid")
  }
  const request = normalizeWriterRequest({ ...input, kind: "native" })
  const head = await getHead(api)
  const decided = await readNativeCancellation(api, request, head.writers)
  const prior = head.writers.completed.find(row => row.request.jobID === request.jobID)
  if (prior) {
    if (!sameWriterRequest(prior.request, request)) fail("writer job ID was reused with different intent")
    if (decided?.status === "cancelled") fail("settled native writer conflicts with cancellation decision")
    await settlePendingCancellation(api, request, decided)
    fail("settled native writer cannot be cancelled")
  }
  if (decided?.status === "settled") fail("settled native writer cannot be cancelled")
  const failure = await readNativeFailure(api, request)
  if (failure) {
    await settlePendingCancellation(api, request, decided)
    fail("settled native writer cannot be cancelled")
  }
  const owner = head.writers.owner?.jobID === request.jobID ? head.writers.owner : null
  if (owner && (!sameWriterRequest(owner, request) || owner.stopEvidenceSHA256 || owner.outputFilesSHA256 || owner.failureEvidenceSHA256)) {
    await settlePendingCancellation(api, request, decided)
    fail("issued or changed native writer cannot be cancelled")
  }
  const queueEntry = head.writers.queue.find(row => row.jobID === request.jobID)
  if (queueEntry && !sameWriterRequest(queueEntry, request)) fail("writer job ID was reused with different intent")
  let candidate
  try { candidate = await readManifest(api, request.candidateRevisionID) }
  catch (error) { if (!isMissingObject(error)) throw error }
  if (candidate) {
    await settlePendingCancellation(api, request, decided)
    fail("native writer candidate already exists and cannot be cancelled")
  }
  if (decided?.status === "cancelled") {
    await drainWorkspaceWriters(api)
    return { status: "cancelled" }
  }

  // Legacy stores retain their original intent-first protocol. For a pinned
  // publisher the removal and its tombstone must win the SAME HEAD comparison:
  // even an in-flight write must not block a successor that won takeover.
  assertWorkspacePublisher(api, head.writers)
  if (!head.writers.publisher) await persistCancelObject(api, WRITER_CANCEL_INTENT_PREFIX, request)
  const outcome = await mutateWriterState(api, async (state, current) => {
    assertWorkspacePublisher(api, state)
    if (state.publisher) {
      const priorDecision = await readNativeCancellation(api, request, state)
      if (priorDecision?.status === "cancelled") return { changed: false, value: priorDecision }
      if (priorDecision?.status === "settled") fail("settled native writer cannot be cancelled")
    }
    const completed = state.completed.find(row => row.request.jobID === request.jobID)
    if (completed) {
      if (!sameWriterRequest(completed.request, request)) fail("writer job ID was reused with different intent")
      return { changed: false, value: { status: "settled", result: completed.result } }
    }
    const active = state.owner?.jobID === request.jobID ? state.owner : null
    if (active && (!sameWriterRequest(active, request) || active.stopEvidenceSHA256 || active.outputFilesSHA256 || active.failureEvidenceSHA256)) {
      return { changed: false, value: { status: "settled" } }
    }
    const index = state.queue.findIndex(row => row.jobID === request.jobID)
    if (index >= 0 && !sameWriterRequest(state.queue[index], request)) fail("writer job ID was reused with different intent")
    if (!Number.isSafeInteger(state.nextFence + 1)) fail("writer fence exhausted")
    state.nextFence++
    if (active) state.owner = null
    if (index >= 0) state.queue.splice(index, 1)
    if (active) promoteQueuedWriter(state, current.revisionID)
    if (state.publisher) {
      // One bounded slot. Archive only an already committed decision before
      // displacing it. A crash mid-archive leaves the HEAD tombstone intact.
      if (state.lastCancelled) {
        await persistCancelObject(api, WRITER_CANCEL_INTENT_PREFIX, state.lastCancelled)
        await persistCancelObject(api, WRITER_CANCEL_DECISION_PREFIX, state.lastCancelled, { status: "cancelled" })
      }
      state.lastCancelled = writerRequestFields(request)
    }
    return { changed: true, value: { status: "cancelled" } }
  })
  if (outcome.value.status !== "cancelled") {
    if (!head.writers.publisher || decided?.status === "pending") {
      await persistCancelObject(api, WRITER_CANCEL_DECISION_PREFIX, request, { status: "settled" })
    }
    fail("settled native writer cannot be cancelled")
  }
  if (!head.writers.publisher) await persistCancelObject(api, WRITER_CANCEL_DECISION_PREFIX, request, { status: "cancelled" })
  await drainWorkspaceWriters(api)
  return { status: "cancelled" }
}

function promoteQueuedWriter(state, revisionID) {
  while (state.queue.length) {
    const next = state.queue.shift()
    if (next.kind === "native" && next.expectedRevision !== revisionID) {
      const stale = { ...writerPublicResult(next, "conflict", revisionID), staleBeforeExecution: true }
      state.completed.push({ request: next, fence: 0, result: stale, stopEvidenceSHA256: null, outputFilesSHA256: null })
      if (state.completed.length > WRITER_MAX_RECEIPTS) state.completed.splice(0, state.completed.length - WRITER_MAX_RECEIPTS)
      continue
    }
    allocateOwner(state, next)
    return
  }
}

function completedWriterResult(state, request) {
  const receipt = state.completed.find(row => row.request.jobID === request.jobID)
  if (!receipt) return undefined
  if (!sameWriterRequest(receipt.request, request)) fail("writer job ID was reused with different intent")
  return receipt.result
}

async function releaseWorkspaceWriter(api, request, fence, result, stopEvidenceSHA256 = null, outputFilesSHA256 = null) {
  return (await mutateWriterState(api, (state, head) => {
    const prior = completedWriterResult(state, request)
    if (prior) return { changed: false, value: prior }
    if (!state.owner || !sameWriterRequest(state.owner, request) || state.owner.fence !== fence) {
      return { changed: false, value: undefined }
    }
    state.completed.push({ request: writerRequestFields(request), fence, result, stopEvidenceSHA256, outputFilesSHA256 })
    if (state.completed.length > WRITER_MAX_RECEIPTS) state.completed.splice(0, state.completed.length - WRITER_MAX_RECEIPTS)
    state.owner = null
    let next = state.queue.shift()
    while (next) {
      if (next.kind === "native" && next.expectedRevision !== head.revisionID) {
        const stale = { ...writerPublicResult(next, "conflict", head.revisionID), staleBeforeExecution: true }
        state.completed.push({ request: next, fence: 0, result: stale, stopEvidenceSHA256: null, outputFilesSHA256: null })
        if (state.completed.length > WRITER_MAX_RECEIPTS) state.completed.splice(0, state.completed.length - WRITER_MAX_RECEIPTS)
        next = state.queue.shift()
        continue
      }
      allocateOwner(state, next)
      break
    }
    return { changed: true, value: result }
  })).value
}

async function editIntentSHA256(edits) {
  const rows = []
  for (const edit of edits) {
    if (edit.delete) rows.push({ path: edit.path, delete: true })
    else rows.push({ path: edit.path, executable: edit.executable ?? null, data: hex(edit.data) })
  }
  rows.sort((left, right) => left.path.localeCompare(right.path))
  return await digest(encoder.encode(JSON.stringify(rows)))
}

async function expectedEditFiles(baseManifest, edits) {
  const files = new Map(baseManifest.files.map(file => [file.path, { ...file }]))
  for (const edit of edits) {
    const prior = files.get(edit.path)
    if (edit.delete) {
      if (!prior) fail(`cannot delete missing file ${edit.path}`)
      files.delete(edit.path)
      continue
    }
    files.set(edit.path, {
      path: edit.path,
      blob: await digest(edit.data),
      size: edit.data.byteLength,
      mode: edit.executable === undefined ? (prior?.mode ?? 0o644) : edit.executable ? 0o755 : 0o644,
    })
  }
  return [...files.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
}

async function stageWriterEdit(api, parentRevision, edits, candidateRevisionID, nativePublication) {
  const baseManifest = await readManifest(api, parentRevision)
  await readWorkspaceRevision(api, parentRevision)
  const files = await expectedEditFiles(baseManifest, edits)
  const validate = manifest => {
    if (manifest.revisionID !== candidateRevisionID || manifest.parentRevision !== parentRevision ||
      manifest.checkSHA256 !== undefined || JSON.stringify(manifest.files) !== JSON.stringify(files) ||
      JSON.stringify(manifest.nativePublication ?? null) !== JSON.stringify(nativePublication ?? null)) {
      fail("candidate revision conflicts with the queued edit intent")
    }
    return { revisionID: candidateRevisionID, parentRevision }
  }
  try { return validate(await readManifest(api, candidateRevisionID)) }
  catch (error) {
    if (!isMissingObject(error)) throw error
  }
  try {
    return await stageRevision(api, parentRevision, baseManifest.files, edits, candidateRevisionID, nativePublication)
  } catch (error) {
    if (!isPrecondition(api, error)) throw error
    return validate(await readManifest(api, candidateRevisionID))
  }
}

/** Inspect a durably recorded candidate without reissuing any writes. */
export async function reconcileWorkspaceEdit(api, { revisionID, parentRevision }) {
  let current
  try { current = await getHead(api) } catch {
    return { status: "unknown", candidateRevision: revisionID, parentRevision, headRevision: "unknown" }
  }
  const head = current.revisionID
  const unknown = { status: "unknown", candidateRevision: revisionID, parentRevision, headRevision: head }
  if (typeof revisionID !== "string" || !WRITER_UUID.test(revisionID) ||
    !(parentRevision === null || typeof parentRevision === "string" && WRITER_UUID.test(parentRevision))) return unknown
  const request = [...(current.writers.owner ? [current.writers.owner] : []), ...current.writers.queue]
    .find(row => row.candidateRevisionID === revisionID)
  if (request) {
    if (request.expectedRevision !== parentRevision) return unknown
    const queuedIndex = current.writers.queue.findIndex(row => row.jobID === request.jobID)
    if (queuedIndex >= 0 || current.writers.owner?.jobID === request.jobID) {
      return {
        status: "queued", candidateRevision: revisionID, parentRevision,
        headRevision: head, queuePosition: queuedIndex >= 0 ? queuedIndex + 1 : 0,
        ...(queuedIndex < 0 ? { active: true } : {}),
      }
    }
  }
  const staleNative = current.writers.completed.find(row => row.request.candidateRevisionID === revisionID &&
    row.request.kind === "native" && row.fence === 0 && row.result.staleBeforeExecution === true)
  if (staleNative) {
    if (staleNative.request.expectedRevision !== parentRevision) return unknown
    return staleNative.result
  }
  const blobLengths = new Map()
  let candidate
  try {
    candidate = await readManifest(api, revisionID)
    if (candidate.parentRevision !== parentRevision) return unknown
    await verifyRevisionBlobLengths(api, candidate, blobLengths)
  } catch {
    return unknown
  }
  const ancestry = await verifiedAncestry(api, head, revisionID, parentRevision, candidate, blobLengths)
  if (ancestry === "candidate") return { status: "committed", revisionID, parentRevision }
  if (ancestry === "parent-behind") return { status: "conflict", candidateRevision: revisionID, parentRevision, headRevision: head }
  return unknown
}

/**
 * Stage edits from expectedHead, then publish only with the exact head ETag
 * captured alongside the parent identity. A stale or racing candidate remains
 * readable by its returned revision id; nothing is cleaned up here.
 */
export async function applyWorkspaceEdits(api, expectedHead, inputEdits, revisionID) {
  if (typeof expectedHead !== "string" || !/^[0-9a-f-]{36}$/i.test(expectedHead)) fail("expectedHead must be a revision id")
  const edits = normalizedEdits(inputEdits) // clone caller bytes before the first await
  const candidateRevisionID = revisionID ?? crypto.randomUUID()
  const intentSHA256 = await editIntentSHA256(edits)
  const candidate = await stageWriterEdit(api, expectedHead, edits, candidateRevisionID)
  const request = normalizeWriterRequest({
    jobID: candidateRevisionID, expectedRevision: expectedHead, candidateRevisionID, intentSHA256, kind: "edit",
  })
  const fast = await fastPublishLightCandidate(api, request, await readManifest(api, candidateRevisionID))
  if (fast) return fast
  const reservation = await reserveWorkspaceWriter(api, request)
  if (reservation.settled) return await reconcileWorkspaceEdit(api, { revisionID: candidate.revisionID, parentRevision: expectedHead })
  if (reservation.status === "queued") {
    const current = await getHead(api)
    return {
      status: "queued", candidateRevision: candidate.revisionID, parentRevision: expectedHead,
      headRevision: current.revisionID, queuePosition: reservation.queuePosition,
    }
  }
  await drainWorkspaceWriters(api)
  const current = await getHead(api)
  const result = completedWriterResult(current.writers, request)
  return result ?? { status: "unknown", candidateRevision: candidate.revisionID, parentRevision: expectedHead, headRevision: current.revisionID }
}

const CHECK_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const CHECK_DIGEST = /^[a-f0-9]{64}$/

function checkPublicationRequest(value) {
  if (!isRecord(value) || Object.keys(value).length !== 3 ||
    Object.keys(value).some(key => !["requestID", "inputRevision", "completionSHA256"].includes(key)) ||
    !CHECK_UUID.test(value.requestID) || !CHECK_UUID.test(value.inputRevision) || value.requestID === value.inputRevision ||
    !CHECK_DIGEST.test(value.completionSHA256)) fail("check publication request is invalid")
  return value
}

function checkResult(status, request, headRevision) {
  return status === "committed"
    ? { status, revisionID: request.requestID, parentRevision: request.inputRevision }
    : {
      status, candidateRevision: request.requestID, parentRevision: request.inputRevision,
      headRevision: headRevision ?? "unknown",
    }
}

function sameManifestFiles(left, right) {
  return JSON.stringify(left.files) === JSON.stringify(right.files)
}

async function existingCheckManifest(api, request) {
  let object
  try { object = await api.get(REVISION_PREFIX + request.requestID) }
  catch (error) {
    if (error?.status === 404 || error?.$metadata?.httpStatusCode === 404 || error?.code === "object_not_found") return undefined
    throw error
  }
  if (!(object.data instanceof Uint8Array)) fail("check candidate manifest lacks bytes")
  return validateManifest(object.data, request.requestID)
}

function validateCheckCandidate(manifest, inputManifest, request) {
  if (manifest.parentRevision !== request.inputRevision || manifest.checkSHA256 !== request.completionSHA256 ||
    !sameManifestFiles(manifest, inputManifest)) fail("existing check candidate conflicts with its publication proof or input")
}

async function persistCheckCandidate(api, inputManifest, request) {
  const files = new Map(inputManifest.files.map(file => [file.path, { ...file }]))
  const manifest = makeManifest(request.requestID, request.inputRevision, files, request.completionSHA256)
  const encoded = jsonBytes(manifest)
  if (encoded.byteLength > WORKSPACE_LIMITS.maxTotalBytes) fail("check result manifest exceeds the byte limit")
  try {
    await api.put(REVISION_PREFIX + request.requestID, encoded, { ifNoneMatch: "*", contentType: "application/json" })
  } catch (error) {
    if (isPrecondition(api, error)) return await existingCheckManifest(api, request)
    const recovered = await existingCheckManifest(api, request).catch(() => undefined)
    if (recovered) return recovered
    throw error
  }
  return await existingCheckManifest(api, request)
}

function writerPublicResult(owner, status, headRevision) {
  if (owner.kind === "check") {
    return status === "committed"
      ? { status, revisionID: owner.candidateRevisionID, parentRevision: owner.expectedRevision }
      : { status, candidateRevision: owner.candidateRevisionID, parentRevision: owner.expectedRevision, headRevision: headRevision ?? "unknown" }
  }
  return status === "committed"
    ? { status, revisionID: owner.candidateRevisionID, parentRevision: owner.expectedRevision }
    : { status, candidateRevision: owner.candidateRevisionID, parentRevision: owner.expectedRevision, headRevision: headRevision ?? "unknown" }
}

async function candidateRelation(api, headRevision, owner, candidate) {
  if (candidate.revisionID !== owner.candidateRevisionID || candidate.parentRevision !== owner.expectedRevision) return "unknown"
  try { await verifyRevisionBlobLengths(api, candidate, new Map()) } catch { return "unknown" }
  return await verifiedAncestry(api, headRevision, owner.candidateRevisionID, owner.expectedRevision, candidate, new Map())
}

async function fastPublishLightCandidate(api, request, candidate) {
  const head = await getHead(api)
  const prior = completedWriterResult(head.writers, request)
  if (prior) return await reconcileWorkspaceEdit(api, { revisionID: request.candidateRevisionID, parentRevision: request.expectedRevision })
  if (head.writers.owner || head.writers.queue.length) return undefined
  const relation = await candidateRelation(api, head.revisionID, request, candidate)
  if (relation === "candidate") return writerPublicResult(request, "committed")
  if (head.revisionID !== request.expectedRevision) {
    if (relation === "parent-behind") return writerPublicResult(request, "conflict", head.revisionID)
    return writerPublicResult(request, "unknown", head.revisionID)
  }
  const state = structuredClone(head.writers)
  const fence = state.nextFence++
  if (!Number.isSafeInteger(state.nextFence)) fail("writer fence exhausted")
  const result = writerPublicResult(request, "committed")
  state.completed.push({ request: writerRequestFields(request), fence, result, stopEvidenceSHA256: null, outputFilesSHA256: null })
  if (state.completed.length > WRITER_MAX_RECEIPTS) state.completed.splice(0, state.completed.length - WRITER_MAX_RECEIPTS)
  validateWriterState(state)
  const nextHead = encodeHead(api, request.candidateRevisionID, state)
  try {
    await api.put(HEAD_KEY, nextHead, { ifMatch: head.etag, contentType: "application/json" })
    return result
  } catch (error) {
    if (isPrecondition(api, error)) return undefined
    const observed = await getHead(api).catch(() => undefined)
    if (!observed) return writerPublicResult(request, "unknown", "unknown")
    const receipt = completedWriterResult(observed.writers, request)
    if (receipt && observed.revisionID === request.candidateRevisionID) return receipt
    if (observed.revisionID === head.revisionID && observed.etag === head.etag) {
      return writerPublicResult(request, "unknown", observed.revisionID)
    }
    return await reconcileWorkspaceEdit(api, { revisionID: request.candidateRevisionID, parentRevision: request.expectedRevision })
  }
}

async function commitOwnedLightCandidate(api, owner, candidate) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const head = await getHead(api)
    if (!head.writers.owner || !sameWriterRequest(head.writers.owner, owner) || head.writers.owner.fence !== owner.fence) {
      const result = completedWriterResult(head.writers, owner)
      return result ?? writerPublicResult(owner, "unknown", head.revisionID)
    }
    const relation = await candidateRelation(api, head.revisionID, owner, candidate)
    if (relation === "candidate") return writerPublicResult(owner, "committed")
    if (head.revisionID !== owner.expectedRevision) {
      if (relation === "parent-behind") return writerPublicResult(owner, "conflict", head.revisionID)
      return writerPublicResult(owner, "unknown", head.revisionID)
    }
    const nextHead = encodeHead(api, owner.candidateRevisionID, head.writers)
    try {
      await api.put(HEAD_KEY, nextHead, { ifMatch: head.etag, contentType: "application/json" })
      return writerPublicResult(owner, "committed")
    } catch (error) {
      if (isPrecondition(api, error)) continue
      const current = await getHead(api).catch(() => undefined)
      if (!current) return writerPublicResult(owner, "unknown", "unknown")
      const proven = await candidateRelation(api, current.revisionID, owner, candidate)
      if (proven === "candidate") return writerPublicResult(owner, "committed")
      if (proven === "parent-behind") return writerPublicResult(owner, "conflict", current.revisionID)
      return writerPublicResult(owner, "unknown", current.revisionID)
    }
  }
  return writerPublicResult(owner, "unknown", await currentRevision(api) ?? "unknown")
}

/** Drain staged light/check candidates in FIFO order. Native owners remain held until trusted publication. */
export async function drainWorkspaceWriters(api, { maxSteps = WRITER_MAX_QUEUE, authorizedCheckIDs = [] } = {}) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > WRITER_MAX_QUEUE) fail("writer drain bound is invalid")
  if (!Array.isArray(authorizedCheckIDs) || authorizedCheckIDs.length > WRITER_MAX_QUEUE ||
    authorizedCheckIDs.some(id => typeof id !== "string" || !WRITER_UUID.test(id))) fail("authorized check list is invalid")
  const authorizedChecks = new Set(authorizedCheckIDs.map(id => id.toLowerCase()))
  const completed = []
  const deferredChecks = []
  for (let step = 0; step < maxSteps; step++) {
    let head
    try { head = await getHead(api) } catch { return { status: "unknown", completed, deferredChecks } }
    const owner = head.writers.owner
    if (!owner) return { status: "idle", completed, deferredChecks }
    if (owner.kind === "native" && owner.stopEvidenceSHA256 === null) return { status: "blocked", owner, completed, deferredChecks }
    if (owner.kind === "check" && owner.expectedRevision === head.revisionID && !authorizedChecks.has(owner.jobID)) {
      await deferWorkspaceCheck(api, owner)
      deferredChecks.push(owner.jobID)
      continue
    }
    let candidate
    try { candidate = await readManifest(api, owner.candidateRevisionID) }
    catch { return { status: "unknown", owner, completed, deferredChecks } }
    if (candidate.parentRevision !== owner.expectedRevision ||
      (owner.kind === "check" ? candidate.checkSHA256 !== owner.intentSHA256 : candidate.checkSHA256 !== undefined)) {
      return { status: "unknown", owner, completed, deferredChecks }
    }
    if (owner.kind === "native" &&
      (!owner.stopEvidenceSHA256 || !owner.outputFilesSHA256 || await digest(jsonBytes(candidate.files)) !== owner.outputFilesSHA256)) {
      return { status: "unknown", owner, completed, deferredChecks }
    }
    if (owner.kind === "native" && JSON.stringify(candidate.nativePublication) !== JSON.stringify(nativePublicationWitness(owner, owner.fence, owner))) {
      return { status: "unknown", owner, completed, deferredChecks }
    }
    const result = await commitOwnedLightCandidate(api, owner, candidate)
    if (result.status !== "committed" && result.status !== "conflict") return { status: "unknown", owner, completed, deferredChecks }
    const receipt = await releaseWorkspaceWriter(api, owner, owner.fence, result, owner.stopEvidenceSHA256, owner.outputFilesSHA256)
    if (!receipt) return { status: "unknown", owner, completed, deferredChecks }
    completed.push(receipt)
  }
  const current = await getHead(api)
  return current.writers.owner
    ? { status: "limit", owner: current.writers.owner, completed, deferredChecks }
    : { status: "idle", completed, deferredChecks }
}

async function deferWorkspaceCheck(api, owner) {
  return await mutateWriterState(api, (state, head) => {
    if (head.revisionID !== owner.expectedRevision || !state.owner || state.owner.jobID !== owner.jobID || state.owner.fence !== owner.fence) {
      return { changed: false }
    }
    state.owner = null
    let next = state.queue.shift()
    while (next) {
      if (next.kind === "native" && next.expectedRevision !== head.revisionID) {
        const stale = { ...writerPublicResult(next, "conflict", head.revisionID), staleBeforeExecution: true }
        state.completed.push({ request: next, fence: 0, result: stale, stopEvidenceSHA256: null, outputFilesSHA256: null })
        if (state.completed.length > WRITER_MAX_RECEIPTS) state.completed.splice(0, state.completed.length - WRITER_MAX_RECEIPTS)
        next = state.queue.shift()
        continue
      }
      allocateOwner(state, next)
      break
    }
    return { changed: true }
  })
}

function validateVerifiedStopEvidence(value, owner) {
  const fields = ["verified", "jobID", "expectedRevision", "candidateRevisionID", "fence", "vmStarted", "qemuStopped", "cleanupConfirmed", "identitySHA256"]
  if (!isRecord(value) || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field)) ||
    value.verified !== true || value.jobID !== owner.jobID || value.expectedRevision !== owner.expectedRevision ||
    value.candidateRevisionID !== owner.candidateRevisionID || value.fence !== owner.fence ||
    value.vmStarted !== true || value.qemuStopped !== true || value.cleanupConfirmed !== true ||
    typeof value.identitySHA256 !== "string" || !WRITER_HASH.test(value.identitySHA256)) {
    fail("native workspace publication lacks verified matching executor stop evidence")
  }
}

async function verifiedStopEvidenceHash(evidence) {
  return await digest(jsonBytes({
    jobID: evidence.jobID, expectedRevision: evidence.expectedRevision,
    candidateRevisionID: evidence.candidateRevisionID, fence: evidence.fence,
    vmStarted: evidence.vmStarted, qemuStopped: evidence.qemuStopped,
    cleanupConfirmed: evidence.cleanupConfirmed, identitySHA256: evidence.identitySHA256,
  }))
}

async function verifiedFailureEvidenceHash(evidence) {
  return await digest(jsonBytes({ outcome: "failed", stopEvidenceSHA256: await verifiedStopEvidenceHash(evidence) }))
}

function failedWriterResult(request, headRevision, identitySHA256) {
  return {
    status: "failed", candidateRevision: request.candidateRevisionID,
    parentRevision: request.expectedRevision, headRevision, identitySHA256,
  }
}

async function readNativeFailure(api, request) {
  let object
  try { object = await api.get(WRITER_FAILURE_PREFIX + request.jobID) }
  catch (error) { if (isMissingObject(error)) return undefined; throw error }
  if (!(object.data instanceof Uint8Array)) fail("native failure record lacks bytes")
  let record
  try { record = JSON.parse(decoder.decode(object.data)) } catch { fail("native failure record is malformed") }
  const recordFields = ["schemaVersion", "request", "fence", "identitySHA256", "stopEvidenceSHA256", "result"]
  const resultFields = ["status", "candidateRevision", "parentRevision", "headRevision", "identitySHA256"]
  if (!isRecord(record) || Object.keys(record).length !== recordFields.length || recordFields.some(key => !Object.hasOwn(record, key)) ||
    record.schemaVersion !== 1 || !isRecord(record.request) || !Number.isSafeInteger(record.fence) || record.fence < 1 ||
    !WRITER_HASH.test(record.identitySHA256) || !WRITER_HASH.test(record.stopEvidenceSHA256) || !isRecord(record.result) ||
    Object.keys(record.result).length !== resultFields.length || resultFields.some(key => !Object.hasOwn(record.result, key)) ||
    record.result.status !== "failed" || record.result.candidateRevision !== record.request.candidateRevisionID ||
    record.result.parentRevision !== record.request.expectedRevision || !WRITER_UUID.test(record.result.headRevision) ||
    record.result.identitySHA256 !== record.identitySHA256) fail("native failure record is invalid")
  const savedRequest = normalizeWriterRequest(record.request)
  if (savedRequest.kind !== "native" || !sameWriterRequest(savedRequest, request)) fail("native failure job ID was reused with different intent")
  if (!equal(jsonBytes(record), object.data)) fail("native failure record is not canonical")
  return record
}

async function persistFailureMarker(api, request, fence, proof) {
  return (await mutateWriterState(api, state => {
    const owner = state.owner
    if (!owner || !sameWriterRequest(owner, request) || owner.fence !== fence || owner.kind !== "native") {
      fail("native workspace writer ownership is stale")
    }
    if (owner.stopEvidenceSHA256 !== null || owner.outputFilesSHA256 !== null) {
      fail("native writer already authorized a publication candidate")
    }
    if (owner.failureEvidenceSHA256) {
      if (owner.failureEvidenceSHA256 !== proof) fail("native failure evidence changed after it was recorded")
      return { changed: false, value: owner }
    }
    owner.failureEvidenceSHA256 = proof
    return { changed: true, value: owner }
  })).value
}

async function persistNativeFailureRecord(api, record) {
  assertWorkspacePublisher(api, (await getHead(api)).writers)
  const bytes = jsonBytes(record)
  try {
    await api.put(WRITER_FAILURE_PREFIX + record.request.jobID, bytes, { ifNoneMatch: "*", contentType: "application/json" })
    return record
  } catch (error) {
    const existing = await readNativeFailure(api, normalizeWriterRequest(record.request)).catch(() => undefined)
    if (existing && equal(jsonBytes(existing), bytes)) return existing
    if (isPrecondition(api, error)) fail("native failure tombstone conflicts with the prior result")
    return undefined
  }
}

async function settleNativeFailure(api, request, fence, record) {
  const current = await getHead(api)
  const prior = completedWriterResult(current.writers, request)
  if (prior) {
    const receipt = current.writers.completed.find(row => row.request.jobID === request.jobID)
    if (prior.status !== "failed" || prior.identitySHA256 !== record.identitySHA256 || receipt?.fence !== fence ||
      receipt.stopEvidenceSHA256 !== record.stopEvidenceSHA256 || receipt.outputFilesSHA256 !== null) {
      fail("native failure receipt conflicts with its durable tombstone")
    }
    return record.result
  }
  const owner = current.writers.owner
  if (!owner || !sameWriterRequest(owner, request) || owner.fence !== fence) return record.result
  if (owner.failureEvidenceSHA256 !== record.stopEvidenceSHA256 || owner.stopEvidenceSHA256 !== null || owner.outputFilesSHA256 !== null) {
    fail("native failure tombstone conflicts with writer ownership")
  }
  const released = await releaseWorkspaceWriter(api, request, fence, record.result, record.stopEvidenceSHA256, null)
  if (!released) return record.result
  await drainWorkspaceWriters(api)
  return record.result
}

/** Settle a durably stopped native job as failed without publishing a revision. */
export async function abortNativeWorkspaceWriter(api, value) {
  const fields = ["jobID", "expectedRevision", "candidateRevisionID", "intentSHA256", "fence", "verifiedStopEvidence", "outcome"]
  if (!isRecord(value) || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field)) || value.outcome !== "failed") {
    fail("native writer failure settlement is invalid")
  }
  const request = normalizeWriterRequest({
    jobID: value.jobID, expectedRevision: value.expectedRevision, candidateRevisionID: value.candidateRevisionID,
    intentSHA256: value.intentSHA256, kind: "native",
  })
  if (!Number.isSafeInteger(value.fence) || value.fence < 1) fail("native workspace writer fence is invalid")
  const current = await getHead(api)
  const owner = current.writers.owner
  if (owner && sameWriterRequest(owner, request) && owner.fence === value.fence) validateVerifiedStopEvidence(value.verifiedStopEvidence, owner)
  else validateVerifiedStopEvidence(value.verifiedStopEvidence, { ...request, fence: value.fence })
  const proof = await verifiedFailureEvidenceHash(value.verifiedStopEvidence)
  const existing = await readNativeFailure(api, request)
  if (existing) {
    if (existing.fence !== value.fence || existing.identitySHA256 !== value.verifiedStopEvidence.identitySHA256 ||
      existing.stopEvidenceSHA256 !== proof) fail("native failure replay evidence changed")
    return await settleNativeFailure(api, request, value.fence, existing)
  }
  if (!owner || !sameWriterRequest(owner, request) || owner.fence !== value.fence) fail("native workspace writer ownership is stale")
  const fencedOwner = await persistFailureMarker(api, request, value.fence, proof)
  const record = {
    schemaVersion: 1, request: writerRequestFields(request), fence: value.fence,
    identitySHA256: value.verifiedStopEvidence.identitySHA256, stopEvidenceSHA256: proof,
    result: failedWriterResult(request, current.revisionID, value.verifiedStopEvidence.identitySHA256),
  }
  if (fencedOwner.failureEvidenceSHA256 !== proof) fail("native failure fence was not persisted")
  const persisted = await persistNativeFailureRecord(api, record)
  if (!persisted) return { status: "unknown", candidateRevision: request.candidateRevisionID, parentRevision: request.expectedRevision, headRevision: await currentRevision(api) ?? "unknown" }
  return await settleNativeFailure(api, request, value.fence, persisted)
}

async function persistVerifiedStopEvidence(api, request, fence, evidence, outputFilesSHA256) {
  const proof = await verifiedStopEvidenceHash(evidence)
  return (await mutateWriterState(api, state => {
    const owner = state.owner
    if (!owner || !sameWriterRequest(owner, request) || owner.fence !== fence || owner.kind !== "native") {
      fail("native workspace writer ownership is stale")
    }
    if (owner.failureEvidenceSHA256) fail("native workspace job is settling as failed")
    if (owner.stopEvidenceSHA256 !== null) {
      if (owner.stopEvidenceSHA256 !== proof || owner.outputFilesSHA256 !== outputFilesSHA256) {
        fail("native workspace output or stop evidence changed after it was recorded")
      }
      return { changed: false, value: owner }
    }
    owner.stopEvidenceSHA256 = proof
    owner.outputFilesSHA256 = outputFilesSHA256
    return { changed: true, value: owner }
  })).value
}

function nativePublicationWitness(request, fence, owner) {
  return {
    schemaVersion: 1,
    jobID: request.jobID,
    expectedRevision: request.expectedRevision,
    candidateRevisionID: request.candidateRevisionID,
    intentSHA256: request.intentSHA256,
    fence,
    stopEvidenceSHA256: owner.stopEvidenceSHA256,
    outputFilesSHA256: owner.outputFilesSHA256,
  }
}

async function validateNativeCandidateWitness(api, request, fence, evidence, edits, manifest) {
  const witness = validateNativePublication(manifest.nativePublication, manifest)
  if (witness.jobID !== request.jobID || witness.expectedRevision !== request.expectedRevision ||
    witness.candidateRevisionID !== request.candidateRevisionID || witness.intentSHA256 !== request.intentSHA256 ||
    witness.fence !== fence) fail("native replay identity differs from its immutable candidate witness")
  validateVerifiedStopEvidence(evidence, { ...request, fence })
  if (await verifiedStopEvidenceHash(evidence) !== witness.stopEvidenceSHA256) fail("native replay stop evidence changed")
  const base = await readManifest(api, request.expectedRevision)
  const outputFiles = await expectedEditFiles(base, edits)
  const outputFilesSHA256 = await digest(jsonBytes(outputFiles))
  if (outputFilesSHA256 !== witness.outputFilesSHA256 || await digest(jsonBytes(manifest.files)) !== witness.outputFilesSHA256) {
    fail("native replay output files differ from the immutable candidate witness")
  }
  await verifyRevisionBlobLengths(api, manifest, new Map())
  return witness
}

async function replayNativeCandidate(api, request, fence, edits, evidence, manifest, receipt) {
  const witness = await validateNativeCandidateWitness(api, request, fence, evidence, edits, manifest)
  if (receipt && (receipt.fence !== witness.fence || receipt.stopEvidenceSHA256 !== witness.stopEvidenceSHA256 ||
    receipt.outputFilesSHA256 !== witness.outputFilesSHA256)) fail("native receipt conflicts with its immutable candidate witness")
  const current = await getHead(api)
  const owner = current.writers.owner
  if (owner && sameWriterRequest(owner, request) && owner.kind === "native" && owner.fence === fence) {
    if (owner.failureEvidenceSHA256 || owner.stopEvidenceSHA256 !== witness.stopEvidenceSHA256 ||
      owner.outputFilesSHA256 !== witness.outputFilesSHA256) fail("active native owner conflicts with its immutable candidate witness")
    const result = await commitOwnedLightCandidate(api, owner, manifest)
    if (result.status !== "committed" && result.status !== "conflict") return result
    const released = await releaseWorkspaceWriter(api, request, fence, result, witness.stopEvidenceSHA256, witness.outputFilesSHA256)
    if (!released) return {
      status: "unknown", candidateRevision: request.candidateRevisionID,
      parentRevision: request.expectedRevision, headRevision: await currentRevision(api) ?? "unknown",
    }
    await drainWorkspaceWriters(api)
    return released
  }
  return await reconcileWorkspaceEdit(api, { revisionID: request.candidateRevisionID, parentRevision: request.expectedRevision })
}

/** Reserve a native job's FIFO slot before execution; this call has no execution authority. */
export async function reserveNativeWorkspaceWriter(api, { jobID, expectedRevision, candidateRevisionID, intentSHA256 }) {
  return await reserveWorkspaceWriter(api, {
    jobID, expectedRevision, candidateRevisionID, intentSHA256, kind: "native",
  })
}

export async function tryReserveNativeWorkspaceWriter(api, { jobID, expectedRevision, candidateRevisionID, intentSHA256 }) {
  return reserveWorkspaceWriter(api, { jobID, expectedRevision, candidateRevisionID, intentSHA256, kind: "native" }, { onlyIfIdle: true })
}

/** Distinguish an untouched writer slot, an accepted irreversible decision and a settled receipt.
 * This inspection cannot advance the head, allocate a writer or release a fence. */
export async function inspectNativeWorkspaceWriter(api, input) {
  const { jobID, expectedRevision, candidateRevisionID, intentSHA256, fence, verifiedStopEvidence } = input
  const request = normalizeWriterRequest({ jobID, expectedRevision, candidateRevisionID, intentSHA256, kind: "native" })
  if (!Number.isSafeInteger(fence) || fence < 1) fail("invalid native inspection fence")
  validateVerifiedStopEvidence(verifiedStopEvidence, { ...request, fence })
  const head = await getHead(api)
  const owner = head.writers.owner
  const active = owner?.jobID === jobID
  if (active && (!sameWriterRequest(owner, request) || fence !== owner.fence)) fail("native inspection ownership changed")
  const stopHash = await verifiedStopEvidenceHash(verifiedStopEvidence)
  const failureHash = await verifiedFailureEvidenceHash(verifiedStopEvidence)
  if (active) {
    if (owner.failureEvidenceSHA256 === failureHash) return { status: "discarding" }
    if (owner.stopEvidenceSHA256 === stopHash && owner.outputFilesSHA256) return { status: "publishing" }
    if (owner.stopEvidenceSHA256 || owner.failureEvidenceSHA256 || owner.outputFilesSHA256) fail("native inspection evidence changed")
    return { status: "stopped" }
  }
  const failure = await readNativeFailure(api, request)
  if (failure) {
    if (fence !== failure.fence || failure.stopEvidenceSHA256 !== failureHash ||
      failure.identitySHA256 !== verifiedStopEvidence.identitySHA256) fail("native inspection failure identity changed")
    return failure.result
  }
  let manifest
  try { manifest = await readManifest(api, candidateRevisionID) }
  catch (error) { if (isMissingObject(error)) return { status: "unknown" }; throw error }
  const witness = validateNativePublication(manifest.nativePublication, manifest)
  if (witness.jobID !== jobID || witness.intentSHA256 !== intentSHA256 || witness.fence !== fence ||
    witness.expectedRevision !== expectedRevision || witness.stopEvidenceSHA256 !== stopHash) fail("native inspection candidate identity changed")
  return reconcileWorkspaceEdit(api, { revisionID: candidateRevisionID, parentRevision: expectedRevision })
}

/** Publish executor-supplied edits only after trusted code verifies matching stop evidence. */
export async function publishWorkspaceEditsWithWriter(api, value) {
  if (!isRecord(value)) fail("native workspace publication is invalid")
  const { jobID, expectedRevision, candidateRevisionID, intentSHA256, fence, edits, verifiedStopEvidence } = value
  const request = normalizeWriterRequest({ jobID, expectedRevision, candidateRevisionID, intentSHA256, kind: "native" })
  if (!Number.isSafeInteger(fence) || fence < 1) fail("native workspace writer fence is invalid")
  const failure = await readNativeFailure(api, request)
  if (failure) fail("native workspace job already settled as failed")
  const current = await getHead(api)
  const receipt = current.writers.completed.find(row => row.request.jobID === request.jobID)
  let existingManifest
  try { existingManifest = await readManifest(api, request.candidateRevisionID) }
  catch (error) { if (!isMissingObject(error)) throw error }
  const replayEdits = normalizedEdits(edits, { allowEmpty: true })
  if (receipt || existingManifest?.nativePublication) {
    if (receipt && (!sameWriterRequest(receipt.request, request) || receipt.fence !== fence ||
      !receipt.stopEvidenceSHA256 || !receipt.outputFilesSHA256)) fail("native replay identity differs from its settled writer receipt")
    if (!existingManifest) fail("settled native candidate is missing its immutable publication witness")
    return await replayNativeCandidate(api, request, fence, replayEdits, verifiedStopEvidence, existingManifest, receipt)
  }
  const owner = current.writers.owner
  if (!owner || !sameWriterRequest(owner, request) || owner.fence !== fence) fail("native workspace writer ownership is stale")
  if (owner.failureEvidenceSHA256) fail("native workspace job is settling as failed")
  validateVerifiedStopEvidence(verifiedStopEvidence, owner)
  const normalized = replayEdits
  const baseManifest = await readManifest(api, request.expectedRevision)
  await readWorkspaceRevision(api, request.expectedRevision)
  const expectedFiles = await expectedEditFiles(baseManifest, normalized)
  const outputFilesSHA256 = await digest(jsonBytes(expectedFiles))
  const authorizedOwner = await persistVerifiedStopEvidence(api, request, fence, verifiedStopEvidence, outputFilesSHA256)
  const witness = nativePublicationWitness(request, fence, authorizedOwner)
  const candidate = await stageWriterEdit(api, request.expectedRevision, normalized, request.candidateRevisionID, witness)
  const manifest = await readManifest(api, candidate.revisionID)
  const result = await commitOwnedLightCandidate(api, authorizedOwner, manifest)
  if (result.status !== "committed" && result.status !== "conflict") return result
  const released = await releaseWorkspaceWriter(api, request, fence, result, authorizedOwner.stopEvidenceSHA256, authorizedOwner.outputFilesSHA256)
  if (!released) return { status: "unknown", candidateRevision: request.candidateRevisionID, parentRevision: request.expectedRevision, headRevision: await currentRevision(api) ?? "unknown" }
  await drainWorkspaceWriters(api)
  return released
}

/** Publish only a verified check result, as an immutable same-content child of its input revision. */
export async function publishWorkspaceCheck(api, value) {
  const request = checkPublicationRequest(value)
  const inputManifest = await readManifest(api, request.inputRevision)
  await readWorkspaceRevision(api, request.inputRevision)

  let candidate = await existingCheckManifest(api, request)
  if (candidate) validateCheckCandidate(candidate, inputManifest, request)
  else {
    candidate = await persistCheckCandidate(api, inputManifest, request)
    if (!candidate) return checkResult("unknown", request, await currentRevision(api) ?? "unknown")
    validateCheckCandidate(candidate, inputManifest, request)
  }
  await readWorkspaceRevision(api, request.requestID)
  const writerRequest = normalizeWriterRequest({
    jobID: request.requestID, expectedRevision: request.inputRevision, candidateRevisionID: request.requestID,
    intentSHA256: request.completionSHA256, kind: "check",
  })
  const fast = await fastPublishLightCandidate(api, writerRequest, candidate)
  if (fast) return fast
  let current = await getHead(api)
  if (current.writers.owner?.jobID === writerRequest.jobID) {
    if (!sameWriterRequest(current.writers.owner, writerRequest)) fail("check request ID was reused with different intent")
    await drainWorkspaceWriters(api, { authorizedCheckIDs: [request.requestID] })
    current = await getHead(api)
    return completedWriterResult(current.writers, writerRequest) ?? await reconcileWorkspaceEdit(api, {
      revisionID: request.requestID, parentRevision: request.inputRevision,
    })
  }
  const queued = current.writers.queue.find(entry => entry.jobID === writerRequest.jobID)
  if (queued) {
    if (!sameWriterRequest(queued, writerRequest)) fail("check request ID was reused with different intent")
    await withdrawQueuedWorkspaceCheck(api, writerRequest)
    current = await getHead(api)
  }
  if (current.writers.owner || current.writers.queue.length) return checkResult("queued", request, current.revisionID)
  const retriedFast = await fastPublishLightCandidate(api, writerRequest, candidate)
  if (retriedFast) return retriedFast
  current = await getHead(api)
  if (current.writers.owner || current.writers.queue.length) return checkResult("queued", request, current.revisionID)
  return checkResult("unknown", request, current.revisionID)
}

async function withdrawQueuedWorkspaceCheck(api, request) {
  return await mutateWriterState(api, state => {
    const index = state.queue.findIndex(entry => entry.jobID === request.jobID)
    if (index < 0) return { changed: false }
    if (!sameWriterRequest(state.queue[index], request)) fail("check request ID was reused with different intent")
    state.queue.splice(index, 1)
    return { changed: true }
  })
}
