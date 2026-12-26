import { afterEach, expect, test } from "bun:test"
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

function serverFixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-guard-server-"))
  roots.push(root)
  for (const directory of ["runtime/opencode", "scripts/portability", "src", "home"]) {
    mkdirSync(join(root, directory), { recursive: true })
  }
  for (const name of ["server.ts", "options.ts", "package.json", "bun.lock"]) {
    copyFileSync(join(runtime, name), join(root, "runtime/opencode", name))
  }
  cpSync(join(repo, "src/blood"), join(root, "src/blood"), { recursive: true })
  cpSync(join(repo, "blood/backend/aboiteau_backend.wasm"), join(root, "blood/backend/aboiteau_backend.wasm"))
  for (const name of ["browser-mcp.ts", "harness-feedback-contract.ts", "g1c-synthetic.ts"]) {
    copyFileSync(join(repo, "src", name), join(root, "src", name))
  }
  for (const name of ["packages.ts", "matrix.json", "runtime-guard.ts"]) {
    copyFileSync(join(repo, "scripts/portability", name), join(root, "scripts/portability", name))
  }
  for (const [name, version] of Object.entries(runtimeGraph().allowed)) {
    const directory = join(root, "runtime/opencode/node_modules", name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name, version: name === "@opencode/sdk" ? "2.6.5" : version, license: "MIT",
    }))
  }
  const home = join(root, "home")
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: join(root, "tmp"),
    XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_PASSWORD: "synthetic-runtime-guard", OPENCODE_PORT: "4000",
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  }
  return { root, entry: join(root, "runtime/opencode/server.ts"), env }
}

test("the runtime launch guard accepts the reviewed install and rejects package or lock drift", () => {
  verifyRuntimeInstall()
  const root = runtimeFixture()
  expect(() => verifyRuntimeInstall(root)).not.toThrow()

  const sdk = join(root, "node_modules", "@opencode/sdk/package.json")
  writeFileSync(sdk, JSON.stringify({ name: "@opencode/sdk", version: "2.6.5", license: "MIT" }))
  expect(() => verifyRuntimeInstall(root)).toThrow(/@opencode\/sdk expected 2\.6\.4, found 2\.6\.5/)

  writeFileSync(sdk, JSON.stringify({ name: "@opencode/sdk", version: "2.6.4", license: "MIT" }))
  writeFileSync(join(root, "bun.lock"), "drifted")
  expect(() => verifyRuntimeInstall(root)).toThrow(/bun.lock sha256 expected/)
})

test("the runtime launch guard fails closed on matrix and asset drift", () => {
  const graph = runtimeGraph()
  const originalAssets = graph.assets
  const originalSDK = graph.allowed["@opencode/sdk"]
  try {
    graph.assets = { "missing/entry.bin": "0".repeat(64) }
    expect(() => verifyRuntimeInstall()).toThrow(/missing .*missing\/entry\.bin/)
    graph.assets = originalAssets
    graph.allowed["@opencode/sdk"] = "2.6.5"
    expect(() => verifyRuntimeInstall()).toThrow(/Align shared adapter versions/)
  } finally {
    graph.assets = originalAssets
    if (originalSDK === undefined) delete graph.allowed["@opencode/sdk"]
    else graph.allowed["@opencode/sdk"] = originalSDK
  }
})

test("a drifted runtime install exits 69 from server startup before readiness", () => {
  const fixture = serverFixture()
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", fixture.entry], {
    cwd: join(fixture.root, "runtime/opencode"), env: fixture.env,
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
  })
  expect(result.exitCode, result.stderr.toString()).toBe(69)
  expect(result.stdout.toString()).toBe("")
  expect(result.stderr.toString()).toBe("OpenCode startup failed (dependencies)\n")
})
