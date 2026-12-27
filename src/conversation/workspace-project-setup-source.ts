import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { workspaceProjectSetupSourceBackend as backend } from "../blood/api-workspace-project-setup-source"
import { WorkspaceCheckValidationError, type WorkspaceCheckIntent } from "../workspace-check"
import { workspaceCheckObjectOID, type VerifiedWorkspaceCheckSnapshot, type WorkspaceCheckGitObject, type WorkspaceCheckSnapshotIdentity } from "../workspace-check-snapshot"
import type { WorkspaceProjectSetupApproval, WorkspaceProjectSetupReport } from "../workspace-project-setup-report"

type TreeFile = { path: string; mode: "100644" | "100755"; oid: string }

export interface WorkspaceCheckSourceObserver {
  identity?(source: WorkspaceCheckSnapshotIdentity): void
  legacy(snapshot: VerifiedWorkspaceCheckSnapshot): Promise<void>
  stream(tree: { files: TreeFile[]; symlinks: { path: string; target: string }[] }): void
  object?(object: WorkspaceCheckGitObject): void
}

function requireSourceFile<T extends Pick<TreeFile, "path" | "mode">>(files: T[], path: string): T {
  const decision = backend.workspaceProjectSetupSourceRequireFile({
    files: files.map(file => ({ path: file.path, mode: file.mode })),
    path,
  })
  if (!decision.ok) throw new Error(decision.error)
  const file = files[decision.index]
  if (!file) throw new Error("project setup source input differs")
  return file
}

function assertPinnedBlob(bytes: string, digest: string, max: number): Buffer {
  const lengthGate = backend.workspaceProjectSetupSourceBlobLengthGate({ bytesLength: bytes.length, max })
  if (!lengthGate.ok) throw new Error(lengthGate.error)
  const content = Buffer.from(bytes, "base64")
  const contentGate = backend.workspaceProjectSetupSourceBlobContentGate({
    byteLength: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex"),
    digest,
    max,
  })
  if (!contentGate.ok) throw new Error(contentGate.error)
  return content
}

export function projectSetupSourceObserver(approval: WorkspaceProjectSetupApproval): WorkspaceCheckSourceObserver {
  const plan = backend.workspaceProjectSetupSourcePlan(approval)
  if (!plan.ok) throw new Error(plan.error)
  const { algorithm, commit, tree, repository, files } = plan
  const fileOids = files.map(file => file.oid)
  const seen = new Set<string>()
  return {
    identity(value) {
      const gate = backend.workspaceProjectSetupSourceIdentityGate({ commit, tree, repository, identity: value })
      if (!gate.ok) throw new Error(gate.error)
    },
    async legacy(snapshot) {
      const contents = files.map(file => {
        const selected = requireSourceFile(snapshot.files, file.name)
        return assertPinnedBlob(selected.contentBase64, file.digest, file.limit)
      })
      await Promise.all(files.map(async (file, index) => {
        const content = contents[index]
        if (!content) throw new Error("project setup source input differs")
        const oid = await workspaceCheckObjectOID("blob", content, algorithm)
        const gate = backend.workspaceProjectSetupSourceObjectOidGate({ expected: file.oid, actual: oid })
        if (!gate.ok) throw new Error(gate.error)
      }))
    },
    stream(treeData) {
      const treeFiles = treeData.files.map(entry => ({ path: entry.path, mode: entry.mode, oid: entry.oid }))
      for (const file of files) {
        const gate = backend.workspaceProjectSetupSourceStreamGate({
          files: treeFiles,
          path: file.name,
          expectedOid: file.oid,
          seen: seen.has(file.oid),
        })
        if (!gate.ok) throw new Error(gate.error)
      }
    },
    object(object) {
      const decision = backend.workspaceProjectSetupSourceObjectPlan({ type: object.type, oid: object.oid, oids: fileOids })
      if (!decision.ok) throw new Error(decision.error)
      for (const index of decision.indexes) {
        const file = files[index]
        if (!file) throw new Error("project setup source input differs")
        assertPinnedBlob(object.contentBase64, file.digest, file.limit)
        seen.add(file.oid)
      }
    },
  }
}

export function matchesProjectSetupIntent(intent: WorkspaceCheckIntent, report: WorkspaceProjectSetupReport): boolean {
  const decision = backend.workspaceProjectSetupSourceMatchesIntent({ intent, report })
  if (decision.kind === "invalid") throw new WorkspaceCheckValidationError()
  return decision.kind === "match"
}