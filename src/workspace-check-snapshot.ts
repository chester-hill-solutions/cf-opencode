import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { checkerBackend as backend } from "./blood/api-snapshot-graph"
import type { WorkspaceRepositoryReceipt } from "./workspace-repository"

export const WORKSPACE_BASE_CHECK_HEAD_PATH = "/workspace/checks/base/head"
export const WORKSPACE_BASE_CHECK_SNAPSHOT_PATH = "/workspace/checks/base/snapshot"

const gates = backend.workspaceCheckGraph
const policy = gates.policy()
const forbidden = new Set(policy.forbidden)
const { objects, files, objectBytes, totalBytes, wireBytes, depth, pathBytes } = policy
export const WORKSPACE_CHECK_SNAPSHOT_LIMITS = { objects, files, objectBytes, totalBytes, wireBytes, depth, pathBytes } as const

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
function oid(value: unknown, length: number): string {
  if (typeof value !== "string" || value.length > policy.oidMax || !gates.oid(value, length)) invalid()
  return value
}
function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const result = value as Record<string, unknown>
  const names = policy.fields
  if (Object.keys(result).length !== names.length || names.some(name => !Object.hasOwn(result, name))) invalid()
  return result
}
function bytes(value: unknown): { text: string; data: Uint8Array } {
  if (typeof value !== "string" || !gates.encoded(value.length)) invalid()
  const data = Buffer.from(value, "base64")
  if (!gates.decoded(data.length) || data.toString("base64") !== value) invalid()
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
  if (type !== policy.blob) return { type, data }
  return { type, size: data.byteLength, linkBytes: gates.link(data.byteLength) ? data : undefined }
}

/** Retain tree, commit and potential link target bytes while verifying the stream. */
export class WorkspaceCheckGraph {
  private readonly nodes = new Map<string, Node>()
  private total = 0

  constructor(private readonly header: WorkspaceCheckSnapshotHeader) {}

  add(value: unknown): WorkspaceCheckGitObject {
    const entry = fields(value)
    const id = oid(entry.oid, this.header.commit.length)
    if (entry.type !== policy.commit && entry.type !== policy.tree && entry.type !== policy.blob) invalid()
    const content = bytes(entry.contentBase64)
    this.total += content.data.byteLength
    if (!gates.object(this.total, this.nodes.has(id), this.nodes.size)) invalid()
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

function linkName(name: string | undefined): string {
  if (!name || name === policy.current || name === policy.parent || name.toLowerCase() === policy.metadata) invalid()
  for (let index = 0; index < name.length; index++) {
    if (forbidden.has(name.charCodeAt(index))) invalid()
  }
  return name
}

/** Each hop must resolve against the selected tree, with a regular file at the end. */
function verifyLink({ path, target }: WorkspaceCheckSymlink, paths: Map<string, TreeMode>): void {
  const directory = path.split("/").slice(0, -1)
  const parts = target.split("/")
  const name = linkName(parts.pop())
  for (const part of parts) {
    if (part === policy.current) continue
    if (part === policy.parent) {
      if (directory.pop() === undefined) invalid()
    } else {
      directory.push(part)
      if (paths.get(directory.join("/")) !== policy.directory) invalid()
    }
  }
  const mode = paths.get([...directory, name].join("/"))
  if (mode === undefined || !policy.regular.includes(mode)) invalid()
}

function recordTreePath(paths: Map<string, TreeMode>, prefix: string, { name, mode }: TreeEntry): string {
  const path = prefix ? `${prefix}/${name}` : name
  if (!gates.path(!prefix, name.toLowerCase() === policy.reserved, encoder.encode(path).length, paths.has(path))) invalid()
  paths.set(path, mode)
  return path
}

function treeFiles({ commit, tree }: WorkspaceCheckSnapshotHeader, graph: Map<string, Node>) {
  const selected = graph.get(commit)
  if (selected?.type !== policy.commit) invalid()
  const lineEnd = selected.data.indexOf(policy.newline)
  if (lineEnd < 0 || decoder.decode(selected.data.subarray(0, lineEnd)) !== `${policy.treePrefix}${tree}`) invalid()
  const used = new Set([commit]), paths = new Map<string, TreeMode>(), active = new Set<string>()
  const files: FileEntry[] = []
  const symlinks: WorkspaceCheckSymlink[] = []
  let entries = 0, expandedBytes = 0
  const addBlob = (path: string, mode: WorkspaceCheckCodeFile["mode"] | "120000", id: string) => {
    const child = graph.get(id)
    if (child?.type !== policy.blob || !gates.blob(files.length + symlinks.length, expandedBytes + child.size)) invalid()
    expandedBytes += child.size
    used.add(id)
    if (mode === policy.symlink) symlinks.push({ path, target: linkTarget(child.linkBytes) })
    else files.push({ path, mode, oid: id })
  }
  const walk = (id: string, prefix: string, depth: number) => {
    if (!gates.walk(depth, active.has(id))) invalid()
    const node = graph.get(id)
    if (node?.type !== policy.tree) invalid()
    used.add(id); active.add(id)
    for (const entry of workspaceCheckTreeEntries(node.data, commit.length)) {
      if (!gates.entries(++entries)) invalid()
      const { mode, oid: childOID } = entry
      const path = recordTreePath(paths, prefix, entry)
      if (mode === policy.directory) walk(childOID, path, depth + 1)
      else addBlob(path, mode, childOID)
    }
    active.delete(id)
  }
  walk(tree, "", 0)
  if (!gates.complete(used.size, graph.size)) invalid()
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
