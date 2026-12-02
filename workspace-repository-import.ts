import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { readWorkspaceCheckSnapshot } from "./workspace-check-snapshot"
import { StowWorkspaceCheckSource, type StowCheckRevision } from "./src/stow-workspace-check-source"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./src/workspace-repository"
import type { WorkspaceRepositoryHost } from "./workspace-repository"
import { verifyWorkspaceCheckSnapshot } from "./src/workspace-check-snapshot"

export interface WorkspaceRepositoryImportFile {
  path: string
  mode: "100644" | "100755"
  data: Uint8Array
}

/** Narrow Stow write/read surface used by trusted repository import. */
export interface WorkspaceRepositoryImportStore {
  create(files: Array<{ path: string; data: Uint8Array; executable: boolean }>, candidateRevisionID: string): Promise<{ status: string; revisionID?: string }>
  head(): Promise<string | null>
  read(revisionID: string): Promise<StowCheckRevision>
}

export interface WorkspaceRepositoryImportResult {
  binding: WorkspaceRepositoryReceipt
  revisionID: string
  commit: string
  tree: string
  snapshotSHA256: string
  files: WorkspaceRepositoryImportFile[]
  reused: boolean
}

export function workspaceRepositoryImportRevisionID(
  binding: WorkspaceRepositoryReceipt, commit: string, tree: string, snapshotSHA256: string,
): string {
  const identity = JSON.stringify({ schemaVersion: 1, binding, commit, tree, snapshotSHA256 })
  const bytes = createHash("sha256").update(identity).digest().subarray(0, 16)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function sameImportedFiles(revision: StowCheckRevision, files: WorkspaceRepositoryImportFile[]): boolean {
  if (revision.parentRevision !== null || revision.files.length !== files.length) return false
  const expected = new Map(files.map(file => [file.path, file]))
  for (const file of revision.files) {
    const source = expected.get(file.path)
    if (!source || file.mode !== (Number.parseInt(source.mode, 8) & 0o777) || Buffer.compare(Buffer.from(file.data), Buffer.from(source.data)) !== 0) return false
    expected.delete(file.path)
  }
  return expected.size === 0
}

function validRevisionLink(revision: StowCheckRevision, expectedID: string): boolean {
  return revision.revisionID === expectedID && (revision.parentRevision === null || /^[0-9a-f-]{36}$/i.test(revision.parentRevision))
}

async function commitOrReuse(
  store: WorkspaceRepositoryImportStore, files: WorkspaceRepositoryImportFile[], candidateRevisionID: string,
): Promise<{ revisionID: string; reused: boolean }> {
  let revisionID = await store.head()
  let reused = revisionID !== null
  if (revisionID !== null) return { revisionID: candidateRevisionID, reused }
  try {
    const created = await store.create(files.map(file => ({ path: file.path, data: file.data, executable: file.mode === "100755" })), candidateRevisionID)
    if (created.status === "committed" && created.revisionID === candidateRevisionID) return { revisionID: candidateRevisionID, reused: false }
    revisionID = await store.head()
    if (!revisionID) throw new Error("Stow did not commit the expected imported Git root")
    await verifyRootAncestry(store, revisionID, candidateRevisionID, files)
    return { revisionID: candidateRevisionID, reused: true }
  } catch (cause) {
    // A lost acknowledgement is recoverable only when the deterministic root
    // is still present with exact bytes in the live committed ancestry.
    revisionID = await store.head()
    if (!revisionID) throw cause
    await verifyRootAncestry(store, revisionID, candidateRevisionID, files)
    reused = true
  }
  return { revisionID: candidateRevisionID, reused }
}

async function verifyRootAncestry(
  store: WorkspaceRepositoryImportStore, head: string, root: string, files: WorkspaceRepositoryImportFile[],
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(head)) throw new Error("Stow head identity is invalid")
  const seen = new Set<string>()
  let cursor: string | null = head, count = 0, total = 0
  while (cursor && count < 64 && !seen.has(cursor)) {
    seen.add(cursor)
    const revision = await store.read(cursor)
    if (!validRevisionLink(revision, cursor)) throw new Error("Stow returned a different or malformed revision identity")
    total += revision.files.reduce((sum, file) => sum + file.data.byteLength, 0)
    if (total > 4 * 1024 * 1024) throw new Error("Stow import ancestry exceeds its byte limit")
    if (cursor === root) {
      if (!sameImportedFiles(revision, files)) throw new Error("Stow root conflicts with the verified Git import")
      return
    }
    cursor = revision.parentRevision
    count++
  }
  throw new Error("Expected imported Git root is not in the live Stow ancestry")
}

async function verifyCommittedImport(options: {
  store: WorkspaceRepositoryImportStore
  revisionID: string
  binding: WorkspaceRepositoryReceipt
  snapshot: Awaited<ReturnType<typeof readWorkspaceCheckSnapshot>>
  files: WorkspaceRepositoryImportFile[]
}): Promise<string> {
  const { store, revisionID, binding, snapshot, files } = options
  if (!/^[0-9a-f-]{36}$/i.test(revisionID)) throw new Error("Stow head identity is invalid")
  const head = await store.head()
  if (!head) throw new Error("Stow import head is unavailable")
  await verifyRootAncestry(store, head, revisionID, files)
  const source = new StowWorkspaceCheckSource({
    head: async () => {
      const current = await store.head()
      if (!current) throw new Error("Stow import head is unavailable")
      return current
    },
    read: id => store.read(id), base: async () => ({ revisionID, snapshot }),
  })
  if (await store.head() !== head) throw new Error("Stow head changed during repository import")
  const stowSnapshot = await source.snapshot(revisionID, binding)
  return (await verifyWorkspaceCheckSnapshot(stowSnapshot)).snapshotSHA256
}

/** Materialize the selected Git base, then commit and re-read its verified bytes in Stow. */
export async function importWorkspaceRepository(options: {
  host: WorkspaceRepositoryHost
  workspace: string
  store: WorkspaceRepositoryImportStore
}): Promise<WorkspaceRepositoryImportResult> {
  const binding = parseWorkspaceRepositoryReceipt(await options.host.prepare())
  const snapshot = await readWorkspaceCheckSnapshot(options.workspace, binding, binding.baseCommit)
  const verified = await verifyWorkspaceCheckSnapshot(snapshot)
  if (JSON.stringify(verified.workspaceRepository) !== JSON.stringify(binding) || verified.commit !== binding.baseCommit) {
    throw new Error("Imported Git base did not match the selected repository binding")
  }
  const files = verified.files.map(file => ({
    path: file.path,
    mode: file.mode,
    data: Buffer.from(file.contentBase64, "base64"),
  }))
  const candidateRevisionID = workspaceRepositoryImportRevisionID(binding, verified.commit, verified.tree, verified.snapshotSHA256)
  const { revisionID, reused } = await commitOrReuse(options.store, files, candidateRevisionID)
  const stowSHA256 = await verifyCommittedImport({ store: options.store, revisionID, binding, snapshot, files })
  if (stowSHA256 !== verified.snapshotSHA256) throw new Error("Stow import differs from the verified Git snapshot")
  return {
    binding,
    revisionID,
    commit: verified.commit,
    tree: verified.tree,
    snapshotSHA256: verified.snapshotSHA256,
    files: files.map(file => ({ ...file, data: new Uint8Array(file.data) })),
    reused,
  }
}
