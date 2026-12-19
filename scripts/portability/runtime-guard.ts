import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { graphs, verifyGraph, verifyMatrix, type Graph } from "./packages.ts"

export const RUNTIME_GRAPH_ROOT = "runtime/opencode"

export function runtimeGraph(): Graph {
  const graph = graphs.find(row => row.root === RUNTIME_GRAPH_ROOT)
  if (!graph) throw new Error("runtime/opencode package matrix row is missing")
  return graph
}

/**
 * Fail closed before an OpenCode server starts a session when the lock digest,
 * installed package manifest versions, licenses or declared asset digests
 * drift from the reviewed compatibility matrix. Package file contents outside
 * declared assets are not hashed.
 */
export function verifyRuntimeInstall(
  root = resolve(dirname(fileURLToPath(import.meta.url)), "../../runtime/opencode"),
): void {
  verifyMatrix(graphs)
  verifyGraph(runtimeGraph(), resolve(root))
}
