import { WORKSPACE_VERSION, WRITER_HASH, WRITER_UUID, digest, jsonBytes, readWorkspaceHead, workspaceBackupKeySet, workspaceRestoreKeySet } from "./workspace.mjs"

const FORMAT = "aboiteau-logical-object-set"
const VERSION = 1
export const BACKUP_MAX_OBJECTS = 16
export const BACKUP_MAX_BYTES = 1024 * 1024
const HEAD_KEY = "head"
const WORKSPACE_HEAD_KEY = "workspace/head"
const encoder = new TextEncoder()

function invalid(reason) {
  throw new Error(`Invalid object backup: ${reason}`)
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function keyValue(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > BACKUP_MAX_BYTES || encoder.encode(value).byteLength > BACKUP_MAX_BYTES) {
    invalid("object key is invalid or too large")
  }
  return value
}

function byteView(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  invalid("object data is not bytes")
}

function metadataValue(value) {
  if (value === undefined) return {}
  if (!isRecord(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    invalid("object metadata is not a string map")
  }
  let count = 0
  for (const key in value) if (Object.hasOwn(value, key) && ++count > 64) invalid("object metadata has too many fields")
  const entries = Object.entries(value)
  let size = 0
  if (entries.some(([key, item]) => {
    if (key.length === 0 || key.length > BACKUP_MAX_BYTES || typeof item !== "string" || item.length > BACKUP_MAX_BYTES) return true
    size += encoder.encode(key).byteLength + encoder.encode(item).byteLength
    return size > BACKUP_MAX_BYTES
  })) {
    invalid("object metadata is not a string map")
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)))
}

function normalizedObject(value, fromSnapshot = false) {
  if (!isRecord(value)) invalid("object record is malformed")
  if (fromSnapshot) rejectExtraFields(value, ["key", "data", "contentType", "metadata"], "object record has unknown fields")
  const key = keyValue(value.key)
  const data = fromSnapshot ? decode(value.data) : byteView(value.data)
  if (data.byteLength > BACKUP_MAX_BYTES) invalid("object exceeds the 1 MiB aggregate limit")
  if (value.contentType !== undefined && (typeof value.contentType !== "string" || value.contentType.length > BACKUP_MAX_BYTES)) invalid("content type is malformed")
  const metadata = metadataValue(value.metadata)
  return {
    key,
    data,
    ...(value.contentType === undefined ? {} : { contentType: value.contentType }),
    ...(metadata === undefined ? {} : { metadata }),
  }
}

function snapshotSize(objects) {
  let upperBound = 64
  for (const object of objects) {
    upperBound += object.key.length * 6 + object.data.length + 64
    if (object.contentType !== undefined) upperBound += object.contentType.length * 6
    for (const [key, value] of Object.entries(object.metadata ?? {})) upperBound += (key.length + value.length) * 6 + 8
    if (upperBound > BACKUP_MAX_BYTES) invalid("serialized snapshot exceeds the 1 MiB aggregate limit")
  }
  const json = JSON.stringify({ format: FORMAT, version: VERSION, objects })
  return encoder.encode(json).byteLength
}

function enforceLimits(objects) {
  if (objects.length > BACKUP_MAX_OBJECTS) invalid("object count exceeds 16")
  if (snapshotSize(objects) > BACKUP_MAX_BYTES) invalid("serialized snapshot exceeds the 1 MiB aggregate limit")
}

function rejectExtraFields(value, allowed, reason) {
  let count = 0
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    count++
    if (count > allowed.length || !allowed.includes(key)) invalid(reason)
  }
}

function encode(bytes) {
  let binary = ""
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function decode(value) {
  if (typeof value !== "string" || value.length > Math.ceil(BACKUP_MAX_BYTES / 3) * 4 || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    invalid("object data is not canonical base64")
  }
  const binary = atob(value)
  if (btoa(binary) !== value) invalid("object data is not canonical base64")
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  return bytes
}

function equalBytes(left, right) {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false
  return true
}

async function listed(api) {
  const keys = []
  const seenKeys = new Set()
  const seenCursors = new Set()
  let pages = 0
  let cursor
  do {
    if (++pages > BACKUP_MAX_OBJECTS + 1) invalid("listing page limit exceeded")
    const page = await api.list(cursor)
    if (!isRecord(page) || !Array.isArray(page.keys)) invalid("listing page is malformed")
    if (page.truncated !== undefined && typeof page.truncated !== "boolean") invalid("listing truncation marker is malformed")
    for (const rawKey of page.keys) {
      const key = keyValue(rawKey)
      if (seenKeys.has(key)) invalid("listing contains a duplicate key")
      seenKeys.add(key)
      keys.push(key)
      if (keys.length > BACKUP_MAX_OBJECTS) invalid("object count exceeds 16")
    }
    if (page.next !== undefined) {
      if (typeof page.next !== "string" || page.next.length === 0 || seenCursors.has(page.next)) invalid("listing cursor is malformed or repeated")
      seenCursors.add(page.next)
    }
    if (page.truncated === true && page.next === undefined) invalid("listing is truncated without a continuation cursor")
    if (page.truncated === false && page.next !== undefined) invalid("listing cursor contradicts its truncation marker")
    cursor = page.next
  } while (cursor !== undefined)
  return keys
}

function compareObject(actual, expected) {
  const value = normalizedObject({ key: expected.key, ...actual })
  if (value.key !== expected.key || !equalBytes(value.data, expected.data) ||
    value.contentType !== expected.contentType || JSON.stringify(value.metadata ?? {}) !== JSON.stringify(expected.metadata ?? {})) {
    invalid(`verification failed for ${expected.key}`)
  }
}

/** Export a quiescent fixture as a bounded JSON-safe set of object bytes and metadata. */
export async function exportObjects(api) {
  const keys = await listed(api)
  const objects = []
  const seen = new Set()
  for (const key of keys) {
    if (seen.has(key)) invalid("listing contains a duplicate key")
    seen.add(key)
    const value = normalizedObject({ key, ...await api.get(key) })
    objects.push({
      key: value.key,
      data: encode(value.data),
      ...(value.contentType === undefined ? {} : { contentType: value.contentType }),
      ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
    })
    enforceLimits(objects)
  }
  objects.sort((left, right) => left.key.localeCompare(right.key))
  enforceLimits(objects)
  return { format: FORMAT, version: VERSION, objects }
}

/** Export one verified immutable workspace revision and its ancestors, independent of the live head. */
export async function exportWorkspaceObjects(api, revisionID, workspaceID) {
  const selected = await workspaceBackupKeySet(api, revisionID)
  const keys = selected.keys
  const scoped = {
    async list() { return { keys, truncated: false } },
    async get(key) {
      if (key === WORKSPACE_HEAD_KEY) {
        return {
          data: encoder.encode(JSON.stringify({ schemaVersion: WORKSPACE_VERSION, revisionID: selected.revisionID })),
          contentType: "application/json",
          metadata: {},
        }
      }
      return api.get(key)
    },
  }
  const snapshot = await exportObjects(scoped)
  if (workspaceID === undefined) return snapshot // Unscoped exports are for inspection only.
  if (typeof workspaceID !== "string" || !WRITER_UUID.test(workspaceID)) invalid("invalid workspace identity")
  return { ...snapshot, workspaceID }
}

// Bind exact manifest/blob bytes and metadata, independent of listing and JSON field order.
function workspaceDigest(workspaceID, revisionID, objects) {
  const entries = objects.map(({ key, data, contentType, metadata }) => [
    key, data, contentType ?? null, Object.keys(metadata).sort().map(name => [name, metadata[name]]),
  ])
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return digest(jsonBytes([FORMAT, VERSION, workspaceID, revisionID, entries]))
}

/** Read the trusted source, never the restore payload. The owner supplies the namespace
 * and must fence writers and retain the latest checkpoint outside archive custody. */
export async function readWorkspaceCheckpoint(api, workspaceID) {
  if (!workspaceID) invalid("workspace identity is required")
  const { revisionID } = await readWorkspaceHead(api)
  const { objects } = await exportWorkspaceObjects(api, revisionID, workspaceID)
  return { workspaceID, revisionID, sha256: await workspaceDigest(workspaceID, revisionID, objects) }
}

/** Restore only into a newly created empty fixture, verifying all content before publishing `head`. */
export async function restoreObjects(api, snapshot) {
  return restoreObjectSet(api, snapshot)
}

async function prepareObjectSet(snapshot, checkpoint) {
  const headKey = checkpoint ? WORKSPACE_HEAD_KEY : HEAD_KEY
  if (!isRecord(snapshot) || snapshot.format !== FORMAT || snapshot.version !== VERSION || !Array.isArray(snapshot.objects)) {
    invalid("unsupported snapshot format")
  }
  rejectExtraFields(snapshot, checkpoint ? ["format", "version", "objects", "workspaceID"] : ["format", "version", "objects"], "snapshot has unknown fields")
  if (snapshot.objects.length > BACKUP_MAX_OBJECTS) invalid("object count exceeds 16")
  snapshotSize(snapshot.objects.map((value) => {
    if (!isRecord(value)) invalid("object record is malformed")
    rejectExtraFields(value, ["key", "data", "contentType", "metadata"], "object record has unknown fields")
    const key = keyValue(value.key)
    if (typeof value.data !== "string" || value.data.length > Math.ceil(BACKUP_MAX_BYTES / 3) * 4) invalid("object data exceeds the 1 MiB aggregate limit")
    const metadata = metadataValue(value.metadata)
    if (value.contentType !== undefined && (typeof value.contentType !== "string" || value.contentType.length > BACKUP_MAX_BYTES)) invalid("content type is malformed")
    return { key, data: value.data, ...(value.contentType === undefined ? {} : { contentType: value.contentType }), metadata }
  }))
  const objects = snapshot.objects.map((value) => normalizedObject(value, true))
  if (new Set(objects.map((value) => value.key)).size !== objects.length) invalid("snapshot contains duplicate keys")
  const encoded = objects.map(({ key, data, contentType, metadata }) => ({ key, data: encode(data), contentType, metadata }))
  enforceLimits(encoded)
  if (checkpoint) {
    const { workspaceID, revisionID, sha256 } = checkpoint
    if (await workspaceDigest(workspaceID, revisionID, encoded) !== sha256) invalid("workspace digest differs from expected checkpoint")
    // Traverse the decoded archive before touching a destination, even on resume.
    const parts = new Map(objects.map(object => [object.key, object]))
    await verifyWorkspaceAncestry({
      async get(key) {
        const part = parts.get(key)
        if (!part) invalid("missing workspace snapshot part")
        return part
      },
    }, objects, checkpoint)
  }
  if (headKey !== WORKSPACE_HEAD_KEY && objects.some(value => value.key === WORKSPACE_HEAD_KEY)) {
    invalid("workspace head requires checkpoint-verified restore")
  }
  const ordered = [...objects].sort((left, right) => Number(left.key === headKey) - Number(right.key === headKey) || left.key.localeCompare(right.key))
  return {
    headKey,
    objects,
    content: ordered.filter((value) => value.key !== headKey),
    head: ordered.find((value) => value.key === headKey),
    checkpoint,
  }
}

async function verifyWorkspaceAncestry(api, objects, checkpoint) {
  if (!checkpoint) return
  const expected = await workspaceRestoreKeySet(api, checkpoint.revisionID)
  const keys = objects.map(value => value.key).sort()
  if (JSON.stringify(expected.keys) !== JSON.stringify(keys)) invalid("workspace ancestry key set differs from the selected revision")
}

async function stageObjectSet(api, prepared, resume) {
  const { objects, content, head, checkpoint } = prepared
  const existing = new Set()
  if (resume) {
    if (typeof api.list !== "function") invalid("resumable destination must support listing")
    const keys = await listed(api)
    for (const key of keys) {
      const expected = objects.find(value => value.key === key)
      if (!expected) invalid(`destination contains unexpected key ${key}`)
      compareObject(await api.get(key), expected)
      existing.add(key)
    }
  } else {
    await api.create()
    if ((await listed(api)).length !== 0) invalid("destination is not empty")
  }
  if (resume && head && existing.has(head.key)) {
    await verifyObjects(api, [...content, head])
    await verifyWorkspaceAncestry(api, objects, checkpoint)
    return { restoredObjects: objects.length, restoredBytes: objects.reduce((sum, value) => sum + value.data.byteLength, 0), resumedObjects: existing.size }
  }
  for (const value of content) {
    if (existing.has(value.key)) continue
    await api.put(value.key, value.data, { ifNoneMatch: "*", contentType: value.contentType, metadata: value.metadata })
  }
  await verifyObjects(api, content)
  await verifyWorkspaceAncestry(api, objects, checkpoint)
  if (head) {
    if (existing.has(head.key)) compareObject(await api.get(head.key), head)
    else await api.put(head.key, head.data, { ifNoneMatch: "*", contentType: head.contentType, metadata: head.metadata })
  }
  await verifyObjects(api, head ? [...content, head] : content)
  return {
    restoredObjects: objects.length,
    restoredBytes: objects.reduce((sum, value) => sum + value.data.byteLength, 0),
    resumedObjects: existing.size,
  }
}

async function restoreObjectSet(api, snapshot, checkpoint) {
  const prepared = await prepareObjectSet(snapshot, checkpoint)
  return stageObjectSet(api, prepared, false)
}

function validateWorkspaceRestore(snapshot, checkpoint) {
  const { workspaceID, revisionID, sha256 } = checkpoint ?? {}
  if (typeof workspaceID !== "string" || !WRITER_UUID.test(workspaceID) ||
    typeof revisionID !== "string" || !WRITER_UUID.test(revisionID) ||
    typeof sha256 !== "string" || !WRITER_HASH.test(sha256)) invalid("expected workspace checkpoint is required")
  if (!isRecord(snapshot) || !Array.isArray(snapshot.objects)) invalid("workspace snapshot is malformed")
  if (snapshot.workspaceID !== workspaceID) invalid("workspace identity differs from expected checkpoint")
  const heads = snapshot.objects.filter(value => isRecord(value) && value.key === WORKSPACE_HEAD_KEY)
  if (heads.length !== 1) invalid("workspace snapshot must contain exactly one head")
  const headBytes = decode(heads[0].data)
  let head
  try { head = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(headBytes)) } catch { invalid("workspace head is malformed") }
  if (!isRecord(head) || Object.keys(head).length !== 2 || head.schemaVersion !== WORKSPACE_VERSION ||
    typeof head.revisionID !== "string" || !/^[0-9a-f-]{36}$/i.test(head.revisionID)) invalid("workspace head is unsupported")
  if (head.revisionID !== revisionID) invalid("workspace head differs from expected checkpoint")
  return { workspaceID, revisionID, sha256 }
}

/** Verify the checkpoint and its full workspace ancestry without destination access. */
export async function verifyWorkspaceSnapshot(snapshot, checkpoint) {
  const checked = validateWorkspaceRestore(snapshot, checkpoint)
  const prepared = await prepareObjectSet(snapshot, checked)
  return { restoredObjects: prepared.objects.length, restoredBytes: prepared.objects.reduce((sum, value) => sum + value.data.byteLength, 0) }
}

/** Compare the caller's independently retained checkpoint before creating any destination. */
export async function restoreWorkspaceObjects(api, snapshot, checkpoint) {
  const checked = validateWorkspaceRestore(snapshot, checkpoint)
  const prepared = await prepareObjectSet(snapshot, checked)
  return stageObjectSet(api, prepared, false)
}

/** Resume an interrupted staging attempt into the same destination without duplicate keys or premature head publication.
 * Existing destination keys must match the snapshot exactly; unexpected or altered bytes refuse.
 * Missing content is written before content verification, ancestry verification and the final head put.
 * An already-published head with missing content is refused, never repaired in place. */
export async function restoreWorkspaceObjectsResuming(api, snapshot, checkpoint) {
  const checked = validateWorkspaceRestore(snapshot, checkpoint)
  const prepared = await prepareObjectSet(snapshot, checked)
  return stageObjectSet(api, prepared, true)
}

async function verifyObjects(api, expected) {
  const keys = await listed(api)
  const expectedKeys = expected.map((value) => value.key).sort()
  if (JSON.stringify(keys.sort()) !== JSON.stringify(expectedKeys)) invalid("destination key set differs from snapshot")
  for (const value of expected) compareObject(await api.get(value.key), value)
}
