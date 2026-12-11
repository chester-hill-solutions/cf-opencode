import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import {
  parseWorkspaceCheckSnapshotHeader, WorkspaceCheckGraph, WorkspaceCheckSnapshotError,
  WORKSPACE_CHECK_SNAPSHOT_LIMITS as limits, type VerifiedWorkspaceCheckSnapshot,
  type WorkspaceCheckGitObject, type WorkspaceCheckSnapshotHeader, type WorkspaceCheckSnapshotIdentity,
} from "./workspace-check-snapshot"

export const WORKSPACE_CHECK_STREAM_FORMAT = "json-lines-v1"
export const WORKSPACE_CHECK_FORMAT_HEADER = "x-workspace-check-format"
export const WORKSPACE_CHECK_DIGEST_HEADER = "x-workspace-check-sha256"
export const WORKSPACE_CHECK_BYTES_HEADER = "x-workspace-check-bytes"
export const WORKSPACE_CHECK_EXPORT_TIMEOUT_MS = 90_000
const suffix = ',"objects":['
const close = "]}"
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const maxLine = 4 * Math.ceil(limits.objectBytes / 3) + 256
const invalid = () => new WorkspaceCheckSnapshotError()

function prefix(header: WorkspaceCheckSnapshotHeader) {
  return JSON.stringify(header).slice(0, -1) + suffix
}

/** The newline framing is JSON whitespace. Receipt hashes continue to cover canonical JSON. */
export function streamWorkspaceCheckSnapshot(snapshot: VerifiedWorkspaceCheckSnapshot) {
  const { schemaVersion, mode, worktreeChanges, workspaceRepository, commit, tree, objects } = snapshot
  const bytes = Buffer.byteLength(snapshot.canonicalJSON) + objects.length + 2
  if (bytes > limits.wireBytes) throw invalid()
  function* lines() {
    yield prefix({ schemaVersion, mode, worktreeChanges, workspaceRepository, commit, tree }) + "\n"
    for (const [index, object] of objects.entries()) {
      yield JSON.stringify(object) + (index === objects.length - 1 ? "\n" : ",\n")
    }
    yield close + "\n"
  }
  const source = lines()
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const line = source.next()
      if (line.done) controller.close()
      else controller.enqueue(encoder.encode(line.value))
    },
  })
  return { bytes, body }
}

class SnapshotFrames {
  private readonly hash = createHash("sha256")
  private graph?: WorkspaceCheckGraph
  private header?: WorkspaceCheckSnapshotHeader
  private previousOID = ""
  private lastObject = false
  private closed = false
  private tree?: ReturnType<WorkspaceCheckGraph["finish"]>

  constructor(private readonly observeObject?: (object: WorkspaceCheckGitObject) => void) {}

  add(line: string) {
    if (this.closed) throw invalid()
    if (!this.graph) { this.start(line); return }
    if (this.lastObject) { this.end(line); return }
    const comma = line.endsWith(",")
    const object = this.graph.add(JSON.parse(comma ? line.slice(0, -1) : line))
    if (object.oid <= this.previousOID || JSON.stringify(object) + (comma ? "," : "") !== line) throw invalid()
    this.observeObject?.(object)
    this.previousOID = object.oid
    this.lastObject = !comma
    this.hash.update(line)
  }

  private start(line: string) {
    if (!line.endsWith(suffix) || line.length > 2048) throw invalid()
    const header = parseWorkspaceCheckSnapshotHeader(JSON.parse(line.slice(0, -suffix.length) + "}"))
    if (prefix(header) !== line) throw invalid()
    this.header = header
    this.graph = new WorkspaceCheckGraph(header)
    this.hash.update(line)
  }

  private end(line: string) {
    if (line !== close) throw invalid()
    this.tree = this.graph?.finish()
    this.hash.update(line)
    this.closed = true
  }

  finish(): { identity: WorkspaceCheckSnapshotIdentity; tree: ReturnType<WorkspaceCheckGraph["finish"]> } {
    if (!this.closed || !this.header) throw invalid()
    const tree = this.tree
    if (!tree) throw invalid()
    return { identity: { ...this.header, snapshotSHA256: this.hash.digest("hex") }, tree }
  }
}

/** Forwards bytes as they are validated. The stream only closes after identity and complete tree verification. */
export function verifyWorkspaceCheckStream(
  bytes: number,
  accept: (snapshot: WorkspaceCheckSnapshotIdentity) => void,
  observeTree?: (tree: ReturnType<WorkspaceCheckGraph["finish"]>) => void,
  observeObject?: (object: WorkspaceCheckGitObject) => void,
) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limits.wireBytes) throw invalid()
  const frames = new SnapshotFrames(observeObject)
  let pending: Uint8Array | undefined
  let used = 0, received = 0

  function line(part: Uint8Array, complete: boolean) {
    if (used + part.byteLength > maxLine) throw invalid()
    if (complete && used === 0) { frames.add(decoder.decode(part)); return }
    pending ??= new Uint8Array(maxLine)
    pending.set(part, used)
    used += part.byteLength
    if (!complete) return
    frames.add(decoder.decode(pending.subarray(0, used)))
    used = 0
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength
      if (received > bytes) throw invalid()
      let start = 0
      for (;;) {
        const end = chunk.indexOf(10, start)
        if (end < 0) break
        line(chunk.subarray(start, end), true)
        start = end + 1
      }
      if (start < chunk.byteLength) line(chunk.subarray(start), false)
      controller.enqueue(chunk)
    },
    flush() {
      if (received !== bytes || used !== 0) throw invalid()
      const verified = frames.finish()
      accept(verified.identity)
      observeTree?.(verified.tree)
    },
  })
}
