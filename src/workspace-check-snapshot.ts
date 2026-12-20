import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"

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

/** Never open a caller path on the host or follow a staged link. */
export function workspaceCheckStdin(snapshot: VerifiedWorkspaceCheckSnapshot, path: string): Uint8Array<ArrayBuffer> {
  const file = snapshot.files.find(entry => entry.path === path)
  if (!file || file.contentBase64.length > 87384) throw new Error("Invalid check stdin")
  const bytes = Buffer.from(file.contentBase64, "base64")
  if (bytes.byteLength > 65536) throw new Error("Invalid check stdin")
  return bytes
}

export class WorkspaceCheckSnapshotError extends Error {
  readonly code = "INVALID_WORKSPACE_CHECK_SNAPSHOT"
  constructor() { super("Committed workspace snapshot is invalid, unsupported or exceeds inspection limits."); this.name = "WorkspaceCheckSnapshotError" }
}
function invalid(): never { throw new WorkspaceCheckSnapshotError() }
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("")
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

function validTreeMode(mode: string): mode is TreeMode {
  return mode === "40000" || mode === "100644" || mode === "100755" || mode === "120000"
}

function validTreeName(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !/[\x00-\x1f\x7f\\/:]/.test(name) && name.toLowerCase() !== ".git"
}

/** Raw tree framing shared by the bounded reader and complete graph verifier. */
export function workspaceCheckTreeEntries(data: Uint8Array, oidLength: number): TreeEntry[] {
  if (oidLength !== 40 && oidLength !== 64) invalid()
  const result: TreeEntry[] = []
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(32, offset), end = data.indexOf(0, space + 1)
    if (space < offset || end < space || end + 1 + oidLength / 2 > data.length) invalid()
    const mode = decoder.decode(data.subarray(offset, space)), name = decoder.decode(data.subarray(space + 1, end))
    if (!validTreeMode(mode) || !validTreeName(name)) invalid()
    result.push({ mode, name, oid: hex(data.subarray(end + 1, end + 1 + oidLength / 2)) })
    if (result.length > WORKSPACE_CHECK_SNAPSHOT_LIMITS.objects + WORKSPACE_CHECK_SNAPSHOT_LIMITS.files) invalid()
    offset = end + 1 + oidLength / 2
  }
  return result
}

const headerKeys = ["schemaVersion", "mode", "worktreeChanges", "workspaceRepository", "commit", "tree"]

export function parseWorkspaceCheckSnapshotHeader(value: unknown): WorkspaceCheckSnapshotHeader {
  const body = fields(value, headerKeys)
  if (body.schemaVersion !== 1 || body.mode !== "committed_only" || body.worktreeChanges !== "unverified") invalid()
  const workspaceRepository = parseWorkspaceRepositoryReceipt(body.workspaceRepository)
  const commit = oid(body.commit), tree = oid(body.tree, commit.length)
  if (workspaceRepository.baseCommit.length !== commit.length) invalid()
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository, commit, tree }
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
  const { objects: raw, ...rest } = fields(value, [...headerKeys, "objects"])
  const header = parseWorkspaceCheckSnapshotHeader(rest)
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > WORKSPACE_CHECK_SNAPSHOT_LIMITS.objects) invalid()
  const graph = new WorkspaceCheckGraph(header)
  const objects = raw.map(item => graph.add(item))
  const contents = new Map(objects.map(object => [object.oid, object.contentBase64]))
  const staged = graph.finish()
  if ((options.regularFilesOnly ?? true) && staged.symlinks.length) invalid()
  const files = staged.files.map(({ path, mode, oid: id }) => ({ path, mode, contentBase64: contents.get(id) ?? invalid() }))
  objects.sort((left, right) => left.oid < right.oid ? -1 : left.oid > right.oid ? 1 : 0)
  files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  const snapshot: WorkspaceCheckSnapshot = { ...header, objects }
  const canonicalJSON = JSON.stringify(snapshot)
  if (Buffer.byteLength(canonicalJSON) > WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes) invalid()
  const snapshotSHA256 = createHash("sha256").update(canonicalJSON).digest("hex")
  return { ...snapshot, files, symlinks: staged.symlinks, canonicalJSON, snapshotSHA256 }
}
