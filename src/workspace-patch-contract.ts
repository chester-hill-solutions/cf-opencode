export interface WorkspacePatchRevision {
  base: string
  commit: string
  tree: string
}

/** Read only the metadata as text. The Git patch itself may have non-UTF-8 bytes. */
export type ParseWorkspacePatch = (
  bytes: Uint8Array<ArrayBuffer>,
  expectedRepository?: string,
  options?: { requireDiffBytes: boolean },
) => { revision: WorkspacePatchRevision; diff: Uint8Array<ArrayBuffer> }

export const WORKSPACE_PATCH_MAX_BYTES = 4 * 1024 * 1024
export const WORKSPACE_PATCH_HEADER_MAX_BYTES = 1024

export const patchError = {
  revision: "A patch requires the full reviewed base, commit and tree IDs.",
  metadata: "The file has no Aboiteau patch metadata.",
  repository: "The patch belongs to a different repository.",
  size: "The patch exceeds the 4 MiB size limit.",
  count: "The patch byte count does not match its header. Refresh Review and download the patch again.",
}
