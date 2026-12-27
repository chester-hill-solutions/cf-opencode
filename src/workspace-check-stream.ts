import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { workspaceCheckStreamBackend as backend } from "./blood/api-workspace-check-stream"
import {
  WorkspaceCheckGraph, WorkspaceCheckSnapshotError,
  type VerifiedWorkspaceCheckSnapshot,
  type WorkspaceCheckGitObject, type WorkspaceCheckSnapshotHeader, type WorkspaceCheckSnapshotIdentity,
} from "./workspace-check-snapshot"
import type { WorkspaceCheckStreamLineResult } from "./blood/api-workspace-check-stream"

const CONSTANTS = backend.workspaceCheckStreamConstants()

export const WORKSPACE_CHECK_STREAM_FORMAT = CONSTANTS.format as "json-lines-v1"
export const WORKSPACE_CHECK_FORMAT_HEADER = CONSTANTS.formatHeader as "x-workspace-check-format"
export const WORKSPACE_CHECK_DIGEST_HEADER = CONSTANTS.digestHeader as "x-workspace-check-sha256"
export const WORKSPACE_CHECK_BYTES_HEADER = CONSTANTS.bytesHeader as "x-workspace-check-bytes"
export const WORKSPACE_CHECK_EXPORT_TIMEOUT_MS = CONSTANTS.exportTimeoutMs as 90000
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const invalid = () => new WorkspaceCheckSnapshotError()

/** The newline framing is JSON whitespace. Receipt hashes continue to cover canonical JSON. */
export function streamWorkspaceCheckSnapshot(snapshot: VerifiedWorkspaceCheckSnapshot) {
  const { schemaVersion, mode, worktreeChanges, workspaceRepository, commit, tree, objects } = snapshot
  const plan = backend.workspaceCheckStreamPlan({
    header: { schemaVersion, mode, worktreeChanges, workspaceRepository, commit, tree },
    canonicalBytes: Buffer.byteLength(snapshot.canonicalJSON),
    objectCount: objects.length,
  })
  if (!plan.ok) throw invalid()
  const { bytes } = plan
  function* lines() {
    yield plan.headerLine
    for (const [index, object] of objects.entries()) {
      yield JSON.stringify(object) + (index === objects.length - 1 ? plan.lastObjectSeparator : plan.objectSeparator)
    }
    yield plan.closeLine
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

  add(line: Uint8Array) {
    const flags = (this.closed ? 1 : 0) | (this.graph ? 2 : 0) | (this.lastObject ? 4 : 0)
    const commitLength = this.header ? this.header.commit.length : 0
    const result = backend.workspaceCheckStreamAddLine(line, this.previousOID, flags, commitLength)
    if (!result.ok) return this.fail(result, line)
    if (result.action === "start") return this.start(result.header as WorkspaceCheckSnapshotHeader, line)
    if (result.action === "end") return this.end(line)
    this.object(result, line)
  }

  private start(header: WorkspaceCheckSnapshotHeader, line: Uint8Array) {
    this.header = header
    this.graph = new WorkspaceCheckGraph(header)
    this.hash.update(line)
  }

  private end(line: Uint8Array) {
    this.tree = this.graph?.finish()
    this.hash.update(line)
    this.closed = true
  }

  private object(result: WorkspaceCheckStreamLineResult, line: Uint8Array) {
    const graph = this.graph
    if (!graph) throw invalid()
    const object = graph.add(result.object)
    this.observeObject?.(object)
    this.previousOID = object.oid
    this.lastObject = !result.comma
    this.hash.update(line)
  }

  /** Recreate the original TextDecoder/JSON.parse error class for malformed lines. */
  private fail(result: WorkspaceCheckStreamLineResult, line: Uint8Array): never {
    if (result.error === "utf8") decoder.decode(line)
    if (result.error === "json") {
      const text = decoder.decode(line)
      if (result.context === "header") {
        JSON.parse(text.slice(0, -CONSTANTS.suffix.length) + "}")
      } else {
        JSON.parse(text.endsWith(",") ? text.slice(0, -1) : text)
      }
    }
    throw invalid()
  }

  finish(): { identity: WorkspaceCheckSnapshotIdentity; tree: ReturnType<WorkspaceCheckGraph["finish"]> } {
    const gate = backend.workspaceCheckStreamFinishGate({
      closed: this.closed,
      headerPresent: this.header !== undefined,
      treePresent: this.tree !== undefined,
    })
    const tree = this.tree
    const header = this.header
    if (!gate.ok || !header || !tree) throw invalid()
    return { identity: { ...header, snapshotSHA256: this.hash.digest("hex") }, tree }
  }
}

/** Forwards bytes as they are validated. The stream only closes after identity and complete tree verification. */
export function verifyWorkspaceCheckStream(
  bytes: number,
  accept: (snapshot: WorkspaceCheckSnapshotIdentity) => void,
  observeTree?: (tree: ReturnType<WorkspaceCheckGraph["finish"]>) => void,
  observeObject?: (object: WorkspaceCheckGitObject) => void,
) {
  const start = backend.workspaceCheckStreamStart({ bytes: bytes ?? null })
  if (!start.ok) throw invalid()
  const frames = new SnapshotFrames(observeObject)
  let pending: Uint8Array | undefined
  let used = 0, received = 0

  function line(part: Uint8Array, complete: boolean) {
    const decision = backend.workspaceCheckStreamLine({ used, partBytes: part.byteLength, complete })
    if (!decision.ok) throw invalid()
    if (decision.action === "direct") { frames.add(part); return }
    pending ??= new Uint8Array(CONSTANTS.maxLine)
    pending.set(part, used)
    if (decision.action === "buffer") { used = decision.used; return }
    used += part.byteLength
    frames.add(pending.subarray(0, used))
    used = 0
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const counted = backend.workspaceCheckStreamChunk({ received, chunkBytes: chunk.byteLength, bytes })
      if (!counted.ok) throw invalid()
      received = counted.received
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
      const gate = backend.workspaceCheckStreamFlush({ received, bytes, used })
      if (!gate.ok) throw invalid()
      const verified = frames.finish()
      accept(verified.identity)
      observeTree?.(verified.tree)
    },
  })
}
