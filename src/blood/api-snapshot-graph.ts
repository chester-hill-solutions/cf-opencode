import { bool, callOut, wasm, writeText } from "./runtime.js"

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
