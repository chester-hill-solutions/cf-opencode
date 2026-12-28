import { existsSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { graphs, verifyGraph, verifyMatrix } from "./packages"

const sources = [
  "src/blood/api-job-descriptors.ts",
  "src/blood/runtime.ts",
  "blood/backend/aboiteau_backend.wasm",
  "scripts/portability/offline-child.ts",
  "scripts/standalone-conversation-storage.ts",
  "scripts/standalone-ledger-migration.ts",
  "scripts/standalone-ledger-owner.ts",
  "scripts/standalone-ledger-schema.ts",
  "scripts/standalone-session-wake-index.ts",
  "scripts/standalone-state-lock.ts",
  "scripts/standalone-workspace-ledger.ts",
  "src/conversation/dispatcher.ts",
  "src/conversation/job-descriptors.ts",
  "src/conversation/job-policies.ts",
]
const builtins = ["node:async_hooks", "node:crypto", "node:fs", "node:fs/promises", "node:os", "node:path", "bun:sqlite"]

interface Input {
  imports: { path: string; original?: string; external?: boolean }[]
}

export function auditBundle(meta: string) {
  const inputs: Record<string, Input> = JSON.parse(readFileSync(meta, "utf8")).inputs
  if (Object.keys(inputs).length !== sources.length || !sources.every(name => Object.hasOwn(inputs, name))) {
    throw Error("Storage graph changed. Review all new bundled sources and licenses.")
  }
  for (const input of Object.values(inputs)) {
    for (const edge of input.imports) {
      if (edge.external && !builtins.includes(edge.original ?? edge.path)) {
        throw Error("External runtime dependency. Bundle it and review its license before retrying.")
      }
    }
  }
  console.log(`[bundle] ${sources.length} inputs including Blood Wasm and vendored CHS code, MIT, no npm runtime dependency. LICENSE=` + document("LICENSE"))
  console.log("[inspection] Bun " + Bun.version + " MIT, SQLite " + process.versions.sqlite +
    " public domain. Bun third-party notices require review.")
}

function document(path: string) {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent"
}

// Only inspect dynamic requirements. Never run the staged binary outside its guard.
export function auditNative(dynamic: string, component: string) {
  const libraries = [...dynamic.matchAll(/\(NEEDED\).*?\[([^\]]+)\]/g)].map(match => match[1])
  if (!libraries.length || !libraries.every(lib => lib && /^(?:lib(?:c|pthread|dl|m)\.so\.6|libdl\.so\.2|libpthread\.so\.0|ld-linux-(?:x86-64|aarch64)\.so\.[12])$/.test(lib))) {
    throw Error("Unreviewed native dependency. Inspect the ELF dynamic section and distribution terms.")
  }
  console.log("[inspection] " + component + " requires host glibc: " + libraries.join(", "))
}

export function auditLock(graph: Record<string, string>, packages: Record<string, string[]>) {
  if (Object.keys(packages).length !== Object.keys(graph).length) {
    throw Error("Transitive package inventory changed. Review the frozen dependency closure.")
  }
  for (const [name, pin] of Object.entries(graph)) {
    if (packages[name]?.[0] !== name + "@" + pin) throw Error("License inventory pin mismatch. Check the frozen lock.")
  }
}

export function auditHostPackages() {
  verifyMatrix(graphs)
  for (const graph of graphs.filter(entry => entry.policy === "portable")) {
    verifyGraph(graph)
    const lock = Bun.JSONC.parse(readFileSync(join(graph.root, "bun.lock"), "utf8")) as { packages: Record<string, string[]> }
    auditLock(graph.allowed, lock.packages)
    console.log("[inspection] " + graph.owner + " frozen dependency closure")
    for (const name of Object.keys(lock.packages)) {
      const pkg = join(graph.root, "node_modules", name)
      const { version, license } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"))
      console.log("[inspection] " + name + "@" + version + " " + license +
        " LICENSE=" + document(join(pkg, "LICENSE")) + " NOTICE=" + document(join(pkg, "NOTICE")))
    }
    for (const [name, digest] of Object.entries(graph.assets)) console.log("[inspection] " + name + " sha256=" + digest)
  }
  console.log("[inspection] Review required for PostgreSQL, vector and bundled third-party notices before redistribution.")
}
