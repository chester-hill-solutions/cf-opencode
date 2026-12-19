import { createHash } from "node:crypto"
import { validateWorkspaceRevisionPath } from "./workspace-revision-snapshot"

export const NATIVE_WRITER_EDIT_LIMITS = Object.freeze({
  maxChanges: 32,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
})

export type NativeWriterEditRefusal =
  | "path_outside_grant"
  | "escaped_path"
  | "unsupported_metadata"
  | "size_limit"

export function workspaceEditError(code: string, message: string): never {
  throw Object.assign(new TypeError(message), { code })
}

export class NativeWriterEditError extends TypeError {
  readonly reason: NativeWriterEditRefusal
  constructor(reason: NativeWriterEditRefusal, message: string) {
    super(message)
    this.name = "NativeWriterEditError"
    this.reason = reason
  }
}

export type NormalizedNativeWriterEdit =
  | { path: string; delete: true }
  | { path: string; data: Uint8Array; executable: boolean }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function checkedPath(value: unknown): string {
  if (typeof value !== "string") throw new NativeWriterEditError("unsupported_metadata", "Invalid native file output")
  try { return validateWorkspaceRevisionPath(value) }
  catch { throw new NativeWriterEditError("escaped_path", "Native change path is unsafe") }
}

function checkedBytes(edit: Record<string, unknown>): Uint8Array {
  if (edit.data instanceof Uint8Array) {
    if (edit.data.byteLength > NATIVE_WRITER_EDIT_LIMITS.maxFileBytes) {
      throw new NativeWriterEditError("size_limit", "Native file exceeds the per-file byte limit")
    }
    return new Uint8Array(edit.data)
  }
  if (!Array.isArray(edit.data)) throw new NativeWriterEditError("unsupported_metadata", "Invalid native file output")
  if (edit.data.length > NATIVE_WRITER_EDIT_LIMITS.maxFileBytes) {
    throw new NativeWriterEditError("size_limit", "Native file exceeds the per-file byte limit")
  }
  const bytes = new Uint8Array(edit.data.length)
  for (let index = 0; index < edit.data.length; index++) {
    const byte = edit.data[index]
    if (!Number.isInteger(byte) || Number(byte) < 0 || Number(byte) > 255) {
      throw new NativeWriterEditError("unsupported_metadata", "Invalid native file output")
    }
    bytes[index] = Number(byte)
  }
  return bytes
}

/** Validate proof-supplied native edits against the workspace grant and exact-change policy.
 * Path safety and metadata shape are checked before digests or Stow publication. */
export function normalizeNativeWriterEdits(paths: readonly string[], value: unknown): {
  edits: NormalizedNativeWriterEdit[]
  editsSHA256: string
} {
  const maximum = Math.min(paths.length, NATIVE_WRITER_EDIT_LIMITS.maxChanges)
  if (!Array.isArray(value) || value.length > maximum) {
    throw new NativeWriterEditError("size_limit", "Native change count exceeds the workspace grant")
  }
  const allowed = new Set(paths)
  const seen = new Set<string>()
  let totalBytes = 0
  const edits = value.map((item: unknown): NormalizedNativeWriterEdit => {
    if (!record(item)) throw new NativeWriterEditError("unsupported_metadata", "Invalid native file output")
    const path = checkedPath(item.path)
    if (seen.has(path)) throw new NativeWriterEditError("unsupported_metadata", "Native change is duplicated")
    seen.add(path)
    if (!allowed.has(path)) throw new NativeWriterEditError("path_outside_grant", "Native change is outside the workspace grant")
    if (item.delete === true) {
      if (Object.keys(item).length !== 2 || Object.keys(item).some(key => key !== "path" && key !== "delete")) {
        throw new NativeWriterEditError("unsupported_metadata", "Invalid native file output")
      }
      return { path, delete: true }
    }
    if (Object.keys(item).sort().join(",") !== "data,executable,path" || typeof item.executable !== "boolean") {
      throw new NativeWriterEditError("unsupported_metadata", "Invalid native file output")
    }
    const data = checkedBytes(item)
    totalBytes += data.byteLength
    if (totalBytes > NATIVE_WRITER_EDIT_LIMITS.maxTotalBytes) {
      throw new NativeWriterEditError("size_limit", "Native output exceeds the workspace limit")
    }
    return { path, data, executable: item.executable }
  })
  return { edits, editsSHA256: nativeWriterEditsSHA256(edits) }
}

/** Canonical digest of normalized exact edits, independent of proof ordering or key order. */
export function nativeWriterEditsSHA256(edits: readonly NormalizedNativeWriterEdit[]): string {
  const rows = edits.map(edit => "delete" in edit ? { path: edit.path, delete: true } :
    { path: edit.path, executable: edit.executable, data: Buffer.from(edit.data).toString("hex") })
  rows.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex")
}
