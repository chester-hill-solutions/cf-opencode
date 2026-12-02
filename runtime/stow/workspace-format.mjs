// Shared bounded file-format and validation primitives.
export const encoder = new TextEncoder()
export const decoder = new TextDecoder("utf-8", { fatal: true })
export const HEAD_KEY = "workspace/head"
export const REVISION_PREFIX = "workspace/revisions/"
export const BLOB_PREFIX = "workspace/blobs/"
export const WRITER_VERSION = 1
export const WRITER_MAX_QUEUE = 64
export const WRITER_MAX_RECEIPTS = 64
export const WRITER_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export const WRITER_HASH = /^[a-f0-9]{64}$/i

export const WORKSPACE_VERSION = 1
export const WORKSPACE_LIMITS = Object.freeze({
  maxFiles: 64,
  maxEdits: 32,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxPathBytes: 512,
  maxDepth: 32,
})
export const WORKSPACE_UNSUPPORTED = Object.freeze([
  "explicit directory entries and empty directories (ancestor directories are implicit)",
  "symlinks and hard links",
  "rename semantics",
  "ownership, timestamps, ACLs, and permission bits beyond executable/non-executable",
  "garbage collection of immutable blobs and losing candidates",
  "POSIX filesystem behavior, locking, and live uncommitted reads",
])

export function fail(message) { throw new TypeError(`workspace: ${message}`) }
export function isRecord(value) { return typeof value === "object" && value !== null && !Array.isArray(value) }

export function stringByteLength(value) {
  let total = 0
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x7f) total += 1
    else if (code <= 0x7ff) total += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {
      total += 4
      index++
    } else total += 3
    if (total > WORKSPACE_LIMITS.maxFileBytes) fail("file exceeds the per-file byte limit")
  }
  return total
}

export function inputByteLength(value) {
  if (typeof value === "string") return stringByteLength(value)
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength
  fail("file data must be a string or byte view")
}

export function bytes(value, expectedLength) {
  let result
  if (typeof value === "string") result = encoder.encode(value)
  else if (value instanceof ArrayBuffer) result = new Uint8Array(value.slice(0))
  else if (ArrayBuffer.isView(value)) {
    result = new Uint8Array(value.byteLength)
    result.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  } else fail("file data must be a string or byte view")
  if (result.byteLength !== expectedLength || result.byteLength > WORKSPACE_LIMITS.maxFileBytes) fail("file data changed during validation")
  return result
}

export function pathValue(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > WORKSPACE_LIMITS.maxPathBytes ||
    encoder.encode(value).byteLength !== value.length || !/^[A-Za-z0-9._/-]+$/.test(value) ||
    value.startsWith("/") || value.endsWith("/") || value.includes("//")) {
    fail("path must be a bounded relative ASCII path using / separators")
  }
  const parts = value.split("/")
  if (parts.length > WORKSPACE_LIMITS.maxDepth || parts.some(part => part === "." || part === ".." || part.length > 255)) {
    fail("path contains traversal or exceeds the depth limit")
  }
  if (parts.some(protectedPart)) fail("path is reserved for workspace control or protected data")
  return value
}

export function protectedPart(part) {
  const folded = part.toLowerCase()
  return folded === ".git" || folded === ".stow" || folded === ".ssh" || folded === ".state" ||
    folded === "node_modules" || folded.startsWith(".env")
}

export function normalizedEdits(input, { allowEmpty = false } = {}) {
  if (!Array.isArray(input) || (!allowEmpty && input.length === 0) || input.length > WORKSPACE_LIMITS.maxEdits) {
    fail(`edits must contain ${allowEmpty ? "0" : "1"}-${WORKSPACE_LIMITS.maxEdits} file changes`)
  }
  const seen = new Set()
  let totalInputBytes = 0
  const validated = input.map(change => {
    if (!isRecord(change)) fail("each edit must be an object")
    const allowed = change.delete === true ? ["path", "delete"] : ["path", "data", "executable"]
    if (Object.keys(change).some(key => !allowed.includes(key))) fail("edit contains unsupported fields")
    const path = pathValue(change.path)
    const folded = path.toLowerCase()
    if (seen.has(folded)) fail("edits contain duplicate or case-alias paths")
    seen.add(folded)
    if (change.delete === true) return { path, delete: true }
    if (change.delete !== undefined) fail("delete must be true when present")
    if (change.executable !== undefined && typeof change.executable !== "boolean") fail("executable must be boolean")
    const size = inputByteLength(change.data)
    if (size > WORKSPACE_LIMITS.maxFileBytes) fail("file exceeds the per-file byte limit")
    totalInputBytes += size
    if (totalInputBytes > WORKSPACE_LIMITS.maxTotalBytes) fail("edit payload exceeds the total byte limit")
    return { path, source: change.data, size, ...(change.executable === undefined ? {} : { executable: change.executable }) }
  })
  return validated.map(edit => edit.delete ? edit : {
    path: edit.path,
    data: bytes(edit.source, edit.size),
    ...(edit.executable === undefined ? {} : { executable: edit.executable }),
  })
}

export function validateFileTree(paths) {
  const files = new Map()
  for (const path of paths) {
    const folded = path.toLowerCase()
    const previous = files.get(folded)
    if (previous !== undefined && previous !== path) fail("workspace contains case-alias paths")
    files.set(folded, path)
  }
  const directorySpellings = new Map()
  for (const path of paths) {
    const parts = path.split("/")
    for (let length = 1; length < parts.length; length++) {
      const prefix = parts.slice(0, length).join("/")
      const folded = prefix.toLowerCase()
      if (files.has(folded)) fail("workspace file conflicts with a directory path")
      const previous = directorySpellings.get(folded)
      if (previous !== undefined && previous !== prefix) fail("workspace directory has a case-alias path")
      directorySpellings.set(folded, prefix)
    }
    if (directorySpellings.has(path.toLowerCase())) fail("workspace file conflicts with a directory path")
  }
}

export function hex(value) { return Array.from(value, byte => byte.toString(16).padStart(2, "0")).join("") }
export async function digest(data) { return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data))) }
export function copy(value) { return new Uint8Array(value) }
export function equal(left, right) {
  if (left.byteLength !== right.byteLength) return false
  for (let i = 0; i < left.byteLength; i++) if (left[i] !== right[i]) return false
  return true
}
export function jsonBytes(value) { return encoder.encode(JSON.stringify(value)) }

