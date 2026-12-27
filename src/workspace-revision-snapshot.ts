import { Buffer } from "node:buffer"
import {
  verifyWorkspaceCheckSnapshot, workspaceCheckObjectOID,
  type WorkspaceCheckGitObject, type WorkspaceCheckSnapshot,
} from "./workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"
import { workspaceRevisionBackend as backend } from "./blood/api-workspace-revision"
import type { RevisionSnapshotIdentity, RevisionSnapshotNode } from "./blood/api-workspace-revision"

const encoder = new TextEncoder()
type SourceFile = { path: string; mode: number; data: Uint8Array }

function invalid(): never {
  throw new TypeError("workspace revision snapshot is invalid, unsafe, or exceeds inspection limits")
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

export function validateWorkspaceRevisionPath(value: unknown): string {
  if (typeof value !== "string" || hasUnpairedSurrogate(value) || !backend.revisionSnapshotPath(value)) return invalid()
  return value
}

function oidBytes(oid: string): Uint8Array {
  const bytes = new Uint8Array(oid.length / 2)
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(oid.slice(index * 2, index * 2 + 2), 16)
  return bytes
}

async function addObject(objects: Map<string, WorkspaceCheckGitObject>, type: WorkspaceCheckGitObject["type"], data: Uint8Array, algorithm: "SHA-1" | "SHA-256"): Promise<string> {
  const oid = await workspaceCheckObjectOID(type, data, algorithm)
  const contentBase64 = Buffer.from(data).toString("base64")
  const prior = objects.get(oid)
  const same = prior?.type === type && prior.contentBase64 === contentBase64
  if (!backend.revisionSnapshotObject(objects.size, !!prior, same)) invalid()
  if (prior) return oid
  objects.set(oid, { oid, type, contentBase64 })
  return oid
}

// Launch blobs and then child trees in insertion order. Only the wire bytes
// follow Git's sort order; each header references its original result slot.
async function buildTree(
  index: number, input: { nodes: RevisionSnapshotNode[]; data: Uint8Array[] },
  objects: Map<string, WorkspaceCheckGitObject>, algorithm: RevisionSnapshotIdentity["algorithm"],
): Promise<string> {
  const node = input.nodes[index] ?? invalid()
  const [files, directories] = await Promise.all([
    Promise.all(node.files.map(async file => {
      const oid = await addObject(objects, "blob", input.data[file] ?? invalid(), algorithm)
      return oid
    })),
    Promise.all(node.directories.map(async child => {
      const oid = await buildTree(child, input, objects, algorithm)
      return oid
    })),
  ])
  const chunks: Uint8Array[] = []
  for (const entry of node.entries) {
    const oid = (entry.directory ? directories : files)[entry.slot] ?? invalid()
    chunks.push(encoder.encode(entry.header), oidBytes(oid))
  }
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const content = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.byteLength }
  return addObject(objects, "tree", content, algorithm)
}

function pendingFile(item: SourceFile, fields: string[]) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return invalid()
  if (Object.keys(item).length !== fields.length || fields.some(field => !Object.hasOwn(item, field))) return invalid()
  const path = validateWorkspaceRevisionPath(item.path)
  const mode = item.mode
  if (typeof mode !== "number" || !backend.revisionSnapshotMode(mode)) return invalid()
  const source = item.data
  if (!(source instanceof Uint8Array) || !backend.revisionSnapshotSize(source.byteLength, 0)) return invalid()
  return { path, mode, source }
}

function normalizeFiles(files: SourceFile[], plan: RevisionSnapshotIdentity) {
  if (!Array.isArray(files) || !backend.revisionSnapshotCount(files.length)) return invalid()
  const metadata: { path: string; mode: number }[] = []
  const sources: Uint8Array[] = []
  let total = 0
  for (const item of files) {
    const { path, mode, source } = pendingFile(item, plan.fields)
    total += source.byteLength
    if (!backend.revisionSnapshotSize(0, total)) return invalid()
    metadata.push({ path, mode })
    sources.push(source)
  }
  const nodes = backend.revisionSnapshotTree(metadata)
  if (!nodes) return invalid()
  return { nodes, data: sources.map(source => new Uint8Array(source)) }
}

/** Build a deterministic Git snapshot for an immutable Stow revision without a worktree or subprocess. */
export async function buildWorkspaceRevisionSnapshot(
  bindingValue: WorkspaceRepositoryReceipt,
  parentCommit: string,
  revisionID: string,
  files: Array<{ path: string; mode: number; data: Uint8Array }>,
): Promise<WorkspaceCheckSnapshot> {
  const binding = parseWorkspaceRepositoryReceipt(bindingValue)
  const plan = backend.revisionSnapshotIdentity(parentCommit, binding.baseCommit.length, revisionID)
  if (!plan) return invalid()
  const { algorithm, schemaVersion, mode, worktreeChanges } = plan
  const input = normalizeFiles(files, plan)
  const objects = new Map<string, WorkspaceCheckGitObject>()
  const tree = await buildTree(input.nodes.length - 1, input, objects, algorithm)
  const commit = await addObject(objects, "commit", encoder.encode(plan.prefix + tree + plan.suffix), algorithm)
  const header = { schemaVersion, mode, worktreeChanges, workspaceRepository: binding }
  const verified = await verifyWorkspaceCheckSnapshot({
    ...header, commit, tree, objects: backend.revisionSnapshotOrder([...objects.keys()]).map(oid => objects.get(oid) ?? invalid()),
  })
  return { ...header, commit: verified.commit, tree: verified.tree, objects: verified.objects }
}
