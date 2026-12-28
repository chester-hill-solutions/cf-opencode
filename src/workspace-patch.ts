/**
 * Workspace patch metadata. Validation, header parsing and byte-count checks
 * run in blood/backend/workspace_patch.blood.
 */
import { workBackend as backend } from "./blood/api-work"
import {
  type ParseWorkspacePatch, type WorkspacePatchRevision, patchError,
  WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES,
} from "./workspace-patch-contract"

export { type WorkspacePatchRevision, WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES }

if (backend.workspacePatchHeaderMaxBytes() !== WORKSPACE_PATCH_HEADER_MAX_BYTES ||
    backend.workspacePatchMaxBytes() !== WORKSPACE_PATCH_MAX_BYTES) throw new Error("Patch limits disagree with Blood")

export function parseWorkspacePatchRevision(base: unknown, commit: unknown, tree: unknown): WorkspacePatchRevision {
  const revision = backend.parseWorkspacePatchRevision(base, commit, tree)
  if (revision === undefined) {
    throw new Error(patchError.revision)
  }
  return { base: revision.base, commit: revision.commit, tree: revision.tree }
}

export function workspacePatchFilename(commit: string): string {
  return backend.workspacePatchFilename(commit)
}

export function workspacePatchHeader(repository: string, revision: WorkspacePatchRevision, diffBytes?: number): string {
  return backend.workspacePatchHeader(repository, revision, diffBytes)
}

export const parseWorkspacePatch: ParseWorkspacePatch = (bytes, expectedRepository, options) => {
  const result = backend.parseWorkspacePatch(bytes, expectedRepository)
  if (result.code === 1) throw new Error(patchError.metadata)
  if (result.code === 2) throw new Error(patchError.repository)
  if (result.code === 3) throw new Error(patchError.size)
  if (result.code === 4 || invalidRequiredCount(bytes, result, options)) {
    throw new Error(patchError.count)
  }
  if (result.code === 5) throw new Error(patchError.revision)
  if (result.code === 6) throw new TypeError("The encoded data was not valid for encoding utf-8")
  if (result.code !== 0) throw new Error(patchError.metadata)
  return {
    revision: { base: result.base, commit: result.commit, tree: result.tree },
    diff: bytes.subarray(result.diff_offset),
  }
}

// Blood checks a supplied count. New snapshots also require it to be present.
function invalidRequiredCount(bytes: Uint8Array, result: { code: number; diff_offset: number }, options?: { requireDiffBytes: boolean }): boolean {
  if (result.code !== 0 || !options?.requireDiffBytes) return false
  const header = new TextDecoder().decode(bytes.subarray(0, result.diff_offset - 2))
  const metadata: unknown = JSON.parse(header.slice(header.indexOf("\n") + 1))
  return !metadata || typeof metadata !== "object" || !("diffBytes" in metadata) || metadata.diffBytes !== bytes.byteLength - result.diff_offset
}
