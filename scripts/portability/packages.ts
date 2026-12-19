import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import matrix from "./matrix.json" with { type: "json" }

export interface Graph {
  root: string
  owner: string
  policy: string
  entry: string
  lockSha256: string
  allowed: Record<string, string>
  assets: Record<string, string>
}

function pins(values: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "string") throw new Error("Invalid package matrix pin")
    result[name] = value
  }
  return result
}

// Embed the reviewed pins when the verifier is compiled for a checkout-free host.
export const graphs: Graph[] = matrix.map(({ allowed, assets, ...graph }) => ({
  ...graph, allowed: pins(allowed), assets: pins(assets),
}))
const stow = "@chester-hill-solutions/stow-s3"

function input(path: string) {
  try {
    return readFileSync(path)
  } catch {
    throw new Error(`missing ${path}. Restore the frozen install including optional extensions.`)
  }
}

function digest(path: string, expected: string) {
  const actual = createHash("sha256").update(input(path)).digest("hex")
  if (actual !== expected) {
    throw new Error(`${path} sha256 expected ${expected}, found ${actual}. Restore the pinned file or review the repin.`)
  }
}

export function verifySidecar(dockerfile: string, name: string, version: string, integrity: string) {
  const sha = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex")
  if (!dockerfile.includes(`package=${name}; digest=${sha} ;;`) || !dockerfile.includes("${package}-" + version + ".tgz")) {
    throw new Error(`Dockerfile sidecar mismatch for ${name}. Match ${version} and SHA-512 to the storage lock.`)
  }
}

function checkStow(lock: string, version: string) {
  const docker = input("Dockerfile").toString()
  const { packages } = Bun.JSONC.parse(lock) as { packages: Record<string, string[]> }
  for (const arch of ["x64", "arm64"]) {
    const name = "stow-s3-linux-" + arch
    const key = `@chester-hill-solutions/${name}`
    const row = packages[key]
    const sum = row?.at(-1)
    if (row?.[0] !== `${key}@${version}` || !sum?.startsWith("sha512-")) {
      throw new Error(`Missing locked ${name}@${version}. Regenerate the storage lock for both targets.`)
    }
    verifySidecar(docker, name, version, sum)
  }
}

/** Verify a graph at its matrix root or at an explicit absolute install root. */
export function verifyGraph(graph: Graph, root = graph.root) {
  const lock = join(root, "bun.lock")
  digest(lock, graph.lockSha256)
  const manifest = join(root, "package.json")
  const { dependencies } = JSON.parse(input(manifest).toString())
  const installed = join(root, "node_modules")
  for (const name of new Set([...Object.keys(dependencies), ...Object.keys(graph.allowed)])) {
    const expected = graph.allowed[name]
    if (!expected || !Object.hasOwn(dependencies, name)) {
      throw new Error(`${manifest} disagrees with matrix for ${name}. Review adapter ownership and pin.`)
    }
    const pkg = JSON.parse(input(join(installed, name, "package.json")).toString())
    if (pkg.name !== name || pkg.version !== expected) {
      throw new Error(`${name} expected ${expected}, found ${pkg.version}. Restore the frozen install.`)
    }
    if (!["MIT", "Apache-2.0"].includes(pkg.license)) {
      throw new Error(`${name} needs license review. Check redistribution and notice obligations.`)
    }
  }
  for (const [asset, hash] of Object.entries(graph.assets)) digest(join(installed, asset), hash)
  if (graph.allowed[stow]) checkStow(input(lock).toString(), graph.allowed[stow])
}

const roots = [
  ".", "runtime/opencode", "bench/hybrid/harness", "bench/hybrid/storage",
  "bench/hybrid/standalone/pglite", "scripts/portability/vector",
]

function requireAssets(graph: Graph) {
  const required = []
  if (graph.root === "scripts/portability/vector") {
    required.push("@electric-sql/pglite-pgvector/dist/vector.tar.gz")
  }
  if (graph.policy === "portable") {
    for (const asset of ["initdb.wasm", "pglite.wasm", "pglite.data"]) {
      required.push("@electric-sql/pglite/dist/" + asset)
    }
  }
  for (const name of required) {
    if (!graph.assets[name]) throw new Error(`${graph.root} (${graph.owner}) missing ${name}. Restore the asset digest.`)
  }
}

export function verifyMatrix(graphs: Graph[]) {
  const actual = graphs.map(graph => graph.root)
  if (actual.length !== roots.length || !roots.every(root => actual.includes(root))) {
    throw new Error("Incomplete package matrix. Supply one row per graph including the optional vector fixture.")
  }
  const versions = new Map<string, string>()
  for (const graph of graphs) {
    requireAssets(graph)
    for (const [name, pin] of Object.entries(graph.allowed)) {
      const key = name.startsWith("@opencode/") ? "@opencode" : name
      if (versions.has(key) && versions.get(key) !== pin) {
        throw new Error(`${graph.root} (${graph.owner}) ${name} expected ${versions.get(key)}, found ${pin}. Align shared adapter versions.`)
      }
      versions.set(key, pin)
    }
  }
}
