import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { backend } from "./blood/backend"
import type { WorkspaceRepositoryReceipt } from "./workspace-repository"

export const WORKSPACE_BASE_CHECK_HEAD_PATH = "/workspace/checks/base/head"
export const WORKSPACE_BASE_CHECK_SNAPSHOT_PATH = "/workspace/checks/base/snapshot"

export const WORKSPACE_CHECK_SNAPSHOT_LIMITS = {
  objects: 4096, files: 2048, objectBytes: 4 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024, wireBytes: 48 * 1024 * 1024, depth: 32, pathBytes: 240,
} as const

export interface WorkspaceCheckGitObject { oid: string; type: "commit" | "tree" | "blob"; contentBase64: string }
export interface WorkspaceCheckSnapshot {
  schemaVersion: 1
  mode: "committed_only"
  worktreeChanges: "unverified"
  workspaceRepository: WorkspaceRepositoryReceipt
  commit: string
  tree: string
  objects: WorkspaceCheckGitObject[]
}
export interface WorkspaceCheckCodeFile { path: string; mode: "100644" | "100755"; contentBase64: string }
type WorkspaceCheckSymlink = { path: string; target: string }
export type WorkspaceCheckSnapshotHeader = Omit<WorkspaceCheckSnapshot, "objects">
export type WorkspaceCheckSnapshotIdentity = WorkspaceCheckSnapshotHeader & { snapshotSHA256: string }
export interface VerifiedWorkspaceCheckSnapshot extends WorkspaceCheckSnapshot {
  files: WorkspaceCheckCodeFile[]
  symlinks: WorkspaceCheckSymlink[]
  canonicalJSON: string
  snapshotSHA256: string
}

export class WorkspaceCheckSnapshotError extends Error {
  readonly code = "INVALID_WORKSPACE_CHECK_SNAPSHOT"
  constructor() { super("Committed workspace snapshot is invalid, unsupported or exceeds inspection limits."); this.name = "WorkspaceCheckSnapshotError" }
}
function invalid(): never { throw new WorkspaceCheckSnapshotError() }
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const oid = (value: unknown, length?: number): string => {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) || (length && value.length !== length)) invalid()
  return value
}
function fields(value: unknown, names: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const result = value as Record<string, unknown>
  if (Object.keys(result).length !== names.length || names.some(name => !Object.hasOwn(result, name))) invalid()
  return result
}
function bytes(value: unknown): { text: string; data: Uint8Array } {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(WORKSPACE_CHECK_SNAPSHOT_LIMITS.objectBytes / 3)) invalid()
  const data = Buffer.from(value, "base64")
  if (data.length > WORKSPACE_CHECK_SNAPSHOT_LIMITS.objectBytes || data.toString("base64") !== value) invalid()
  return { text: value, data }
}
export async function workspaceCheckObjectOID(type: WorkspaceCheckGitObject["type"], content: Uint8Array, algorithm: "SHA-1" | "SHA-256"): Promise<string> {
  return objectDigest(type, content, algorithm)
}

function objectDigest(type: WorkspaceCheckGitObject["type"], content: Uint8Array, algorithm: "SHA-1" | "SHA-256") {
  return createHash(algorithm.toLowerCase().replace("-", "")).update(`${type} ${content.byteLength}\0`).update(content).digest("hex")
}

type TreeMode = "40000" | WorkspaceCheckCodeFile["mode"] | "120000"
type TreeEntry = { mode: TreeMode; name: string; oid: string }

function validTreeName(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !/[\x00-\x1f\x7f\\/:]/.test(name) && name.toLowerCase() !== ".git"
}

function unwrap<T>(result: { ok: boolean; value: T | null }): T {
  if (!result.ok || result.value === null) invalid()
  return result.value
}

/** Raw tree framing shared by the bounded reader and complete graph verifier. */
export function workspaceCheckTreeEntries(data: Uint8Array, oidLength: number): TreeEntry[] {
  return unwrap(backend.workspaceCheckTreeEntries<TreeEntry[]>(Buffer.from(data).toString("base64"), oidLength))
}

export function parseWorkspaceCheckSnapshotHeader(value: unknown): WorkspaceCheckSnapshotHeader {
  return unwrap(backend.parseWorkspaceCheckSnapshotHeader<WorkspaceCheckSnapshotHeader>(value))
}

type Node = { type: "blob"; size: number; linkBytes?: Uint8Array } | { type: "commit" | "tree"; data: Uint8Array }
type FileEntry = Omit<WorkspaceCheckCodeFile, "contentBase64"> & { oid: string }

function graphNode(type: WorkspaceCheckGitObject["type"], data: Uint8Array): Node {
  if (type !== "blob") return { type, data }
  return { type, size: data.byteLength, linkBytes: data.byteLength <= WORKSPACE_CHECK_SNAPSHOT_LIMITS.pathBytes ? data : undefined }
}

/** Retain tree, commit and potential link target bytes while verifying the stream. */
export class WorkspaceCheckGraph {
  private readonly nodes = new Map<string, Node>()
  private total = 0

  constructor(private readonly header: WorkspaceCheckSnapshotHeader) {}

  add(value: unknown): WorkspaceCheckGitObject {
    const entry = fields(value, ["oid", "type", "contentBase64"])
    const id = oid(entry.oid, this.header.commit.length)
    if (entry.type !== "commit" && entry.type !== "tree" && entry.type !== "blob") invalid()
    const content = bytes(entry.contentBase64)
    this.total += content.data.byteLength
    if (this.total > WORKSPACE_CHECK_SNAPSHOT_LIMITS.totalBytes || this.nodes.has(id) || this.nodes.size >= WORKSPACE_CHECK_SNAPSHOT_LIMITS.objects) invalid()
    const object: WorkspaceCheckGitObject = { oid: id, type: entry.type, contentBase64: content.text }
    if (objectDigest(object.type, content.data, id.length === 40 ? "SHA-1" : "SHA-256") !== id) invalid()
    this.nodes.set(id, graphNode(object.type, content.data))
    return object
  }

  finish() { return treeFiles(this.header, this.nodes) }
}

function linkTarget(data: Uint8Array | undefined): string {
  if (!data?.length) invalid()
  try { return decoder.decode(data) } catch { return invalid() }
}

/** Each hop must resolve against the selected tree, with a regular file at the end. */
function verifyLink({ path, target }: WorkspaceCheckSymlink, paths: Map<string, TreeMode>): void {
  const directory = path.split("/").slice(0, -1)
  const parts = target.split("/")
  const name = parts.pop()
  if (name === undefined || !validTreeName(name)) invalid()
  for (const part of parts) {
    if (part === ".") continue
    if (part === "..") {
      if (directory.pop() === undefined) invalid()
    } else {
      directory.push(part)
      if (paths.get(directory.join("/")) !== "40000") invalid()
    }
  }
  const mode = paths.get([...directory, name].join("/"))
  if (mode !== "100644" && mode !== "100755") invalid()
}

function recordTreePath(paths: Map<string, TreeMode>, prefix: string, { name, mode }: TreeEntry): string {
  const path = prefix ? `${prefix}/${name}` : name
  if ((!prefix && name.toLowerCase() === ".stow") || encoder.encode(path).length > WORKSPACE_CHECK_SNAPSHOT_LIMITS.pathBytes || paths.has(path)) invalid()
  paths.set(path, mode)
  return path
}

function treeFiles({ commit, tree }: WorkspaceCheckSnapshotHeader, graph: Map<string, Node>) {
  const selected = graph.get(commit)
  if (selected?.type !== "commit") invalid()
  const lineEnd = selected.data.indexOf(10)
  if (lineEnd < 0 || decoder.decode(selected.data.subarray(0, lineEnd)) !== `tree ${tree}`) invalid()
  const used = new Set([commit]), paths = new Map<string, TreeMode>(), active = new Set<string>()
  const files: FileEntry[] = []
  const symlinks: WorkspaceCheckSymlink[] = []
  let entries = 0, expandedBytes = 0
  const addBlob = (path: string, mode: WorkspaceCheckCodeFile["mode"] | "120000", id: string) => {
    const child = graph.get(id)
    if (child?.type !== "blob" || files.length + symlinks.length >= WORKSPACE_CHECK_SNAPSHOT_LIMITS.files) invalid()
    expandedBytes += child.size
    if (expandedBytes > WORKSPACE_CHECK_SNAPSHOT_LIMITS.totalBytes) invalid()
    used.add(id)
    if (mode === "120000") symlinks.push({ path, target: linkTarget(child.linkBytes) })
    else files.push({ path, mode, oid: id })
  }
  const walk = (id: string, prefix: string, depth: number) => {
    if (depth > WORKSPACE_CHECK_SNAPSHOT_LIMITS.depth || active.has(id)) invalid()
    const node = graph.get(id)
    if (node?.type !== "tree") invalid()
    used.add(id); active.add(id)
    for (const entry of workspaceCheckTreeEntries(node.data, commit.length)) {
      if (++entries > WORKSPACE_CHECK_SNAPSHOT_LIMITS.objects + WORKSPACE_CHECK_SNAPSHOT_LIMITS.files) invalid()
      const { mode, oid: childOID } = entry
      const path = recordTreePath(paths, prefix, entry)
      if (mode === "40000") walk(childOID, path, depth + 1)
      else addBlob(path, mode, childOID)
    }
    active.delete(id)
  }
  walk(tree, "", 0)
  if (used.size !== graph.size) invalid()
  for (const link of symlinks) verifyLink(link, paths)
  return { files, symlinks }
}

/**
 * Validate the entire raw object graph; no Git/worktree interpretation occurs.
 * Symlinks are rejected unless the caller explicitly proves it can preserve
 * them (checker staging, check export, source restore): a Stow-backed consumer
 * has no way to store a link, so accepting one there would silently drop it.
 */
export async function verifyWorkspaceCheckSnapshot(value: unknown, options: { regularFilesOnly?: boolean } = {}): Promise<VerifiedWorkspaceCheckSnapshot> {
  return unwrap(backend.verifyWorkspaceCheckSnapshot<VerifiedWorkspaceCheckSnapshot>({
    snapshot: value,
    regularFilesOnly: options.regularFilesOnly ?? true,
  }))
}
