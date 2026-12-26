import { readdir } from "node:fs/promises"
import { join } from "node:path"

const productFiles = [
  "bench/hybrid/standalone/product-source.mjs",
  "bench/hybrid/standalone/portable-native-interruption.mjs",
  "bench/hybrid/standalone/product-session-episode.mjs",
  "bench/hybrid/standalone/portable-joined-accounting.ts",
  "bench/hybrid/standalone/portable-joined-hooks.mjs",
  "scripts/standalone-conversation-storage.ts",
  "scripts/standalone-workspace-lifecycle.ts",
  "scripts/standalone-workspace-ownership.ts",
  "scripts/standalone-native-storage.ts",
  "scripts/standalone-session-admission.ts",
  "scripts/standalone-session-wake-scheduler.ts",
  "scripts/standalone-session-recovery.ts",
  "scripts/standalone-native-lifecycle.ts",
  "scripts/standalone-native-collector.ts",
  "scripts/standalone-session-jobs.ts",
  "scripts/standalone-session-wake-index.ts",
  "scripts/standalone-session-observer.ts",
  "scripts/standalone-session-routes.ts",
  "scripts/standalone-edit-decision.ts",
  "scripts/native-writer-collection.ts",
  "scripts/native-workspace-writer.ts",
  "scripts/workspace-check-machine.ts",
  "scripts/workspace-check-docker.ts",
  "bench/hybrid/harness/native-writer-runner.ts",
  "bench/hybrid/vm/run.ts",
]

async function sourceTree(root, directory) {
  const entries = await readdir(join(root, directory), { withFileTypes: true })
  const paths = await Promise.all(entries.map(entry => {
    const path = directory + "/" + entry.name
    if (entry.isDirectory()) return sourceTree(root, path)
    if (!entry.isFile()) throw new Error(`Unexpected product source entry: ${path}`)
    return [path]
  }))
  return paths.flat()
}

/** Record all portable core sources and Stow workspace code alongside the concrete host entry points. */
export async function productManifestPaths(root, basePaths) {
  const [core, stow] = await Promise.all([sourceTree(root, "src"), sourceTree(root, "runtime/stow")])
  return [...new Set([...basePaths, ...core, ...stow, ...productFiles])].sort()
}
