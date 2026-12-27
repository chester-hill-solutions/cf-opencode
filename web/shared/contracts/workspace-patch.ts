import { oid } from "../../../src/workspace-fields"
import {
  type ParseWorkspacePatch, type WorkspacePatchRevision, patchError,
  WORKSPACE_PATCH_MAX_BYTES, WORKSPACE_PATCH_HEADER_MAX_BYTES,
} from "../../../src/workspace-patch-contract"

export { WORKSPACE_PATCH_MAX_BYTES, WORKSPACE_PATCH_HEADER_MAX_BYTES }

const patchTitle = "Aboiteau workspace patch v1\n"

function isOID(value: unknown): value is string {
  return typeof value === "string" && oid.test(value)
}

export function parseWorkspacePatchRevision(base: unknown, commit: unknown, tree: unknown): WorkspacePatchRevision {
  if (!isOID(base) || !isOID(commit) || !isOID(tree) || tree.length !== base.length || commit.length !== base.length) {
    throw new Error(patchError.revision)
  }
  return { base, commit, tree }
}

export function workspacePatchFilename(commit: string): string {
  return `aboiteau-${commit.slice(0, 12)}.patch`
}

export const parseWorkspacePatch: ParseWorkspacePatch = (bytes, expectedRepository, options) => {
  const end = bytes.subarray(0, WORKSPACE_PATCH_HEADER_MAX_BYTES).indexOf(10, patchTitle.length)
  const header = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, Math.max(0, end)))
  if (!header.startsWith(patchTitle) || bytes[end + 1] !== 10) throw new Error(patchError.metadata)
  const { repository, base, commit, tree, diffBytes } = JSON.parse(header.slice(patchTitle.length)) as Record<string, unknown>
  if (expectedRepository !== undefined && repository !== expectedRepository) throw new Error(patchError.repository)
  const diff = bytes.subarray(end + 2)
  if (diff.byteLength > WORKSPACE_PATCH_MAX_BYTES) throw new Error(patchError.size)
  // Older v1 patches omit the count. Never infer completeness from the last Git line.
  if ((options?.requireDiffBytes || diffBytes !== undefined) && diffBytes !== diff.byteLength) {
    throw new Error(patchError.count)
  }
  return { revision: parseWorkspacePatchRevision(base, commit, tree), diff }
}
