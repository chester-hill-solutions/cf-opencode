import { afterEach, describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  isWorkspaceOfflineSetup, WORKSPACE_OFFLINE_SETUP_ARGV, WORKSPACE_OFFLINE_SETUP_ARTIFACT,
  WORKSPACE_OFFLINE_SETUP_ARTIFACT_BYTES, WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256,
  WORKSPACE_OFFLINE_SETUP_BUN_VERSION, WORKSPACE_OFFLINE_SETUP_LOCKFILE,
  WORKSPACE_OFFLINE_SETUP_MANIFEST, workspaceOfflineSetupFixtureFiles,
  workspaceOfflineSetupInputs, WorkspaceOfflineSetupInputError,
} from "../src/workspace-offline-setup"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const fixture = () => ({ files: workspaceOfflineSetupFixtureFiles(), symlinks: [] })
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

describe("pinned offline setup fixture contract", () => {
  test("recognizes only the exact profile sentinel", () => {
    expect(isWorkspaceOfflineSetup(WORKSPACE_OFFLINE_SETUP_ARGV)).toBe(true)
    expect(isWorkspaceOfflineSetup([])).toBe(false)
    expect(isWorkspaceOfflineSetup([WORKSPACE_OFFLINE_SETUP_ARGV[0], "--unsafe"])).toBe(false)
    expect(isWorkspaceOfflineSetup(["BUN-OFFLINE-FIXTURE-V1"])).toBe(false)
    expect(WORKSPACE_OFFLINE_SETUP_BUN_VERSION).toBe("1.4.5")
  })

  test("accepts only the exact regular committed manifest and nonempty frozen lock", async () => {
    const result = await workspaceOfflineSetupInputs(fixture())
    expect(new TextDecoder().decode(result.manifest)).toBe(WORKSPACE_OFFLINE_SETUP_MANIFEST)
    expect(new TextDecoder().decode(result.lockfile)).toBe(WORKSPACE_OFFLINE_SETUP_LOCKFILE)
    expect(result.manifestSHA256).toBe(sha256(result.manifest))
    expect(result.lockfileSHA256).toBe(sha256(result.lockfile))
    expect(result.lockfile.byteLength).toBeGreaterThan(0)
    expect(WORKSPACE_OFFLINE_SETUP_ARTIFACT).toBe("runtime/check/setup-fixture/setup-fixture-1.0.0.tgz")
  })

  test("reads paths, mode, symlinks and content in order, stopping at the first refusal", async () => {
    const reads: string[] = []
    const files = workspaceOfflineSetupFixtureFiles().map((file, i) => ({
      get path() { reads.push("path" + i); return file.path },
      get mode() { reads.push("mode" + i); return file.mode },
      get contentBase64() { reads.push("content" + i); return file.contentBase64 },
    }))
    const snapshot = {
      get files() { reads.push("files"); return files },
      get symlinks() { reads.push("links"); return [{ get path() { reads.push("link"); return "other" }, target: "" }] },
    }
    await workspaceOfflineSetupInputs(snapshot)
    expect(reads).toEqual([
      "files", "path0", "path1", "mode0", "links", "link", "content0",
      "files", "path0", "path1", "mode1", "links", "link", "content1",
    ])
    reads.length = 0
    const first = files[0]
    if (!first) throw new Error("Missing fixture manifest")
    files.push(first)
    await expect(workspaceOfflineSetupInputs(snapshot)).rejects.toBeInstanceOf(WorkspaceOfflineSetupInputError)
    expect(reads).toEqual(["files", "path0", "path1", "path0"])
    files.pop()
    reads.length = 0
    Object.defineProperty(first, "mode", { value: "100755" })
    await expect(workspaceOfflineSetupInputs(snapshot)).rejects.toBeInstanceOf(WorkspaceOfflineSetupInputError)
    expect(reads).toEqual(["files", "path0", "path1"])
  })

  test("rejects nonstrings and noncanonical base64 before reading the lockfile mode", async () => {
    for (const content of [null, { get length() { throw new Error("unexpected length") } }, "A".repeat(4097), fixture().files[0]?.contentBase64 + "\n"]) {
      const snapshot = fixture()
      const [manifest, lock] = snapshot.files
      if (!manifest || !lock) throw new Error("Missing fixture pair")
      Object.defineProperty(manifest, "contentBase64", { value: content })
      Object.defineProperty(lock, "mode", { get() { throw new Error("unexpected lockfile") } })
      await expect(workspaceOfflineSetupInputs(snapshot)).rejects.toMatchObject({
        name: "WorkspaceOfflineSetupInputError", code: "INVALID_WORKSPACE_OFFLINE_SETUP_INPUT",
        message: "Committed workspace does not match the pinned offline setup fixture.",
      })
    }
  })

  test("rejects changed or nonregular inputs but ignores unrelated checkout configuration", async () => {
    const cases = [
      { ...fixture(), files: fixture().files.map(file => file.path === "package.json" ? { ...file, contentBase64: Buffer.from("{}\n").toString("base64") } : file) },
      { ...fixture(), files: fixture().files.map(file => file.path === "bun.lock" ? { ...file, contentBase64: Buffer.from("{}\n").toString("base64") } : file) },
      { ...fixture(), files: fixture().files.map(file => file.path === "package.json" ? { ...file, mode: "100755" as const } : file) },
      { ...fixture(), symlinks: [{ path: "package.json", target: ".aboiteau-setup/package.json" }] },
    ]
    for (const value of cases) await expect(workspaceOfflineSetupInputs(value)).rejects.toBeInstanceOf(WorkspaceOfflineSetupInputError)
    const withUnrelated = {
      files: [...fixture().files,
        { path: ".npmrc", mode: "100644" as const, contentBase64: Buffer.from("registry=https://example.invalid/\n").toString("base64") },
        { path: "bunfig.toml", mode: "100644" as const, contentBase64: Buffer.from("[install]\nregistry=\"https://example.invalid\"\n").toString("base64") },
        { path: "setup.ts", mode: "100644" as const, contentBase64: Buffer.from("throw new Error('not run')\n").toString("base64") },
      ], symlinks: [{ path: "unrelated-link", target: "somewhere" }],
    }
    await expect(workspaceOfflineSetupInputs(withUnrelated)).resolves.toMatchObject({
      manifestSHA256: sha256(Buffer.from(WORKSPACE_OFFLINE_SETUP_MANIFEST)),
      lockfileSHA256: sha256(Buffer.from(WORKSPACE_OFFLINE_SETUP_LOCKFILE)),
    })
  })

  test("resolves the real nonempty fixture in an isolated offline Bun install with scripts disabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "aboiteau-offline-setup-")); roots.push(root)
    const inputs = await workspaceOfflineSetupInputs(fixture())
    const home = join(root, "home"), cache = join(root, "cache"), config = join(root, "config")
    mkdirSync(home); mkdirSync(cache); mkdirSync(config)
    const artifactPath = fileURLToPath(new URL("../runtime/check/setup-fixture/setup-fixture-1.0.0.tgz", import.meta.url))
    const bytes = new Uint8Array(await Bun.file(artifactPath).arrayBuffer())
    expect(bytes.byteLength).toBe(WORKSPACE_OFFLINE_SETUP_ARTIFACT_BYTES)
    expect(sha256(bytes)).toBe(WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256)
    const packageDir = join(root, ".aboiteau-setup")
    mkdirSync(packageDir)
    copyFileSync(artifactPath, join(packageDir, "setup-fixture-1.0.0.tgz"))
    writeFileSync(join(root, "package.json"), inputs.manifest)
    writeFileSync(join(root, "bun.lock"), inputs.lockfile)

    const env = {
      PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: config,
      BUN_OPTIONS: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    }
    const install = Bun.spawnSync([process.execPath, "--no-env-file", "install", "--offline", "--ignore-scripts", "--frozen-lockfile", `--cache-dir=${cache}`], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
    expect(install.exitCode, new TextDecoder().decode(install.stderr) + new TextDecoder().decode(install.stdout)).toBe(0)
    const resolve = Bun.spawnSync([process.execPath, "--no-env-file", "-e", "import { setupFixture } from '@aboiteau/setup-fixture'; console.log(setupFixture.value)"], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
    expect(resolve.exitCode, new TextDecoder().decode(resolve.stderr)).toBe(0)
    expect(new TextDecoder().decode(resolve.stdout).trim()).toBe("fixture dependency resolved")
  })
})
