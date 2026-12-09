import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { lchownSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { patchGit } from "./workspace-patch"
import { parseWorkspacePatch, type WorkspacePatchRevision } from "./src/workspace-patch"
import type { SourceRestoreResult } from "./src/workspace-source-checkpoint"

/**
 * Entry-class ownership for the composite workspace checkpoint.
 *
 * Stow owns regular files: Git modes 100644 and 100755. The Stow workspace
 * format stores a path, a mode (0644 or 0755) and bytes; it has no record for a
 * link target, so a symlink is never materialized there as an ordinary file.
 * The workspace archive is the Stow side of a checkpoint.
 *
 * Git owns symlinks (mode 120000) and any other entry class Stow cannot
 * represent. The source checkpoint captures the full Git tree, links included,
 * while the Stow revision can only hold the regular-file subset. On restore the
 * Stow side is laid down first and Git-owned entries are reconciled afterwards
 * from the verified source patch.
 *
 * A path is never claimed by both sides. A Stow-owned regular file occupying a
 * path that the Git checkpoint calls a symlink is a conflict: it is reported,
 * never converted. Reconciling a symlink never follows another symlink and
 * never writes through one.
 */
export type WorkspaceEntryOwner = "stow" | "git"

export class WorkspaceCompositeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkspaceCompositeError"
  }
}

const MAX_PATH_BYTES = 4096
const MAX_LINK_TARGET_BYTES = 4096
const MAX_OWNED_LINKS = 4096
const INDEX_LIST_LIMIT = 4 * 1024 * 1024

/**
 * Classify one Git mode. Both the full tree form (100644) and the bare
 * permission form (0644) are accepted; the type bits decide the owner and an
 * unknown type fails closed rather than defaulting to Stow.
 */
export function workspaceEntryOwner(mode: number): WorkspaceEntryOwner {
  if (!Number.isSafeInteger(mode) || mode < 0) throw new WorkspaceCompositeError("unsupported workspace entry mode")
  const type = mode & 0o170000
  const permissions = mode & 0o777
  if (type === 0o120000) return "git"
  if ((type === 0o100000 || type === 0) && (permissions === 0o644 || permissions === 0o755)) return "stow"
  throw new WorkspaceCompositeError("unsupported workspace entry mode " + mode.toString(8))
}

/** Split a captured tree into the Stow-owned regular files and the Git-owned entries. */
export function splitWorkspaceEntries<T extends { path: string; mode: number }>(entries: readonly T[]): { stow: T[]; git: T[] } {
  const stow: T[] = []
  const git: T[] = []
  for (const entry of entries) (workspaceEntryOwner(entry.mode) === "stow" ? stow : git).push(entry)
  return { stow, git }
}

export type GitOwnedReconcileResult = SourceRestoreResult

function skipped(reason: NonNullable<SourceRestoreResult["reason"]>,
  detail: Pick<SourceRestoreResult, "base" | "head" | "code"> = {}): SourceRestoreResult {
  return {
    status: "skipped", reason, created: 0, updated: 0, removed: 0, unchanged: 0,
    ...(detail.base === undefined ? {} : { base: detail.base }),
    ...(detail.head === undefined ? {} : { head: detail.head }),
    ...(detail.code === undefined ? {} : { code: detail.code }),
  }
}

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function safePath(path: string): string {
  if (path.length === 0 || Buffer.byteLength(path) > MAX_PATH_BYTES || hasControl(path) ||
    path.startsWith("/") || path.includes("\\")) {
    throw new WorkspaceCompositeError("Git-owned path is not a bounded relative path")
  }
  const parts = path.split("/")
  if (parts.some(part => part === "" || part === "." || part === ".." ||
    part.toLowerCase() === ".git" || part.toLowerCase() === ".stow")) {
    throw new WorkspaceCompositeError("Git-owned path is reserved or contains traversal")
  }
  return path
}

function linkTarget(target: string): string {
  if (target.length === 0 || Buffer.byteLength(target) > MAX_LINK_TARGET_BYTES || target.includes("\u0000")) {
    throw new WorkspaceCompositeError("Git-owned symlink target is invalid")
  }
  return target
}

function contained(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === "" || (!child.startsWith("..") && !isAbsolute(child))
}

function assertTargetInside(root: string, link: string, target: string): void {
  if (!contained(root, resolve(dirname(link), target))) {
    throw new WorkspaceCompositeError("Git-owned symlink target escapes the workspace")
  }
}

/**
 * Verify every parent component without following a link, creating missing
 * directories only when asked. Returns false when a parent is absent and
 * creation was not allowed, so a removal has nothing to do.
 */
function chown(path: string, owner?: { uid: number; gid: number }): void {
  if (!owner) return
  try { lchownSync(path, owner.uid, owner.gid) } catch { /* best effort */ }
}

function parents(root: string, path: string, create: boolean, owner?: { uid: number; gid: number }): boolean {
  let current = root
  for (const part of path.split("/").slice(0, -1)) {
    current = join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      if (!create) return false
      mkdirSync(current, { mode: 0o755 })
      chown(current, owner)
      stat = lstatSync(current)
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorkspaceCompositeError("Git-owned entry parent is not a real directory")
    }
  }
  return true
}

type IndexEntry = { mode: string; oid: string; path: string }

function indexHeader(header: string[]): { mode: string; oid: string } {
  const [mode, oid, stage] = header
  if (mode === undefined || oid === undefined || header.length !== 3 ||
    !/^[0-7]{6}$/.test(mode) || !/^[a-f0-9]{40,64}$/i.test(oid) || stage !== "0") {
    throw new WorkspaceCompositeError("Git index listing is malformed")
  }
  return { mode, oid }
}

/** Decode ls-files --stage -z on bytes; only Git-owned paths are decoded as text. */
function parseIndexListing(bytes: Uint8Array): IndexEntry[] {
  const entries: IndexEntry[] = []
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let offset = 0
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset)
    if (end < 0) throw new WorkspaceCompositeError("Git index listing is truncated")
    const tab = bytes.indexOf(9, offset)
    if (tab < 0 || tab > end) throw new WorkspaceCompositeError("Git index listing is malformed")
    const { mode, oid } = indexHeader(String.fromCharCode(...bytes.subarray(offset, tab)).split(" "))
    if (mode === "120000") entries.push({ mode, oid, path: safePath(decoder.decode(bytes.subarray(tab + 1, end))) })
    offset = end + 1
  }
  return entries
}

function batchRecord(output: Uint8Array, offset: number, expected: string, decoder: TextDecoder): { target: string; next: number } {
  const newline = output.indexOf(10, offset)
  if (newline < 0) throw new WorkspaceCompositeError("Git blob listing is truncated")
  const header = decoder.decode(output.subarray(offset, newline))
  const match = /^([a-f0-9]{40,64}) (blob|tree|commit) (\d+)$/i.exec(header)
  if (!match || match[1]?.toLowerCase() !== expected.toLowerCase() || match[2] !== "blob") {
    throw new WorkspaceCompositeError("Git did not return the expected symlink blob")
  }
  const size = Number(match[3])
  const start = newline + 1
  const end = start + size
  if (!Number.isSafeInteger(size) || size > MAX_LINK_TARGET_BYTES || end > output.length) {
    throw new WorkspaceCompositeError("Git symlink target exceeds its bound")
  }
  return { target: linkTarget(decoder.decode(output.subarray(start, end))), next: end + 1 }
}

/** Read blob contents through one bounded cat-file --batch call. */
async function readTargets(root: string, oids: string[]): Promise<Map<string, string>> {
  const targets = new Map<string, string>()
  if (oids.length === 0) return targets
  const input = new TextEncoder().encode(oids.join("\n") + "\n")
  const output = await patchGit(root, ["cat-file", "--batch"], { input, limit: oids.length * (MAX_LINK_TARGET_BYTES + 128) })
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let offset = 0
  for (const expected of oids) {
    const record = batchRecord(output, offset, expected, decoder)
    targets.set(expected, record.target)
    offset = record.next
  }
  return targets
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).trim()
}

/** Identity of the live index without following a link at its path. */
function indexState(path: string): string {
  try {
    const stat = lstatSync(path)
    return stat.size + ":" + stat.mtimeMs
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent"
    throw error
  }
}

/**
 * Reconcile Git-owned symlink entries after the Stow (regular-file) side has
 * been restored. The source patch is read into a scratch index, so the live
 * checkout, its index, refs and object database stay unchanged.
 *
 * The live HEAD must be exactly the checkpointed commit. A newer or older HEAD
 * means the restored workspace and the source checkpoint disagree, so nothing
 * is copied back over it; the caller reports the skip.
 */

interface GitOwnedPlan {
  remove: string[]
  create: Array<[string, string]>
  update: Array<[string, string]>
  unchanged: number
}

function optionalLstat(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** Read the checkpointed tree into a scratch index; the live index stays untouched. */
async function readGitOwned(root: string, scratch: string, revision: WorkspacePatchRevision,
  diff: Uint8Array<ArrayBuffer>): Promise<{ previous: Set<string>; owned: Map<string, string> }> {
  const objects = join(scratch, "objects")
  mkdirSync(objects, { mode: 0o700 })
  const env = {
    GIT_INDEX_FILE: join(scratch, "index"),
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(text(await patchGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]))),
  }
  await patchGit(root, ["read-tree", revision.base], { env })
  const previous = new Set(parseIndexListing(await patchGit(root, ["ls-files", "--stage", "-z"], { env, limit: INDEX_LIST_LIMIT })).map(entry => entry.path))
  if (diff.byteLength > 0) await patchGit(root, ["apply", "--cached", "--whitespace=nowarn", "-"], { env, input: diff })
  const final = parseIndexListing(await patchGit(root, ["ls-files", "--stage", "-z"], { env, limit: INDEX_LIST_LIMIT }))
  if (final.length > MAX_OWNED_LINKS) throw new WorkspaceCompositeError("Git-owned symlink count exceeds its bound")
  const targets = await readTargets(root, [...new Set(final.map(entry => entry.oid))])
  const owned = new Map<string, string>()
  for (const entry of final) {
    const target = targets.get(entry.oid)
    if (target === undefined) throw new WorkspaceCompositeError("Git symlink target is missing")
    owned.set(entry.path, target)
  }
  return { previous, owned }
}

/** Plan every change before writing: a conflict must leave the workspace as it was. */
function planGitOwned(root: string, previous: Set<string>, owned: Map<string, string>): GitOwnedPlan {
  const plan: GitOwnedPlan = { remove: [], create: [], update: [], unchanged: 0 }
  for (const path of previous) {
    if (owned.has(path) || !parents(root, path, false)) continue
    // A Stow-owned regular file is never removed for a Git-owned link entry.
    if (optionalLstat(join(root, path))?.isSymbolicLink()) plan.remove.push(path)
  }
  for (const [path, target] of owned) {
    const absolute = join(root, path)
    parents(root, path, false)
    assertTargetInside(root, absolute, target)
    const stat = optionalLstat(absolute)
    if (!stat) { plan.create.push([path, target]); continue }
    if (!stat.isSymbolicLink()) throw new WorkspaceCompositeError("Git-owned symlink path " + path + " is occupied by a non-symlink entry; refusing to convert it")
    if (readlinkSync(absolute) === target) { plan.unchanged++; continue }
    plan.update.push([path, target])
  }
  return plan
}

function applyGitOwned(root: string, owner: { uid: number; gid: number }, plan: GitOwnedPlan): void {
  for (const path of plan.remove) unlinkSync(join(root, path))
  for (const [path, target] of plan.create) {
    const absolute = join(root, path)
    parents(root, path, true, owner)
    symlinkSync(target, absolute)
    chown(absolute, owner)
  }
  for (const [path, target] of plan.update) {
    const absolute = join(root, path)
    const temporary = join(dirname(absolute), ".aboiteau-link-" + randomUUID())
    symlinkSync(target, temporary)
    renameSync(temporary, absolute)
  }
}

/**
 * Reconcile Git-owned symlink entries after the Stow (regular-file) side has
 * been restored. The source patch is read into a scratch index, so the live
 * checkout, its index, refs and object database stay unchanged.
 *
 * The live HEAD must be exactly the checkpointed commit. A newer or older HEAD
 * means the restored workspace and the source checkpoint disagree, so nothing
 * is copied back over it; the caller reports the skip.
 */
export async function reconcileGitOwnedEntries(input: { workspace: string; patch: Uint8Array<ArrayBuffer>; repository?: string }): Promise<GitOwnedReconcileResult> {
  const root = realpathSync(input.workspace)
  const rootStat = lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new WorkspaceCompositeError("workspace root is not a real directory")
  const head = text(await patchGit(root, ["rev-parse", "--verify", "HEAD"]))
  const { revision, diff } = parseWorkspacePatch(input.patch, input.repository)
  if (head !== revision.commit) return skipped("head_mismatch", { base: revision.commit, head })
  if (text(await patchGit(root, ["rev-parse", "--verify", revision.commit + "^{tree}"])) !== revision.tree) {
    return skipped("head_mismatch", { base: revision.commit, head, code: "tree_mismatch" })
  }
  const gitDir = text(await patchGit(root, ["rev-parse", "--absolute-git-dir"]))
  const before = indexState(join(gitDir, "index"))
  const scratch = mkdtempSync(join(tmpdir(), "aboiteau-composite-"))
  try {
    const { previous, owned } = await readGitOwned(root, scratch, revision, diff)
    const plan = planGitOwned(root, previous, owned)
    applyGitOwned(root, rootStat, plan)
    if (text(await patchGit(root, ["rev-parse", "--verify", "HEAD"])) !== head || indexState(join(gitDir, "index")) !== before) {
      throw new WorkspaceCompositeError("the live Git checkout changed while Git-owned entries were reconciled")
    }
    return { status: "reconciled", created: plan.create.length, updated: plan.update.length, removed: plan.remove.length, unchanged: plan.unchanged }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
