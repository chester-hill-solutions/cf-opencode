import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { WORKSPACE_PROJECT_SETUP_LIMITS } from "../workspace-project-setup"
import { WORKSPACE_PROJECT_SETUP_TIMEOUT_MS, workspaceProjectSetupArgv, type WorkspaceProjectSetupApproval, type WorkspaceProjectSetupReport } from "../workspace-project-setup-report"
import { sameWorkspaceCheckRequest, type WorkspaceCheckIntent } from "../workspace-check"
import { workspaceCheckObjectOID, type VerifiedWorkspaceCheckSnapshot, type WorkspaceCheckGitObject, type WorkspaceCheckSnapshotIdentity } from "../workspace-check-snapshot"

type TreeFile = { path: string; mode: "100644" | "100755"; oid: string }

export interface WorkspaceCheckSourceObserver {
  identity?(source: WorkspaceCheckSnapshotIdentity): void
  legacy(snapshot: VerifiedWorkspaceCheckSnapshot): Promise<void>
  stream(tree: { files: TreeFile[]; symlinks: { path: string; target: string }[] }): void
  object?(object: WorkspaceCheckGitObject): void
}

function requireSourceFile<T extends Pick<TreeFile, "path" | "mode">>(files: T[], path: string): T {
  const matches = files.filter(file => file.path === path), file = matches[0]
  if (matches.length !== 1 || !file || file.mode !== "100644") throw new Error("project setup source input differs")
  return file
}

function assertPinnedBlob(bytes: string, digest: string, max: number) {
  if (bytes.length > 4 * Math.ceil(max / 3)) throw new Error("project setup source input exceeds limit")
  const content = Buffer.from(bytes, "base64")
  if (content.byteLength > max || createHash("sha256").update(content).digest("hex") !== digest) throw new Error("project setup source input differs")
  return content
}

export function projectSetupSourceObserver(approval: WorkspaceProjectSetupApproval): WorkspaceCheckSourceObserver {
  const { source } = approval.profile, { manifestOID, lockfileOID } = approval.inputs
  const files = [
    { name: "package.json", oid: manifestOID, digest: source.manifestSHA256, limit: WORKSPACE_PROJECT_SETUP_LIMITS.manifestBytes },
    { name: "bun.lock", oid: lockfileOID, digest: source.lockfileSHA256, limit: WORKSPACE_PROJECT_SETUP_LIMITS.lockfileBytes },
  ]
  const seen = new Set<string>()
  return {
    identity(value) {
      if (value.commit !== source.commit || value.tree !== source.tree || value.workspaceRepository.repository !== source.repository) {
        throw new Error("project setup source identity differs")
      }
    },
    async legacy(snapshot) {
      const algorithm = source.commit.length === 40 ? "SHA-1" : "SHA-256"
      await Promise.all(files.map(async file => {
        const content = assertPinnedBlob(requireSourceFile(snapshot.files, file.name).contentBase64, file.digest, file.limit)
        if (await workspaceCheckObjectOID("blob", content, algorithm) !== file.oid) throw new Error("project setup source input object differs")
      }))
    },
    stream(tree) {
      for (const file of files) {
        if (requireSourceFile(tree.files, file.name).oid !== file.oid || !seen.has(file.oid)) throw new Error("project setup source input was not observed")
      }
    },
    object(object) {
      if (object.type !== "blob") return
      for (const file of files) if (object.oid === file.oid) {
        assertPinnedBlob(object.contentBase64, file.digest, file.limit)
        seen.add(file.oid)
      }
    },
  }
}

export function matchesProjectSetupIntent(intent: WorkspaceCheckIntent, { approval, receipt }: WorkspaceProjectSetupReport): boolean {
  if (intent.status !== "exported" || !intent.source || intent.target !== undefined) return false
  const request = { requestID: receipt.requestID, expectedBindingID: receipt.binding.bindingID, commitOID: receipt.commitOID,
    argv: workspaceProjectSetupArgv(receipt.approvalSHA256), imageID: approval.profile.checker.imageID, timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS }
  return sameWorkspaceCheckRequest(intent, request) && JSON.stringify(intent.binding) === JSON.stringify(receipt.binding) &&
    intent.source.treeOID === receipt.treeOID && intent.source.sourceSHA256 === receipt.sourceSHA256
}
