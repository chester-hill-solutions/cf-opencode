/**
 * Workspace patch metadata. Validation, header parsing and byte-count checks
 * run in blood/backend/workspace_patch.blood.
 */
import { backend } from "./blood/backend"

export const WORKSPACE_PATCH_MAX_BYTES = backend.workspacePatchMaxBytes()
export const WORKSPACE_PATCH_HEADER_MAX_BYTES = backend.workspacePatchHeaderMaxBytes() as 1024

export interface WorkspacePatchRevision {
  base: string
  commit: string
  tree: string
}

export function parseWorkspacePatchRevision(base: unknown, commit: unknown, tree: unknown): WorkspacePatchRevision {
  const revision = backend.parseWorkspacePatchRevision(base, commit, tree)
  if (revision === undefined) {
    throw new Error("A patch requires the full reviewed base, commit and tree IDs.")
  }
  return { base: revision.base, commit: revision.commit, tree: revision.tree }
}

export function workspacePatchFilename(commit: string): string {
  return backend.workspacePatchFilename(commit)
}

export function workspacePatchHeader(repository: string, revision: WorkspacePatchRevision, diffBytes?: number): string {
  return backend.workspacePatchHeader(repository, revision, diffBytes)
}

/** Read only the metadata as text. The Git patch itself may have non-UTF-8 bytes. */
export function parseWorkspacePatch(
  bytes: Uint8Array<ArrayBuffer>,
  expectedRepository?: string,
  options?: { requireDiffBytes: boolean },
): { revision: WorkspacePatchRevision; diff: Uint8Array<ArrayBuffer> } {
  const result = backend.parseWorkspacePatch(bytes, expectedRepository)
  if (result.code === 1) throw new Error("The file has no Aboiteau patch metadata.")
  if (result.code === 2) throw new Error("The patch belongs to a different repository.")
  if (result.code === 3) throw new Error("The patch exceeds the 4 MiB size limit.")
  if (result.code === 4 || invalidRequiredCount(bytes, result, options)) {
    throw new Error("The patch byte count does not match its header. Refresh Review and download the patch again.")
  }
  if (result.code === 5) throw new Error("A patch requires the full reviewed base, commit and tree IDs.")
  if (result.code === 6) throw new TypeError("The encoded data was not valid for encoding utf-8")
  if (result.code !== 0) throw new Error("The file has no Aboiteau patch metadata.")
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
