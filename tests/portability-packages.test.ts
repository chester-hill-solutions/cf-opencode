import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { graphs, verifyGraph, verifyMatrix, verifySidecar } from "../scripts/portability/packages"

const roots: string[] = []
const hash = (text: string) => createHash("sha256").update(text).digest("hex")

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "portable-"))
  roots.push(root)
  const modules = join(root, "node_modules", "extension")
  mkdirSync(modules, { recursive: true })
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { extension: "1.0.0" } }))
  writeFileSync(join(root, "bun.lock"), "frozen")
  writeFileSync(join(modules, "package.json"), JSON.stringify({ name: "extension", version: "1.0.0", license: "MIT" }))
  return {
    root, allowed: { extension: "1.0.0" }, assets: { "extension/vector.tar.gz": hash("vector") },
    entry: "smoke.ts", policy: "portable", owner: "Portable controller", lockSha256: hash("frozen"),
  }
}

test("all roots and matching adapter versions are mandatory", () => {
  verifyMatrix(graphs)
  expect(() => verifyMatrix(graphs.slice(1))).toThrow("Incomplete package matrix")
  const changed = structuredClone(graphs)
  const driver = changed.find(row => row.root === "scripts/portability/vector")
  if (!driver) throw new Error("Missing driver fixture")
  const missing = structuredClone(changed)
  const fixture = missing.find(row => row.root === "scripts/portability/vector")
  if (!fixture) throw new Error("Missing driver fixture")
  delete fixture.assets["@electric-sql/pglite-pgvector/dist/vector.tar.gz"]
  expect(() => verifyMatrix(missing)).toThrow("Restore the asset digest")
  driver.allowed["@electric-sql/pglite"] = "0.0.1"
  expect(() => verifyMatrix(changed)).toThrow("Align shared adapter versions")
})

test("missing extension, corrupt artifact and frozen input drift fail independently", () => {
  const graph = fixture()
  const path = join(graph.root, "node_modules", "extension", "vector.tar.gz")
  expect(() => verifyGraph(graph)).toThrow(/missing .*vector.tar.gz/)
  writeFileSync(path, "bad")
  expect(() => verifyGraph(graph)).toThrow(/vector.tar.gz sha256 expected/)
  writeFileSync(path, "vector")
  verifyGraph(graph)
  writeFileSync(join(graph.root, "bun.lock"), "different")
  expect(() => verifyGraph(graph)).toThrow(/bun.lock sha256 expected/)
})

test("a mismatched linux sidecar is rejected even if its package version matches", () => {
  const image = "package=stow; digest=616263 ;;\n${package}-1.0.0.tgz"
  verifySidecar(image, "stow", "1.0.0", "sha512-YWJj")
  expect(() => verifySidecar(image, "stow", "1.0.0", "sha512-ZGVm")).toThrow("sidecar mismatch")
})
