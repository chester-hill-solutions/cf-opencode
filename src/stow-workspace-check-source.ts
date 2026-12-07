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
    if (!original) throw new Error("Invalid workspace import")
    this.verifyOriginal(original, root.files)
    return this.applyRevisions(binding, base.snapshot, revisions)
  }

  private async verifiedBase(snapshot: WorkspaceCheckSnapshot, binding: WorkspaceRepositoryReceipt) {
    const root = await verifyWorkspaceCheckSnapshot(snapshot, { regularFilesOnly: true })
    if (JSON.stringify(root.workspaceRepository) !== JSON.stringify(binding) || root.commit !== binding.baseCommit) {
      throw new Error("Workspace import does not match the bound Git commit")
    }
    return root
  }

  private verifyOriginal(original: StowCheckRevision, baseFiles: Array<{ path: string; mode: "100644" | "100755"; contentBase64: string }>): void {
    if (original.parentRevision !== null || original.files.length !== baseFiles.length) throw new Error("Invalid workspace import")
    const filesByPath = new Map(baseFiles.map(file => [file.path, file]))
    for (const file of original.files) {
      const tracked = filesByPath.get(file.path)
      const mode = Number.parseInt(tracked?.mode ?? "", 8) & 0o777
      if (!tracked || mode !== file.mode || Buffer.from(file.data).toString("base64") !== tracked.contentBase64) {
        throw new Error("Original Stow revision differs from the bound Git tree")
      }
      filesByPath.delete(file.path)
    }
  }

  private async applyRevisions(binding: WorkspaceRepositoryReceipt, base: WorkspaceCheckSnapshot, revisions: StowCheckRevision[]): Promise<WorkspaceCheckSnapshot> {
    return revisions.reduce(async (pending, revision) => {
      const snapshot = await pending
      const next = await buildWorkspaceRevisionSnapshot(binding, snapshot.commit, revision.revisionID, revision.files)
      if (!revision.checkSHA256) return next
      if (next.tree !== snapshot.tree) throw new Error("Native check publication changed repository content")
      return snapshot
    }, Promise.resolve(base))
  }

  private async lineage(revisionID: string, baseRevision: string) {
    const revisions = await this.readLineage(revisionID, baseRevision, { seen: new Set(), count: 0, total: 0 })
    return revisions.reverse()
  }

  private async readLineage(id: string | null, baseRevision: string, limits: { seen: Set<string>; count: number; total: number }): Promise<StowCheckRevision[]> {
    if (!id || limits.seen.has(id) || limits.count >= 64) throw new Error("Workspace check history does not reach its imported Git base within the limit")
    const revision: StowCheckRevision = await this.options.read(id)
    if (revision.revisionID !== id) throw new Error("Stow returned a different revision")
    limits.total += revision.files.reduce((sum, file) => sum + file.data.byteLength, 0)
    if (limits.total > 4 * 1024 * 1024) throw new Error("Workspace check history exceeds its byte limit")
    if (id === baseRevision) return [revision]
    limits.seen.add(id)
    limits.count++
    return [revision, ...await this.readLineage(revision.parentRevision, baseRevision, limits)]
  }
}
