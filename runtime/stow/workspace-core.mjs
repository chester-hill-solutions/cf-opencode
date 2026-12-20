// A small immutable workspace over the fixture's object API: get(key) returns
// {data, etag}; put(key, bytes, {ifNoneMatch, ifMatch, contentType}) is conditional.
import {
  BLOB_PREFIX, HEAD_KEY, REVISION_PREFIX, WORKSPACE_LIMITS, WORKSPACE_VERSION,
  WRITER_HASH, WRITER_MAX_QUEUE, WRITER_MAX_RECEIPTS, WRITER_UUID, WRITER_VERSION,
  copy, decoder, digest, equal, fail, isRecord, jsonBytes, normalizedEdits, pathValue, validateFileTree,
} from "./workspace-format.mjs"

function emptyWriterState() { return { schemaVersion: WRITER_VERSION, nextFence: 1, owner: null, queue: [], completed: [] } }

function validWriterEntry(value, { owner = false } = {}) {
  if (!isRecord(value)) return false
  const keys = ["jobID", "expectedRevision", "candidateRevisionID", "intentSHA256", "kind", ...(owner ? ["fence", "stopEvidenceSHA256", "outputFilesSHA256"] : [])]
  const hasFailureProof = owner && Object.hasOwn(value, "failureEvidenceSHA256")
  return Object.keys(value).length === keys.length + Number(hasFailureProof) && keys.every(key => Object.hasOwn(value, key)) &&
    (!hasFailureProof || value.failureEvidenceSHA256 === null || WRITER_HASH.test(value.failureEvidenceSHA256)) &&
    WRITER_UUID.test(value.jobID) && (value.expectedRevision === null || WRITER_UUID.test(value.expectedRevision)) &&
    WRITER_UUID.test(value.candidateRevisionID) && WRITER_HASH.test(value.intentSHA256) &&
    ["edit", "check", "native"].includes(value.kind) && (!owner || Number.isSafeInteger(value.fence) && value.fence > 0 &&
      (value.stopEvidenceSHA256 === null || WRITER_HASH.test(value.stopEvidenceSHA256)) &&
      (value.outputFilesSHA256 === null || WRITER_HASH.test(value.outputFilesSHA256)) &&
      (!value.failureEvidenceSHA256 || value.stopEvidenceSHA256 === null && value.outputFilesSHA256 === null))
}

function validateNativePublication(value, manifest) {
  const fields = ["schemaVersion", "jobID", "expectedRevision", "candidateRevisionID", "intentSHA256", "fence", "stopEvidenceSHA256", "outputFilesSHA256"]
  if (!isRecord(value) || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field)) ||
    value.schemaVersion !== 1 || !WRITER_UUID.test(value.jobID) || !WRITER_UUID.test(value.expectedRevision) ||
    !WRITER_UUID.test(value.candidateRevisionID) || !WRITER_HASH.test(value.intentSHA256) ||
    !Number.isSafeInteger(value.fence) || value.fence < 1 || !WRITER_HASH.test(value.stopEvidenceSHA256) ||
    !WRITER_HASH.test(value.outputFilesSHA256) || value.expectedRevision !== manifest.parentRevision ||
    value.candidateRevisionID !== manifest.revisionID) fail("native publication witness is invalid")
  return value
}

function validateWriterState(value) {
  const pinned = isRecord(value) && Object.hasOwn(value, "publisher")
  const cancelled = pinned && Object.hasOwn(value, "lastCancelled")
  if (!isRecord(value) || Object.keys(value).length !== 5 + Number(pinned) + Number(cancelled) ||
    (pinned && !validPublisher(value.publisher)) ||
    (cancelled && (!validWriterEntry(value.lastCancelled) || value.lastCancelled.kind !== "native")) ||
    value.schemaVersion !== WRITER_VERSION ||
    !Number.isSafeInteger(value.nextFence) || value.nextFence < 1 ||
    !(value.owner === null || validWriterEntry(value.owner, { owner: true })) ||
    !Array.isArray(value.queue) || value.queue.length > WRITER_MAX_QUEUE || value.queue.some(entry => !validWriterEntry(entry)) ||
    !Array.isArray(value.completed) || value.completed.length > WRITER_MAX_RECEIPTS) fail("writer queue record is invalid")
  const seen = new Set(cancelled ? [value.lastCancelled.jobID] : [])
  for (const entry of [...(value.owner ? [value.owner] : []), ...value.queue]) {
    if (seen.has(entry.jobID)) fail("writer queue contains duplicate job IDs")
    seen.add(entry.jobID)
  }
  for (const receipt of value.completed) {
    if (!isRecord(receipt) || Object.keys(receipt).length !== 5 || !validWriterEntry(receipt.request) ||
      !Number.isSafeInteger(receipt.fence) || receipt.fence < 0 || !isRecord(receipt.result) ||
      !["committed", "conflict", "failed"].includes(receipt.result.status) ||
      !(receipt.stopEvidenceSHA256 === null || WRITER_HASH.test(receipt.stopEvidenceSHA256)) ||
      !(receipt.outputFilesSHA256 === null || WRITER_HASH.test(receipt.outputFilesSHA256)) ||
      (receipt.fence === 0 && !(receipt.request.kind === "native" && receipt.result.staleBeforeExecution === true &&
        receipt.stopEvidenceSHA256 === null && receipt.outputFilesSHA256 === null)) ||
      (receipt.result.status === "failed" && !(receipt.request.kind === "native" && receipt.fence > 0 &&
        WRITER_HASH.test(receipt.result.identitySHA256) && receipt.stopEvidenceSHA256 !== null && receipt.outputFilesSHA256 === null))) {
      fail(`writer completion record is invalid: ${JSON.stringify(receipt)}`)
    }
  }
  return value
}

// Only the trusted host with the raw object client may transfer ownership.
// A writer handle never adopts a newer publisher by rereading HEAD on retry.
const publishers = new WeakMap()

function validPublisher(value) {
  return isRecord(value) && Object.keys(value).length === 2 &&
    Number.isSafeInteger(value.epoch) && value.epoch > 0 &&
    typeof value.nonce === "string" && WRITER_UUID.test(value.nonce)
}

function samePublisher(a, b) {
  return a?.epoch === b?.epoch && a?.nonce === b?.nonce
}

export function assertWorkspacePublisher(api, writers) {
  if (!samePublisher(publishers.get(api), writers.publisher)) fail("workspace publisher is stale")
}

function encodeHead(api, revisionID, writers) {
  assertWorkspacePublisher(api, writers)
  return jsonBytes({ schemaVersion: WORKSPACE_VERSION, revisionID, writers })
}

/** Call once under exclusive host authority, before admitting writes.
 * Never retry a contested takeover against a freshly observed ETag. */
export async function acquireWorkspacePublisher(api) {
  if (publishers.has(api)) fail("publisher handles cannot transfer ownership")
  let head
  try { head = await getHead(api) }
  catch (error) { if (!isMissingObject(error)) throw error }
  const publisher = { epoch: (head?.writers.publisher?.epoch ?? 0) + 1, nonce: crypto.randomUUID() }
  if (!validPublisher(publisher)) fail("workspace publisher epoch exhausted")
  const handle = {
    get: key => api.get(key),
    put: (key, data, options) => {
      if (key === HEAD_KEY && (!(options?.ifMatch || options?.ifNoneMatch === "*") ||
        !samePublisher(validateHead(data).writers.publisher, publisher))) {
        fail("invalid publisher write")
      }
      return api.put(key, data, options)
    },
    precondition: error => isPrecondition(api, error),
  }
  publishers.set(handle, publisher)
  if (!head) return handle
  // Preserve pending reservations for inspection and recovery; takeover never releases them.
  const data = encodeHead(handle, head.revisionID, { ...head.writers, publisher })
  try {
    await api.put(HEAD_KEY, data, { ifMatch: head.etag, contentType: "application/json" })
  } catch (error) {
    if (isPrecondition(api, error)) fail("workspace changed during publisher takeover")
    // Lost ACK: require the exact proposed bytes, never issue a second PUT.
    const observed = await api.get(HEAD_KEY)
    if (!equal(observed.data, data) || !observed.etag || observed.etag === head.etag) throw error
  }
  return handle
}

function decodeJSON(value) {
  try { return JSON.parse(decoder.decode(value)) } catch { fail("stored JSON is malformed") }
}

function validateHead(value) {
  const head = decodeJSON(value)
  const hasWriters = isRecord(head) && Object.hasOwn(head, "writers")
  if (!isRecord(head) || Object.keys(head).length !== (hasWriters ? 3 : 2) || head.schemaVersion !== WORKSPACE_VERSION ||
    typeof head.revisionID !== "string" || !/^[0-9a-f-]{36}$/i.test(head.revisionID)) {
    fail("head record is invalid or unsupported")
  }
  if (hasWriters) validateWriterState(head.writers)
  return { revisionID: head.revisionID, writers: hasWriters ? head.writers : emptyWriterState() }
}

function validateManifest(value, expectedRevision) {
  const manifest = decodeJSON(value)
  const hasCheckSHA256 = isRecord(manifest) && Object.hasOwn(manifest, "checkSHA256")
  const hasNativePublication = isRecord(manifest) && Object.hasOwn(manifest, "nativePublication")
  if (!isRecord(manifest) || Object.keys(manifest).length !== 5 + Number(hasCheckSHA256) + Number(hasNativePublication) ||
    manifest.schemaVersion !== WORKSPACE_VERSION || manifest.revisionID !== expectedRevision ||
    !(manifest.parentRevision === null || typeof manifest.parentRevision === "string" && /^[0-9a-f-]{36}$/i.test(manifest.parentRevision)) ||
    !Number.isSafeInteger(manifest.createdAt) || manifest.createdAt < 0 || !Array.isArray(manifest.files) ||
    manifest.files.length > WORKSPACE_LIMITS.maxFiles ||
    (hasCheckSHA256 && (typeof manifest.checkSHA256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.checkSHA256)))) {
    fail("revision manifest is invalid or unsupported")
  }
  if (hasCheckSHA256 && hasNativePublication) fail("revision cannot carry both check and native publication proofs")
  if (hasNativePublication) validateNativePublication(manifest.nativePublication, manifest)
  const seen = new Set()
  let total = 0
  let previous = ""
  for (const file of manifest.files) {
    if (!isRecord(file) || Object.keys(file).length !== 4 || typeof file.path !== "string" ||
      typeof file.blob !== "string" || !/^[a-f0-9]{64}$/.test(file.blob) ||
      !Number.isSafeInteger(file.size) || file.size < 0 || file.size > WORKSPACE_LIMITS.maxFileBytes ||
      (file.mode !== 0o644 && file.mode !== 0o755)) fail("revision file record is invalid")
    const path = pathValue(file.path)
    if (path !== file.path || path <= previous || seen.has(path.toLowerCase())) fail("revision paths are unsorted or aliased")
    previous = path
    seen.add(path.toLowerCase())
    total += file.size
    if (total > WORKSPACE_LIMITS.maxTotalBytes) fail("revision exceeds the total byte limit")
  }
  validateFileTree(manifest.files.map(file => file.path))
  return manifest
}

async function getHead(api) {
  const object = await api.get(HEAD_KEY)
  if (!(object.data instanceof Uint8Array) || typeof object.etag !== "string" || object.etag.length === 0) {
    fail("head response lacks bytes or an ETag")
  }
  return { ...validateHead(object.data), etag: object.etag }
}

/** Return the validated current revision identity without exposing the ETag. */
export async function readWorkspaceHead(api) {
  const { revisionID } = await getHead(api)
  return { revisionID }
}

async function readManifest(api, revisionID) {
  if (typeof revisionID !== "string" || !/^[0-9a-f-]{36}$/i.test(revisionID)) fail("revision id is invalid")
  const object = await api.get(REVISION_PREFIX + revisionID)
  if (!(object.data instanceof Uint8Array)) fail("revision response lacks bytes")
  return validateManifest(object.data, revisionID)
}

async function readEntry(api, revisionID, entry) {
  const object = await api.get(BLOB_PREFIX + entry.blob)
  if (!(object.data instanceof Uint8Array)) fail(`file data is missing for ${entry.path}`)
  const data = copy(object.data)
  if (data.byteLength !== entry.size || await digest(data) !== entry.blob) fail(`file data failed integrity verification for ${entry.path}`)
  return { path: entry.path, data, executable: entry.mode === 0o755, mode: entry.mode }
}

async function verifyNativePublicationContent(manifest) {
  if (manifest.nativePublication && await digest(jsonBytes(manifest.files)) !== manifest.nativePublication.outputFilesSHA256) {
    fail("native publication witness does not match the immutable result files")
  }
}

/** Read and verify every file at an immutable named revision. */
export async function readWorkspaceRevision(api, revisionID) {
  const manifest = await readManifest(api, revisionID)
  await verifyNativePublicationContent(manifest)
  const files = []
  for (const entry of manifest.files) files.push(await readEntry(api, revisionID, entry))
  return { revisionID, parentRevision: manifest.parentRevision, createdAt: manifest.createdAt,
    ...(manifest.checkSHA256 ? { checkSHA256: manifest.checkSHA256 } : {}), files }
}

async function workspaceRevisionKeySet(api, revisionID, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) fail("backup ancestry limit is invalid")
  const revisions = []
  const keys = new Set([HEAD_KEY])
  const seen = new Set()
  let cursor = revisionID
  while (cursor !== null) {
    if (seen.has(cursor)) fail("revision ancestry contains a cycle")
    if (revisions.length >= limit) fail("revision ancestry exceeds the backup limit")
    seen.add(cursor)
    const revision = await readWorkspaceRevision(api, cursor)
    revisions.push(cursor)
    keys.add(REVISION_PREFIX + cursor)
    for (const file of revision.files) keys.add(BLOB_PREFIX + await digest(file.data))
    cursor = revision.parentRevision
  }
  return { revisionID, revisions, keys: [...keys].sort() }
}

async function validateCommittedRevision(api, revisionID, limit) {
  const liveHead = await getHead(api)
  const seen = new Set()
  const blobLengths = new Map()
  let cursor = liveHead.revisionID
  for (let step = 0; step < limit; step++) {
    if (seen.has(cursor)) fail("live committed ancestry contains a cycle")
    seen.add(cursor)
    let revision
    try {
      revision = await readManifest(api, cursor)
      await verifyRevisionBlobLengths(api, revision, blobLengths)
    } catch {
      fail("live committed ancestry is incomplete or corrupt")
    }
    if (cursor === revisionID) return
    if (revision.parentRevision === null) break
    cursor = revision.parentRevision
  }
  fail("selected revision is not reachable from the live committed head")
}

/** Return verified immutable keys only for a revision reachable from the committed head. */
export async function workspaceBackupKeySet(api, revisionID, limit = 256) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) fail("backup ancestry limit is invalid")
  await validateCommittedRevision(api, revisionID, limit)
  return await workspaceRevisionKeySet(api, revisionID, limit)
}

/** Validate the private staged restore before its head is exposed. */
export async function workspaceRestoreKeySet(api, revisionID, limit = 256) {
  return await workspaceRevisionKeySet(api, revisionID, limit)
}

/** Read one file at a named immutable revision, independent of the current head. */
export async function readWorkspaceFile(api, revisionID, path) {
  const canonical = pathValue(path)
  const manifest = await readManifest(api, revisionID)
  await verifyNativePublicationContent(manifest)
  const entry = manifest.files.find(file => file.path === canonical)
  if (!entry) return undefined
  return await readEntry(api, revisionID, entry)
}

function makeManifest(revisionID, parentRevision, files, checkSHA256, nativePublication) {
  const ordered = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  validateFileTree(ordered.map(file => file.path))
  let total = 0
  for (const file of ordered) {
    total += file.size
    if (total > WORKSPACE_LIMITS.maxTotalBytes) fail("revision exceeds the total byte limit")
  }
  if (ordered.length > WORKSPACE_LIMITS.maxFiles) fail("revision exceeds the file count limit")
  return {
    schemaVersion: WORKSPACE_VERSION,
    revisionID,
    parentRevision,
    createdAt: Date.now(),
    files: ordered,
    ...(checkSHA256 === undefined ? {} : { checkSHA256 }),
    ...(nativePublication === undefined ? {} : { nativePublication }),
  }
}

async function storeBlob(api, data) {
  const hash = await digest(data)
  const key = BLOB_PREFIX + hash
  try {
    await api.put(key, data, { ifNoneMatch: "*", contentType: "application/octet-stream" })
  } catch (error) {
    if (!isPrecondition(api, error)) throw error
    const existing = await api.get(key)
    if (!(existing.data instanceof Uint8Array) || !equal(existing.data, data) || await digest(existing.data) !== hash) {
      fail("immutable blob key contains different bytes")
    }
  }
  const stored = await api.get(key)
  if (!(stored.data instanceof Uint8Array) || !equal(stored.data, data) || await digest(stored.data) !== hash) {
    fail("stored blob failed verification")
  }
  return hash
}

async function stageRevision(api, parentRevision, startingFiles, edits, revisionID = crypto.randomUUID(), nativePublication) {
  if (typeof revisionID !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(revisionID)) fail("invalid candidate revision id")
  const files = new Map(startingFiles.map(file => [file.path, { ...file }]))
  const folded = new Map([...files.keys()].map(path => [path.toLowerCase(), path]))
  const pendingBlobs = []
  for (const edit of edits) {
    const alias = folded.get(edit.path.toLowerCase())
    if (alias && alias !== edit.path) fail("path would alias an existing file on a case-insensitive host")
    const prior = files.get(edit.path)
    if (edit.delete) {
      if (!prior) fail(`cannot delete missing file ${edit.path}`)
      files.delete(edit.path)
      folded.delete(edit.path.toLowerCase())
      continue
    }
    const data = copy(edit.data)
    const blob = await digest(data)
    pendingBlobs.push({ blob, data })
    files.set(edit.path, {
      path: edit.path,
      blob,
      size: data.byteLength,
      mode: edit.executable === undefined ? (prior?.mode ?? 0o644) : edit.executable ? 0o755 : 0o644,
    })
    folded.set(edit.path.toLowerCase(), edit.path)
  }
  const manifest = makeManifest(revisionID, parentRevision, files, undefined, nativePublication)
  const bytes = jsonBytes(manifest)
  if (bytes.byteLength > WORKSPACE_LIMITS.maxTotalBytes) fail("revision manifest exceeds the byte limit")
  // Enforce count/aggregate/path limits before any immutable object is written.
  for (const item of pendingBlobs) await storeBlob(api, item.data)
  await api.put(REVISION_PREFIX + revisionID, bytes, { ifNoneMatch: "*", contentType: "application/json" })
  // Read back the manifest and all referenced blobs before allowing publication.
  await readWorkspaceRevision(api, revisionID)
  return { revisionID, parentRevision }
}

function isPrecondition(api, error) {
  return api.precondition?.(error) === true || error?.status === 412 || error?.$metadata?.httpStatusCode === 412 || error?.code === "precondition_failed"
}

function isMissingObject(error) {
  return error?.status === 404 || error?.$metadata?.httpStatusCode === 404 ||
    error?.code === "object_not_found" || error?.code === "not_found" || error?.Code === "NoSuchKey" ||
    typeof error?.message === "string" && /^not found:/i.test(error.message)
}

async function currentRevision(api) {
  try { return (await getHead(api)).revisionID } catch { return undefined }
}

async function verifyRevisionBlobLengths(api, manifest, blobLengths) {
  await verifyNativePublicationContent(manifest)
  for (const file of manifest.files) {
    const knownLength = blobLengths.get(file.blob)
    if (knownLength !== undefined) {
      if (knownLength !== file.size) fail(`file data failed integrity verification for ${file.path}`)
      continue
    }
    const object = await api.get(BLOB_PREFIX + file.blob)
    if (!(object.data instanceof Uint8Array) || object.data.byteLength !== file.size || await digest(object.data) !== file.blob) {
      fail(`file data failed integrity verification for ${file.path}`)
    }
    blobLengths.set(file.blob, file.size)
  }
}

async function verifiedAncestry(api, headRevision, candidateRevision, parentRevision, candidateManifest, blobLengths, limit = 256) {
  const seen = new Set()
  let cursor = headRevision
  for (let step = 0; step < limit; step++) {
    if (seen.has(cursor)) return "unknown"
    seen.add(cursor)
    let revision
    try {
      revision = cursor === candidateRevision ? candidateManifest : await readManifest(api, cursor)
      await verifyRevisionBlobLengths(api, revision, blobLengths)
    } catch { return "unknown" }
    if (cursor === candidateRevision) return "candidate"
    if (cursor === parentRevision) return cursor === headRevision ? "parent-head" : "parent-behind"
    if (revision.parentRevision === null) return "root"
    cursor = revision.parentRevision
  }
  return "unknown"
}

async function publish(api, candidate, condition) {
  const publisher = publishers.get(api)
  const head = publisher
    ? encodeHead(api, candidate.revisionID, { ...emptyWriterState(), publisher })
    : jsonBytes({ schemaVersion: WORKSPACE_VERSION, revisionID: candidate.revisionID })
  try {
    await api.put(HEAD_KEY, head, { ...condition, contentType: "application/json" })
    return { status: "committed", ...candidate }
  } catch (error) {
    if (!isPrecondition(api, error)) {
      let current
      try { current = await getHead(api) } catch {
        return { status: "unknown", candidateRevision: candidate.revisionID, parentRevision: candidate.parentRevision, headRevision: "unknown" }
      }
      let manifest
      try { manifest = await readManifest(api, candidate.revisionID) }
      catch {
        return { status: "unknown", candidateRevision: candidate.revisionID, parentRevision: candidate.parentRevision, headRevision: current.revisionID }
      }
      const relation = await verifiedAncestry(api, current.revisionID, candidate.revisionID, null, manifest, new Map())
      if (relation === "candidate") return { status: "committed", ...candidate }
      return { status: "unknown", candidateRevision: candidate.revisionID, parentRevision: candidate.parentRevision, headRevision: current.revisionID }
    }
    return { status: "conflict", candidateRevision: candidate.revisionID, parentRevision: candidate.parentRevision, headRevision: await currentRevision(api) ?? "unknown" }
  }
}

function matchesInitialFiles(revision, edits) {
  if (revision.parentRevision !== null || revision.files.length !== edits.length) return false
  const expected = new Map(edits.map(edit => [edit.path, edit]))
  for (const file of revision.files) {
    const edit = expected.get(file.path)
    const mode = edit?.executable === true ? 0o755 : 0o644
    if (!edit || file.mode !== mode || !equal(file.data, edit.data)) return false
    expected.delete(file.path)
  }
  return expected.size === 0
}

/** Create the first workspace revision, optionally at a trusted stable root ID. */
export async function createWorkspace(api, initialFiles = [], candidateRevisionID = crypto.randomUUID()) {
  const edits = normalizedEdits(initialFiles, { allowEmpty: true })
  if (edits.some(edit => edit.delete)) fail("initial workspace files cannot be deletions")
  let candidate
  try { candidate = await stageRevision(api, null, [], edits, candidateRevisionID) }
  catch (error) {
    let existing
    try { existing = await readWorkspaceRevision(api, candidateRevisionID) } catch { throw error }
    if (!matchesInitialFiles(existing, edits)) fail("candidate root ID already belongs to a different immutable revision")
    candidate = { revisionID: candidateRevisionID, parentRevision: null }
  }
  const result = await publish(api, candidate, { ifNoneMatch: "*" })
  if (result.status === "conflict" && result.headRevision === candidateRevisionID) return { status: "committed", revisionID: candidateRevisionID, parentRevision: null }
  return result
}

// Internal coordination primitives shared with workspace-writers.mjs.
export {
  currentRevision, encodeHead, getHead, isMissingObject, isPrecondition, makeManifest, readManifest,
  validateManifest, validateNativePublication,
  stageRevision, validateWriterState, verifiedAncestry, verifyRevisionBlobLengths,
}

