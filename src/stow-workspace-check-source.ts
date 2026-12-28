import { baseBackend as backend } from "./blood/api-base"
import { Buffer } from "node:buffer"
import { buildWorkspaceRevisionSnapshot } from "./workspace-revision-snapshot"
import { verifyWorkspaceCheckSnapshot, type WorkspaceCheckSnapshot } from "./workspace-check-snapshot"
import type { WorkspaceRepositoryReceipt } from "./workspace-repository"

export interface StowCheckRevision {
  revisionID: string
  parentRevision: string | null
  files: Array<{ path: string; mode: number; data: Uint8Array }>
  checkSHA256?: string
}
interface SourceOptions {
  head(): Promise<string>
  read(revisionID: string): Promise<StowCheckRevision>
  base(binding: WorkspaceRepositoryReceipt): Promise<{ revisionID: string; snapshot: WorkspaceCheckSnapshot }>
}

/** Project private Git check inputs from immutable Stow revisions rooted in a verified repository import. */
export class StowWorkspaceCheckSource {
  constructor(private readonly options: SourceOptions) {}

  async head(binding: WorkspaceRepositoryReceipt) {
    const revisionID = await this.options.head()
    const { commit, tree } = await this.snapshot(revisionID, binding)
    return { revisionID, commit, tree }
  }

  async snapshot(revisionID: string, binding: WorkspaceRepositoryReceipt): Promise<WorkspaceCheckSnapshot> {
    const base = await this.options.base(binding)
    const [root, revisions] = await Promise.all([this.verifiedBase(base.snapshot, binding), this.lineage(revisionID, base.revisionID)])
    const original = revisions.shift()
    backend.stowHistory("original", Boolean(original))
    this.verifyOriginal(original as StowCheckRevision, root.files)
    return this.applyRevisions(binding, base.snapshot, revisions)
  }

  private async verifiedBase(snapshot: WorkspaceCheckSnapshot, binding: WorkspaceRepositoryReceipt) {
    const root = await verifyWorkspaceCheckSnapshot(snapshot)
    backend.stowHistory("binding", JSON.stringify(root.workspaceRepository) === JSON.stringify(binding) && root.commit === binding.baseCommit)
    return root
  }

  private verifyOriginal(original: StowCheckRevision, baseFiles: Array<{ path: string; mode: "100644" | "100755"; contentBase64: string }>): void {
    backend.stowHistory("original", original.parentRevision === null && original.files.length === baseFiles.length)
    const filesByPath = new Map(baseFiles.map(file => [file.path, file]))
    for (const file of original.files) {
      const tracked = filesByPath.get(file.path)
      const mode = Number.parseInt(tracked?.mode ?? "", 8) & 0o777
      backend.stowHistory("file", Boolean(tracked && mode === file.mode && Buffer.from(file.data).toString("base64") === tracked.contentBase64))
      filesByPath.delete(file.path)
    }
  }

  private async applyRevisions(binding: WorkspaceRepositoryReceipt, base: WorkspaceCheckSnapshot, revisions: StowCheckRevision[]): Promise<WorkspaceCheckSnapshot> {
    return revisions.reduce(async (pending, revision) => {
      const snapshot = await pending
      const next = await buildWorkspaceRevisionSnapshot(binding, snapshot.commit, revision.revisionID, revision.files)
      if (backend.stowHistory("publication", Boolean(revision.checkSHA256)) === "apply") return next
      backend.stowHistory("tree", next.tree === snapshot.tree)
      return snapshot
    }, Promise.resolve(base))
  }

  private async lineage(revisionID: string, baseRevision: string) {
    const revisions = await this.readLineage(revisionID, baseRevision, { seen: new Set(), count: 0, total: 0 })
    return revisions.reverse()
  }

  private async readLineage(parent: string | null, baseRevision: string, limits: { seen: Set<string>; count: number; total: number }): Promise<StowCheckRevision[]> {
    const id = parent ?? ""
    backend.stowHistory("read", Boolean(id) && !limits.seen.has(id), limits.count)
    const revision: StowCheckRevision = await this.options.read(id)
    backend.stowHistory("identity", revision.revisionID === id)
    limits.total += revision.files.reduce((sum, file) => sum + file.data.byteLength, 0)
    if (backend.stowHistory("bytes", id === baseRevision, limits.total) === "base") return [revision]
    limits.seen.add(id)
    limits.count++
    return [revision, ...await this.readLineage(revision.parentRevision, baseRevision, limits)]
  }
}
