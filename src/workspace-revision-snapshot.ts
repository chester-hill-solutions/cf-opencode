import { Buffer } from "node:buffer"
import {
  verifyWorkspaceCheckSnapshot, WORKSPACE_CHECK_SNAPSHOT_LIMITS, workspaceCheckObjectOID,
  type WorkspaceCheckGitObject, type WorkspaceCheckSnapshot,
} from "./workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"

const MAX_FILES = 64
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 1024 * 1024
const MAX_PATH_BYTES = Math.min(512, WORKSPACE_CHECK_SNAPSHOT_LIMITS.pathBytes)
const MAX_DEPTH = Math.min(32, WORKSPACE_CHECK_SNAPSHOT_LIMITS.depth)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const encoder = new TextEncoder()

type FileRecord = { path: string; name: string; mode: "100644" | "100755"; data: Uint8Array }
type PendingFile = { path: string; name: string; mode: "100644" | "100755"; source: Uint8Array }
type TreeEntry = { name: string; mode: "40000" | "100644" | "100755"; oid: string }
type TreeNode = { files: FileRecord[]; directories: Map<string, TreeNode> }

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

function protectedPart(part: string): boolean {
  const folded = part.toLowerCase()
  return folded === ".git" || folded === ".stow" || folded === ".ssh" || folded === ".state" ||
    folded === "node_modules" || folded.startsWith(".env")
}

function validPathSyntax(value: unknown): value is string {
  if (typeof value !== "string" || hasUnpairedSurrogate(value)) return false
  return value.length > 0 && encoder.encode(value).byteLength <= MAX_PATH_BYTES && /^[A-Za-z0-9._/-]+$/.test(value) &&
    !value.startsWith("/") && !value.endsWith("/") && !value.includes("//")
}

export function validateWorkspaceRevisionPath(value: unknown): string {
  if (!validPathSyntax(value)) return invalid()
  const parts = value.split("/")
  if (parts.length > MAX_DEPTH || parts.some(part => part === "." || part === ".." || part.length > 255 || protectedPart(part))) return invalid()
  return value
}

function uniqueFileNames(files: Array<{ path: string }>): Map<string, string> {
  const names = new Map<string, string>()
  for (const file of files) {
    const folded = file.path.toLowerCase()
    const prior = names.get(folded)
    if (prior !== undefined) invalid()
    names.set(folded, file.path)
  }
  return names
}

function validateDirectories(files: Array<{ path: string }>, names: Map<string, string>): void {
  const directories = new Map<string, string>()
  for (const file of files) {
    const parts = file.path.split("/")
    for (let length = 1; length < parts.length; length++) {
      const prefix = parts.slice(0, length).join("/"), folded = prefix.toLowerCase()
      if (names.has(folded)) invalid()
      const prior = directories.get(folded)
      if (prior !== undefined && prior !== prefix) invalid()
      directories.set(folded, prefix)
    }
    if (directories.has(file.path.toLowerCase())) invalid()
  }
}

function validateFilePaths(files: Array<{ path: string }>): void {
  validateDirectories(files, uniqueFileNames(files))
}

function treeNode(): TreeNode {
  return { files: [], directories: new Map() }
}

function insertFile(root: TreeNode, file: FileRecord): void {
  const parts = file.path.split("/")
  let node = root
  for (const part of parts.slice(0, -1)) {
    let child = node.directories.get(part)
    if (!child) {
      child = treeNode()
      node.directories.set(part, child)
    }
    node = child
  }
  node.files.push(file)
}

function compareGitEntries(left: TreeEntry, right: TreeEntry): number {
  const leftBytes = encoder.encode(left.name + (left.mode === "40000" ? "/" : "\0"))
  const rightBytes = encoder.encode(right.name + (right.mode === "40000" ? "/" : "\0"))
  const length = Math.min(leftBytes.length, rightBytes.length)
  for (let index = 0; index < length; index++) {
    if (leftBytes[index] !== rightBytes[index]) return (leftBytes[index] ?? 0) - (rightBytes[index] ?? 0)
  }
  return leftBytes.length - rightBytes.length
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
  if (prior) {
    if (prior.type !== type || prior.contentBase64 !== contentBase64) invalid()
    return oid
  }
  if (objects.size >= WORKSPACE_CHECK_SNAPSHOT_LIMITS.objects) invalid()
  objects.set(oid, { oid, type, contentBase64 })
  return oid
}

async function buildTree(node: TreeNode, objects: Map<string, WorkspaceCheckGitObject>, algorithm: "SHA-1" | "SHA-256"): Promise<string> {
  const [files, directories] = await Promise.all([
    Promise.all(node.files.map(async file => ({ name: file.name, mode: file.mode, oid: await addObject(objects, "blob", file.data, algorithm) }))),
    Promise.all([...node.directories].map(async ([name, directory]) => ({ name, mode: "40000" as const, oid: await buildTree(directory, objects, algorithm) }))),
  ])
  const entries: TreeEntry[] = [...files, ...directories]
  entries.sort(compareGitEntries)
  const chunks: Uint8Array[] = []
  for (const entry of entries) chunks.push(encoder.encode(`${entry.mode} ${entry.name}\0`), oidBytes(entry.oid))
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const content = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.byteLength }
  return addObject(objects, "tree", content, algorithm)
}

function validateRevisionIdentity(binding: WorkspaceRepositoryReceipt, parentCommit: string, revisionID: string): "SHA-1" | "SHA-256" {
  if (!OID.test(parentCommit) || parentCommit.length !== binding.baseCommit.length || !UUID.test(revisionID)) return invalid()
  return parentCommit.length === 40 ? "SHA-1" : "SHA-256"
}

function fileRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const item = value as Record<string, unknown>
  if (Object.keys(item).length !== 3 || !Object.hasOwn(item, "path") || !Object.hasOwn(item, "mode") || !Object.hasOwn(item, "data")) return invalid()
  return item
}

function fileMode(value: unknown): "100644" | "100755" {
  if (value === 0o644) return "100644"
  if (value === 0o755) return "100755"
  return invalid()
}

function fileData(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength > MAX_FILE_BYTES) return invalid()
  return value
}

function pendingFile(value: unknown): PendingFile {
  const item = fileRecord(value), path = validateWorkspaceRevisionPath(item.path)
  return { path, name: path.slice(path.lastIndexOf("/") + 1), mode: fileMode(item.mode), source: fileData(item.data) }
}

function normalizeFiles(files: Array<{ path: string; mode: number; data: Uint8Array }>): FileRecord[] {
  if (!Array.isArray(files) || files.length > MAX_FILES) return invalid()
  const input: PendingFile[] = []
  let totalBytes = 0
  for (const value of files) {
    const item = pendingFile(value)
    totalBytes += item.source.byteLength
    if (totalBytes > MAX_TOTAL_BYTES) return invalid()
    input.push(item)
  }
  validateFilePaths(input)
  return input.map(file => ({ path: file.path, name: file.name, mode: file.mode, data: new Uint8Array(file.source) }))
}

/** Build a deterministic Git snapshot for an immutable Stow revision without a worktree or subprocess. */
export async function buildWorkspaceRevisionSnapshot(
  bindingValue: WorkspaceRepositoryReceipt,
  parentCommit: string,
  revisionID: string,
  files: Array<{ path: string; mode: number; data: Uint8Array }>,
): Promise<WorkspaceCheckSnapshot> {
  const binding = parseWorkspaceRepositoryReceipt(bindingValue)
  const algorithm = validateRevisionIdentity(binding, parentCommit, revisionID)
  const normalized = normalizeFiles(files)
  const root = treeNode()
  for (const file of normalized) insertFile(root, file)

  const objects = new Map<string, WorkspaceCheckGitObject>()
  const tree = await buildTree(root, objects, algorithm)
  const commitText = `tree ${tree}\nparent ${parentCommit}\nauthor Aboiteau Workspace <workspace@aboiteau.invalid> 0 +0000\ncommitter Aboiteau Workspace <workspace@aboiteau.invalid> 0 +0000\n\nWorkspace revision ${revisionID}\n`
  const commit = await addObject(objects, "commit", encoder.encode(commitText), algorithm)
  const verified = await verifyWorkspaceCheckSnapshot({
    schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository: binding,
    commit, tree, objects: [...objects.values()].sort((left, right) => left.oid < right.oid ? -1 : left.oid > right.oid ? 1 : 0),
  })
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository: binding,
    commit: verified.commit, tree: verified.tree, objects: verified.objects }
}
