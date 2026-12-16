export const WORKSPACE_PATCH_MAX_BYTES = 4 * 1024 * 1024
export const WORKSPACE_PATCH_HEADER_MAX_BYTES = 1024
const patchTitle = "Aboiteau workspace patch v1\n"

export interface WorkspacePatchRevision {
  base: string
  commit: string
  tree: string
}

function isOID(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
}

export function parseWorkspacePatchRevision(base: unknown, commit: unknown, tree: unknown): WorkspacePatchRevision {
  if (!isOID(base) || !isOID(commit) || !isOID(tree) || tree.length !== base.length || commit.length !== base.length) {
    throw new Error("A patch requires the full reviewed base, commit and tree IDs.")
  }
  return { base, commit, tree }
}

export function workspacePatchFilename(commit: string): string {
  return `aboiteau-${commit.slice(0, 12)}.patch`
}

export function workspacePatchHeader(repository: string, revision: WorkspacePatchRevision, diffBytes?: number): string {
  return `${patchTitle}${JSON.stringify({ repository, ...revision, diffBytes })}\n\n`
}

/** Read only the metadata as text. The Git patch itself may have non-UTF-8 bytes. */
export function parseWorkspacePatch(
  bytes: Uint8Array<ArrayBuffer>, expectedRepository?: string, options?: { requireDiffBytes: boolean },
): { revision: WorkspacePatchRevision; diff: Uint8Array<ArrayBuffer> } {
  const end = bytes.subarray(0, WORKSPACE_PATCH_HEADER_MAX_BYTES).indexOf(10, patchTitle.length)
  const header = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, Math.max(0, end)))
  if (!header.startsWith(patchTitle) || bytes[end + 1] !== 10) throw new Error("The file has no Aboiteau patch metadata.")
  const { repository, base, commit, tree, diffBytes } = JSON.parse(header.slice(patchTitle.length)) as Record<string, unknown>
  if (expectedRepository !== undefined && repository !== expectedRepository) throw new Error("The patch belongs to a different repository.")
  const diff = bytes.subarray(end + 2)
  if (diff.byteLength > WORKSPACE_PATCH_MAX_BYTES) throw new Error("The patch exceeds the 4 MiB size limit.")
  // Older v1 patches omit the count. Never infer completeness from the last Git line.
  if ((options?.requireDiffBytes || diffBytes !== undefined) && diffBytes !== diff.byteLength) {
    throw new Error("The patch byte count does not match its header. Refresh Review and download the patch again.")
  }
  return { revision: parseWorkspacePatchRevision(base, commit, tree), diff }
}
