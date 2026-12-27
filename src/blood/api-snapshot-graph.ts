import type { TreeEntry, WorkspaceCheckSnapshotHeader, VerifiedWorkspaceCheckSnapshot } from "../workspace-check-snapshot.js"
import type { WorkspaceCheckResultJson } from "./types.js"
import { bool, callJson, callOut, jsonForBlood, wasm, writeText } from "./runtime.js"

interface SnapshotGraphPolicy {
  objects: 4096
  files: 2048
  objectBytes: number
  totalBytes: number
  wireBytes: number
  depth: 32
  pathBytes: 240
  fields: string[]
  commit: "commit"
  tree: "tree"
  blob: "blob"
  directory: "40000"
  symlink: "120000"
  regular: readonly string[]
  reserved: string
  treePrefix: string
  oidMax: number
  newline: number
  current: string
  parent: string
  metadata: string
  forbidden: number[]
}

export const workspaceCheckGraph = {
  policy(): SnapshotGraphPolicy {
    return JSON.parse(callOut((o, l) => wasm.workspace_check_graph_policy(o, l))) as SnapshotGraphPolicy
  },
  oid(value: string, width: number): boolean {
    const { pointer, length } = writeText(value)
    return bool(wasm.revision_snapshot_parent(pointer, length, width))
  },
  encoded(size: number): boolean {
    return bool(wasm.workspace_check_graph_encoded(size))
  },
  decoded(size: number): boolean {
    return bool(wasm.workspace_check_graph_decoded(size))
  },
  object(total: number, duplicate: boolean, count: number): boolean {
    return bool(wasm.workspace_check_graph_object(total, Number(duplicate), count))
  },
  link(size: number): boolean {
    return bool(wasm.workspace_check_graph_link(size))
  },
  path(root: boolean, reserved: boolean, size: number, duplicate: boolean): boolean {
    return bool(wasm.workspace_check_graph_path(Number(root), Number(reserved), size, Number(duplicate)))
  },
  blob(count: number, expanded: number): boolean {
    return bool(wasm.workspace_check_graph_blob(count, expanded))
  },
  walk(depth: number, active: boolean): boolean {
    return bool(wasm.workspace_check_graph_walk(depth, Number(active)))
  },
  entries(count: number): boolean {
    return bool(wasm.workspace_check_graph_entries(count))
  },
  complete(used: number, count: number): boolean {
    return bool(wasm.workspace_check_graph_complete(used, count))
  },
}

const offlineFileStages = { count: 0, regular: 1, symlink: 2, encoded: 3, canonical: 4, pinned: 5 } as const

export const checkerBackend = {
  workspaceCheckGraph,
  workspaceCheckTreeEntries<T = TreeEntry[]>(dataBase64: string, oidLength: number): WorkspaceCheckResultJson<T> {
    return callJson({ dataBase64, oidLength }, wasm.workspace_check_tree_entries)
  },
  parseWorkspaceCheckSnapshotHeader<T = WorkspaceCheckSnapshotHeader>(value: unknown): WorkspaceCheckResultJson<T> {
    return callJson(value, wasm.parse_workspace_check_snapshot_header)
  },
  verifyWorkspaceCheckSnapshot<T = VerifiedWorkspaceCheckSnapshot>(input: unknown): WorkspaceCheckResultJson<T> {
    return callJson(input, wasm.verify_workspace_check_snapshot)
  },
  workspaceOfflineFileGate(...fact:
    | [stage: "count", count: number]
    | [stage: "encoded", isString: boolean, length: number]
    | [stage: "regular" | "symlink" | "canonical" | "pinned", yes: boolean]
  ): boolean {
    const [stage, value, length] = fact
    if (stage === "count") return wasm.workspace_offline_file_gate(offlineFileStages.count, false, typeof value === "number" ? value : NaN) === 1
    return wasm.workspace_offline_file_gate(offlineFileStages[stage], value, length ?? 0) === 1
  },
  isWorkspaceOfflineSetup(argv: unknown): boolean {
    const encoded = writeText(jsonForBlood(argv))
    return wasm.is_workspace_offline_setup(encoded.pointer, encoded.length) === 1
  },
}
