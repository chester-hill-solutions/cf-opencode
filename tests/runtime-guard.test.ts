import { afterEach, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runtimeGraph, verifyRuntimeInstall } from "../scripts/portability/runtime-guard"

const repo = join(import.meta.dir, "..")
const runtime = join(repo, "runtime/opencode")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function runtimeFixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-guard-"))
  roots.push(root)
  copyFileSync(join(runtime, "package.json"), join(root, "package.json"))
  copyFileSync(join(runtime, "bun.lock"), join(root, "bun.lock"))
  for (const [name, version] of Object.entries(runtimeGraph().allowed)) {
    const directory = join(root, "node_modules", name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version, license: "MIT" }))
  }
  return root
}

test("the runtime launch guard accepts the reviewed install and rejects package or lock drift", () => {
  verifyRuntimeInstall()
  const root = runtimeFixture()
  expect(() => verifyRuntimeInstall(root)).not.toThrow()

  const sdk = join(root, "node_modules", "@opencode/sdk/package.json")
  writeFileSync(sdk, JSON.stringify({ name: "@opencode/sdk", version: "2.4.3", license: "MIT" }))
  expect(() => verifyRuntimeInstall(root)).toThrow(/@opencode\/sdk expected 2\.4\.2, found 2\.4\.3/)

  writeFileSync(sdk, JSON.stringify({ name: "@opencode/sdk", version: "2.4.2", license: "MIT" }))
  writeFileSync(join(root, "bun.lock"), "drifted")
  expect(() => verifyRuntimeInstall(root)).toThrow(/bun.lock sha256 expected/)
})
