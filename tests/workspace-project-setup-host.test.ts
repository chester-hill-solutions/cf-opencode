import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { boundedDockerRunner, type DockerResult, type DockerRunner } from "../scripts/workspace-check-docker"
import { runWorkspaceProjectSetup } from "../scripts/workspace-project-setup"
import { verifyProjectSetupWorktree } from "../scripts/workspace-project-setup-source"

const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")
const imageID = "sha256:" + "a".repeat(64)
const packages = [{ name: "setup-test", version: "1.0.0" }]
const manifest = JSON.stringify({ name: "project", dependencies: { "setup-test": "1.0.0" } })
const integrity = "sha512-" + Buffer.alloc(64).toString("base64")
const lockfile = JSON.stringify({ lockfileVersion: 2, configVersion: 1, workspaces: { "": { name: "project", dependencies: { "setup-test": "1.0.0" } } },
  packages: { "setup-test": ["setup-test@1.0.0", "", {}, integrity] } })

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Setup Smoke", "-c", "user.email=smoke@example.test", "-C", root, ...args], {
    env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

async function setupInputs(root: string) {
  git(root, "init", "-q")
  git(root, "remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(root, "package.json"), manifest)
  await writeFile(join(root, "bun.lock"), lockfile)
  git(root, "add", "package.json", "bun.lock")
  git(root, "commit", "-qm", "pin synthetic inputs")
  const cache = join(root, "test.pack"), profilePath = join(root, "profile.json")
  const cacheBytes = Buffer.alloc(30, 42)
  const profile = { schemaVersion: 1, source: { repository: "https://github.com/example/project", commit: git(root, "rev-parse", "HEAD"),
    tree: git(root, "rev-parse", "HEAD^{tree}"), manifestSHA256: digest(manifest), lockfileSHA256: digest(lockfile) },
    checker: { imageID, platform: "linux/amd64", bunVersion: "1.4.5" }, registry: "https://registry.npmjs.org",
    cache: { sha256: digest(cacheBytes), bytes: cacheBytes.byteLength } }
  await writeFile(cache, cacheBytes)
  await writeFile(profilePath, JSON.stringify(profile))
  return { cache, profile, cacheBytes, flags: ["--source", root, "--cache", cache, "--profile", profilePath] }
}

function result(value?: unknown): DockerResult {
  const stdout = value === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value))
  return { stdout, stdoutBytes: stdout.byteLength, stderr: Buffer.alloc(0), stderrBytes: 0, exitCode: 0, timedOut: false, outputExceeded: false }
}

const image = [{ Id: imageID, Os: "linux", Architecture: "amd64", Config: {
  Labels: { "org.aboiteau.setup.profile": "bun-project-offline-v1" }, User: "65532:65532", Cmd: [],
  Entrypoint: ["/usr/local/bin/bun", "--no-env-file", "--no-install", "/opt/aboiteau-project-setup/runtime/project-setup/bootstrap.ts"],
  Env: ["PATH=/usr/local/bin:/usr/bin:/bin", "BUN_OPTIONS="],
} }]

function createdChecker(id: string, env = ["PATH=/usr/local/bin:/usr/bin:/bin", "BUN_OPTIONS="]) {
  return [{ Image: imageID, HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, Privileged: false },
    Config: { User: "65532:65532", Env: env, Labels: { "org.aboiteau.check.request": id, "org.aboiteau.check.collector": id } } }]
}

test("project preflight pins actual Git bytes and cache, without accessing Docker", async () => {
  const root = await mkdtemp(join(tmpdir(), "project-setup-inspect-"))
  try {
    const fixture = await setupInputs(root)
    await verifyProjectSetupWorktree(root, fixture.profile.source)
    await writeFile(join(root, "package.json"), "a dirty working copy is never read")
    await expect(verifyProjectSetupWorktree(root, fixture.profile.source)).rejects.toThrow("working setup input")
    const docker = async () => { throw new Error("Inspect must never access Docker") }
    const checked = await runWorkspaceProjectSetup(["inspect", ...fixture.flags], docker)
    expect(checked.exitCode).toBe(0)
    expect(JSON.parse(checked.stdout)).toMatchObject({ profile: fixture.profile, packages, setup: "not_run" })
    await writeFile(fixture.cache, Buffer.alloc(30, 43))
    const mismatch = await runWorkspaceProjectSetup(["inspect", ...fixture.flags], docker)
    expect(mismatch.exitCode).toBe(1)
    expect(mismatch.stderr).toContain("pinned SHA-256")
    git(root, "remote", "set-url", "origin", "https://github.com/example/different-project")
    const mislabeled = await runWorkspaceProjectSetup(["inspect", ...fixture.flags], docker)
    expect(mislabeled.stderr).toContain("local Git origin")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("explicit run submits exact bytes then requires checker exit and cleanup before recording success", async () => {
  const root = await mkdtemp(join(tmpdir(), "project-setup-run-"))
  try {
    const fixture = await setupInputs(root)
    const out = join(root, "evidence")
    let id = "", started = false
    const docker: DockerRunner = async (args, options) => {
      if (args[0] === "image") return result(image)
      if (args[0] === "inspect") return result(started ? [{ State: { Status: "exited", Running: false, OOMKilled: false, ExitCode: 0 } }] : createdChecker(id))
      if (args[0] === "start") {
        started = true
        const frame = Buffer.from(await new Response(options.inputStream).arrayBuffer()), separator = frame.indexOf(10)
        expect(JSON.parse(frame.subarray(0, separator).toString())).toEqual({ profile: fixture.profile, manifest, lockfile })
        expect(frame.subarray(separator + 1)).toEqual(fixture.cacheBytes)
        return result({ schemaVersion: 1, packages })
      }
      if (args[0] === "create") {
        expect(args).toEqual(expect.arrayContaining(["--network", "none", "--pull=never", "--read-only", "--cap-drop", "ALL", imageID]))
        id = (args[args.indexOf("--name") + 1] ?? "").replace("aboiteau-project-setup-", "")
      }
      return result()
    }
    const run = await runWorkspaceProjectSetup(["run", ...fixture.flags, "--out", out], docker)
    expect(run).toMatchObject({ exitCode: 0 })
    const evidence = JSON.parse(await readFile(join(out, "evidence.json"), "utf8"))
    expect(evidence).toMatchObject({ packages, outcome: "passed", exitCode: 0, cleanupConfirmed: true, lifecycleHooks: "disabled" })
    expect(JSON.parse(run.stdout)).toEqual(evidence)
    expect((await runWorkspaceProjectSetup(["run", ...fixture.flags, "--out", out], docker)).exitCode).toBe(1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("the checker is refused before start if Docker adds a client proxy environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "project-setup-env-"))
  try {
    const fixture = await setupInputs(root)
    let id = "", started = false
    const docker: DockerRunner = async args => {
      const action = args[0]
      if (action === "image") return result(image)
      if (action === "create") {
        id = (args[args.indexOf("--name") + 1] ?? "").replace("aboiteau-project-setup-", "")
      }
      if (action === "inspect") return result(createdChecker(id, ["PATH=/usr/local/bin:/usr/bin:/bin", "BUN_OPTIONS=", "HTTPS_PROXY=fixture-only"]))
      if (action === "start") started = true
      return result()
    }
    const run = await runWorkspaceProjectSetup(["run", ...fixture.flags, "--out", join(root, "out")], docker)
    expect(started).toBe(false)
    expect(JSON.parse(run.stdout)).toMatchObject({ outcome: "collector_error", packages: [], cleanupConfirmed: true, detail: "Checker environment not allowed" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("the bounded Docker pipe preserves streamed input larger than the output capture limit", async () => {
  const bytes = Buffer.alloc(768 * 1024, 13)
  const inputStream = new Blob([bytes]).stream()
  const command = `const hash = new Bun.CryptoHasher('sha256'); for await (const bytes of Bun.stdin.stream()) hash.update(bytes); console.log(hash.digest('hex'))`
  const run = await boundedDockerRunner([process.execPath])(["--no-env-file", "-e", command], { inputStream, timeoutMs: 5000 })
  expect(run.exitCode).toBe(0)
  expect(Buffer.from(run.stdout).toString().trim()).toBe(digest(bytes))
})
