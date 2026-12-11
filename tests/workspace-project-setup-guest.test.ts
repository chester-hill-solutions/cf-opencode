import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeProjectSetup, type GuestSpawn } from "../runtime/project-setup/bootstrap"
import { WORKSPACE_PROJECT_SETUP_GUEST_EXIT } from "../src/workspace-project-setup"

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
const manifest = JSON.stringify({ name: "fixture", dependencies: { "setup-test": "1.0.0" } })
const lockfile = JSON.stringify({ lockfileVersion: 2, configVersion: 1,
  workspaces: { "": { name: "fixture", dependencies: { "setup-test": "1.0.0" } } },
  packages: { "setup-test": ["setup-test@1.0.0", "http://127.0.0.1:4873/setup-test/-/setup-test-1.0.0.tgz", {}, `sha512-${Buffer.alloc(64).toString("base64")}`] } })
const cache = Buffer.from("synthetic cache bytes")

function frame(cacheSHA = sha(cache)): ReadableStream<Uint8Array> {
  const profile = { schemaVersion: 1, source: { repository: "https://github.com/example/project", commit: "a".repeat(40), tree: "b".repeat(40),
    manifestSHA256: sha(manifest), lockfileSHA256: sha(lockfile) },
    checker: { imageID: `sha256:${"c".repeat(64)}`, platform: "linux/amd64", bunVersion: "1.4.5" },
    registry: "http://127.0.0.1:4873", cache: { sha256: cacheSHA, bytes: cache.byteLength } }
  return new Blob([JSON.stringify({ profile, manifest, lockfile }) + "\n", cache]).stream()
}

test("guest accepts a bounded frame, invokes pinned offline commands, and emits verified package rows", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "project-setup-guest-"))
  let spawnCalls = 0
  const spawn: GuestSpawn = (argv, options) => {
    spawnCalls += 1
    const args = argv
    expect(options.env).toMatchObject({ HOME: join(workspace, "home"), TMPDIR: join(workspace, "tmp"), BUN_OPTIONS: "" })
    if (args.includes("install")) {
      expect(args).toContain("--offline")
      expect(args).toContain("--frozen-lockfile")
      expect(args).toContain("--ignore-scripts")
      return {
        exited: (async () => {
          await expect(access(join(workspace, "cache/project-cache.pack"))).rejects.toMatchObject({ code: "ENOENT" })
          const packagePath = join(workspace, "project/node_modules/setup-test")
          await mkdir(packagePath, { recursive: true })
          await writeFile(join(packagePath, "package.json"), JSON.stringify({ name: "setup-test", version: "1.0.0" }))
          return 0
        })(),
      }
    }
    expect(args).toContain("unpack")
    return { exited: Promise.resolve(0) }
  }
  const output: string[] = []
  try {
    expect(await executeProjectSetup(frame(), workspace, { testRuntime: true, expectedBunVersion: Bun.version, spawn,
      writeOutput: value => output.push(value) })).toBe(0)
    expect(JSON.parse(String(output[0]))).toEqual({ schemaVersion: 1, packages: [{ name: "setup-test", version: "1.0.0" }] })
    expect(spawnCalls).toBe(2)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("guest rejects altered cache bytes before invoking Bun", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "project-setup-guest-bad-"))
  try {
    expect(await executeProjectSetup(frame("0".repeat(64)), workspace, { testRuntime: true, expectedBunVersion: Bun.version })).toBe(WORKSPACE_PROJECT_SETUP_GUEST_EXIT.frame)
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

for (const stage of ["runtime", "cache_unpack", "frozen_install", "verify_outputs"] as const) {
  test(`guest returns the bounded ${stage} failure class`, async () => {
    const workspace = await mkdtemp(join(tmpdir(), "project-setup-guest-failure-"))
    const output: string[] = []
    const spawn: GuestSpawn = argv => ({ exited: Promise.resolve(
      (stage === "cache_unpack" && argv.includes("unpack")) || (stage === "frozen_install" && argv.includes("install")) ? 1 : 0,
    ) })
    try {
      const exit = await executeProjectSetup(frame(), workspace, { testRuntime: true, spawn,
        expectedBunVersion: stage === "runtime" ? "0.0.0" : Bun.version, writeError: value => output.push(value) })
      expect(exit).toBe(WORKSPACE_PROJECT_SETUP_GUEST_EXIT[stage])
      expect(output).toEqual(stage === "verify_outputs" ? ["unverified-package=setup-test\n"] : [])
    } finally { await rm(workspace, { recursive: true, force: true }) }
  })
}
