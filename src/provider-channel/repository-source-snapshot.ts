import { sha256Hex } from "../control-auth"
import { parseWorkspacePatch } from "../workspace-patch"
import type { WorkspaceRepositoryReceipt } from "../workspace-repository"
import { sourceCheckpointSHA256, type StoredSourceCheckpoint } from "../workspace-source-checkpoint"

export type RepositorySourceBinding = {
  approvalSHA256: string
  assignment: string
  bindingSHA256: string
  criteria: string
  objectiveID: string
  objectiveRevision: number
  turnID: string
  binding: WorkspaceRepositoryReceipt
}

type SourceFacts = {
  repository: string
  branch: string
  base: string
  commit: string
  tree: string
  patch: string
  bytes: number
}

export function repositorySourceWorkspaceDigest(input: SourceFacts) {
  const { repository, branch, base, commit, tree, patch, bytes } = input
  return sha256Hex(JSON.stringify(["repository-source-workspace-v1", repository, branch, base, commit, tree, patch, bytes]))
}

/** The host supplies the digest of the complete Git capture independently of transport. */
export async function describeRepositorySource(
  { binding, ...identity }: RepositorySourceBinding, bytes: Uint8Array<ArrayBuffer>, expectedSHA256: string,
) {
  const { revision } = parseWorkspacePatch(bytes, binding.repository, { requireDiffBytes: true })
  const patch = await sourceCheckpointSHA256(bytes)
  if (revision.base !== binding.baseCommit || patch !== expectedSHA256) throw new Error("Repository source changed")
  const facts = {
    repository: binding.repository, branch: binding.workingBranch, ...revision, patch, bytes: bytes.byteLength,
  }
  return { schemaVersion: 1 as const, ...identity, ...facts, workspace: await repositorySourceWorkspaceDigest(facts) }
}

export type RepositorySourceSnapshot = Awaited<ReturnType<typeof describeRepositorySource>>
export type RetainedSource = { snapshot: RepositorySourceSnapshot; blob: StoredSourceCheckpoint }
export type RepositorySourceEvidence = {
  snapshot: RepositorySourceSnapshot
  binding: WorkspaceRepositoryReceipt
  patch: Uint8Array<ArrayBuffer>
  historical: boolean
}
