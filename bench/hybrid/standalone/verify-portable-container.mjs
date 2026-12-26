import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { existsSync, lstatSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { getOfflineQemuIdentity } from "../vm/run.ts"

const REPO = resolve(import.meta.dir, "../../..")
const IMAGE = "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2"
const SOURCE_MANIFEST_PATHS = [
  "bench/hybrid/standalone/portable-opencode-plugin.ts",
  "bench/hybrid/standalone/portable-opencode-verify.mjs",
  "bench/hybrid/standalone/portable-joined-accounting.ts",
  "bench/hybrid/standalone/portable-joined-hooks.mjs",
  "runtime/opencode/server.ts",
  "runtime/opencode/options.ts",
  "runtime/opencode/package.json",
  "runtime/opencode/bun.lock",
  "scripts/portability/packages.ts",
  "scripts/portability/matrix.json",
  "scripts/portability/runtime-guard.ts",
  "src/conversation/workspace-file-tools.ts",
  "src/conversation/native-check-tools.ts",
  "src/workspace-file-limits.ts",
  "src/workspace-revision-snapshot.ts",
  "src/native-writer-edits.ts",
  "src/http-json.ts",
  "src/workspace-peer.ts",
  "scripts/managed-workspace-routes.ts",
  "scripts/managed-stow.ts",
  "scripts/standalone-ledger-migration.ts",
  "scripts/standalone-ledger-owner.ts",
  "scripts/standalone-ledger-schema.ts",
  "scripts/standalone-state-lock.ts",
  "scripts/standalone-workspace-ledger.ts",
  "scripts/standalone-workspace-lifecycle.ts",
  "scripts/standalone-workspace-ownership.ts",
  "scripts/importer-scope.ts",
  "blood/backend/aboiteau_backend.wasm", "stow-workspace.ts",
  "workspace-repository-import-stow.ts",
  "runtime/stow/s3-signing.ts",
  "runtime/stow/workspace.mjs",
  "runtime/stow/workspace-core.mjs",
  "runtime/stow/workspace-format.mjs",
  "runtime/stow/workspace-writers.mjs",
]
const SOURCE_DIRS = ["src", "runtime/stow"]
const SOURCE_FILES = [
  "scripts/managed-workspace-routes.ts", "scripts/managed-stow.ts", "scripts/standalone-ledger-migration.ts", "scripts/standalone-ledger-owner.ts", "scripts/standalone-ledger-schema.ts", "scripts/standalone-state-lock.ts", "scripts/standalone-workspace-ledger.ts", "scripts/standalone-workspace-lifecycle.ts", "scripts/standalone-workspace-ownership.ts", "scripts/importer-scope.ts",
  "scripts/portability/packages.ts", "scripts/portability/matrix.json", "scripts/portability/runtime-guard.ts",
  "runtime/opencode/server.ts", "runtime/opencode/options.ts", "runtime/opencode/package.json", "runtime/opencode/bun.lock",
  "blood/backend/aboiteau_backend.wasm", "stow-workspace.ts", "workspace-repository-import-stow.ts",
  "bench/hybrid/standalone/portable-opencode-plugin.ts", "bench/hybrid/standalone/portable-opencode-verify.mjs",
  "bench/hybrid/standalone/portable-joined-accounting.ts", "bench/hybrid/standalone/portable-joined-hooks.mjs",
]
const PRODUCT_SOURCE_FILES = [
  "bench/hybrid/standalone/product-source.mjs",
  "bench/hybrid/standalone/portable-native-interruption.mjs",
  "bench/hybrid/standalone/product-session-episode.mjs",
  "scripts/standalone-session-admission.ts", "scripts/standalone-session-wake-scheduler.ts", "scripts/standalone-session-jobs.ts",
  "scripts/standalone-session-wake-index.ts",
  "scripts/standalone-session-recovery.ts",
  "scripts/standalone-session-observer.ts", "scripts/standalone-session-routes.ts",
  "scripts/standalone-edit-decision.ts",
  "scripts/standalone-conversation-storage.ts",
  "scripts/standalone-native-lifecycle.ts", "scripts/standalone-native-collector.ts",
  "scripts/native-writer-collection.ts", "scripts/native-workspace-writer.ts", "scripts/workspace-check-machine.ts", "scripts/workspace-check-docker.ts",
  "bench/hybrid/harness/native-writer-runner.ts", "bench/hybrid/vm/run.ts",
]
const hash = value => createHash("sha256").update(value).digest("hex")
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0

function dockerArgs(args) {
  if (process.platform !== "darwin" || existsSync("/var/run/docker.sock")) return args
  const { uid } = userInfo()
  const result = spawnSync("/usr/bin/dscacheutil", ["-q", "user", "-a", "uid", String(uid)],
    { encoding: "utf8", timeout: 5000, env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" } })
  const home = result.status === 0 ? result.stdout.match(/^dir: (.+)$/m)?.[1] : undefined
  if (!home) throw new Error("local Docker socket owner home is unavailable")
  const socket = join(home, ".docker", "run", "docker.sock")
  const info = lstatSync(socket, { throwIfNoEntry: false })
  if (!info?.isSocket() || info.uid !== uid) throw new Error("local Docker socket is not owned by the current account")
  return ["--host", `unix://${socket}`, ...args]
}

function run(command, args, timeout = 120_000) {
  const finalArgs = command === "docker" ? dockerArgs(args) : args
  const result = Bun.spawnSync([command, ...finalArgs], { cwd: REPO,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C",
      BUN_INSTALL_AUTO: "disable", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout, maxBuffer: 4 * 1024 * 1024 })
  if (result.error || result.exitCode !== 0) throw new Error(`${command} failed with exit ${result.exitCode ?? "unknown"}`)
  return result.stdout.toString()
}

async function walkTree(source, archivePath, options = {}) {
  const result = []
  async function visit(current, target, relativePath) {
    const info = await lstat(current)
    const kind = info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "file"
    if (kind === "file" && !info.isFile()) throw new Error("unsupported-staged-entry")
    result.push({ source: current, name: target, kind, mode: info.mode & 0xffff, size: info.size })
    if (!info.isDirectory()) return
    for (const child of (await readdir(current)).sort()) {
      if (options.ignoreHidden && child.startsWith(".")) continue
      const nextRelative = relativePath ? `${relativePath}/${child}` : child
      await visit(join(current, child), `${target}/${child}`, nextRelative)
    }
  }
  await visit(source, archivePath, "")
  return result
}

async function sourceEntries(productMode) {
  const entries = []
  for (const path of SOURCE_DIRS) entries.push(...await walkTree(join(REPO, path), `rootfs/workspace/repo/${path}`, { ignoreHidden: true }))
  for (const path of [...SOURCE_FILES, ...(productMode ? PRODUCT_SOURCE_FILES : [])]) {
    const source = join(REPO, path), info = await lstat(source)
    assert.ok(info.isFile(), `expected regular source file: ${path}`)
    entries.push({ source, name: `rootfs/workspace/repo/${path}`, kind: "file", mode: info.mode & 0xffff, size: info.size })
  }
  assert.equal(new Set(entries.map(entry => entry.name)).size, entries.length, "duplicate staged source paths")
  return entries
}

async function treeDigest(entries, prefix) {
  const rows = []
  for (const entry of entries) {
    if (entry.kind === "directory" || !entry.name.startsWith(prefix + "/")) continue
    const path = entry.name.slice(prefix.length + 1)
    const bytes = entry.kind === "symlink" ? Buffer.from(await readlink(entry.source)) : undefined
    rows.push({ path, kind: entry.kind, mode: entry.mode & 0o7777, size: bytes?.length ?? entry.size,
      digest: bytes ? hash(bytes) : await hashFile(entry.source) })
  }
  rows.sort((left, right) => compare(left.path, right.path))
  const digest = createHash("sha256")
  for (const row of rows) digest.update(`${row.path}\0${row.kind}\0${row.mode.toString(8)}\0${row.size}\0${row.digest}\n`)
  return { sha256: digest.digest("hex"), files: rows.filter(row => row.kind === "file").length,
    symlinks: rows.filter(row => row.kind === "symlink").length,
    bytes: rows.filter(row => row.kind === "file").reduce((sum, row) => sum + row.size, 0) }
}

async function hashFile(path) {
  const digest = createHash("sha256")
  for await (const chunk of Bun.file(path).stream()) digest.update(chunk)
  return digest.digest("hex")
}

async function manifestForEntries(entries, paths) {
  return Object.fromEntries(await Promise.all(paths.map(async path => {
    const entry = entries.find(value => value.name === `rootfs/workspace/repo/${path}`)
    assert.ok(entry, `source manifest path was not staged: ${path}`)
    const digest = entry.kind === "symlink" ? hash(Buffer.from(await readlink(entry.source))) : await hashFile(entry.source)
    return [path, digest]
  })))
}

async function workingManifest(paths) {
  return Object.fromEntries(await Promise.all(paths.map(async path => {
    const source = join(REPO, path), info = await lstat(source)
    assert.ok(info.isFile() || info.isSymbolicLink(), `source manifest path is not a file: ${path}`)
    const digest = info.isSymbolicLink() ? hash(Buffer.from(await readlink(source))) : await hashFile(source)
    return [path, digest]
  })))
}

async function copyEntry(entry, stageRoot) {
  const relativePath = entry.name.slice("rootfs/workspace/repo/".length)
  const destination = join(stageRoot, relativePath)
  if (entry.kind === "directory") await mkdir(destination, { recursive: true, mode: entry.mode & 0o777 })
  else if (entry.kind === "symlink") await symlink(await readlink(entry.source), destination)
  else {
    await mkdir(dirname(destination), { recursive: true, mode: 0o755 })
    await copyFile(entry.source, destination)
  }
  if (entry.kind !== "symlink") await chmod(destination, entry.mode & 0o777)
}

function verifyImage() {
  const image = JSON.parse(run("docker", ["image", "inspect", IMAGE]))[0]
  const entrypoint = "/usr/local/bin/bun\0--no-env-file\0--no-install\0--config=/opt/aboiteau-check/bunfig.toml\0/opt/aboiteau-check/runtime/check/bootstrap.ts"
  assert.equal(image?.Id, IMAGE)
  assert.equal(image?.Os, "linux")
  assert.equal(image?.Architecture, "arm64")
  assert.equal(image?.Config?.User, "65532:65532")
  assert.equal(image?.Config?.Entrypoint?.join("\0"), entrypoint)
  assert.equal(image?.Config?.Labels?.["org.aboiteau.check.profile"], "committed-offline-v1")
  return image
}

function validateContainer(state, image, sourceRoot, dependencyRoot, packageRoot) {
  assert.equal(state?.State?.Status, "created")
  assert.equal(state?.Image, IMAGE)
  assert.equal(state?.Config?.User, "65532:65532")
  assert.deepEqual(state?.Config?.Entrypoint, ["/usr/local/bin/bun"])
  assert.equal(state?.HostConfig?.NetworkMode, "none")
  assert.equal(state?.HostConfig?.ReadonlyRootfs, true)
  assert.equal(state?.HostConfig?.Memory, 1024 ** 3)
  assert.equal(state?.HostConfig?.MemorySwap, 1024 ** 3)
  assert.equal(state?.HostConfig?.PidsLimit, 64)
  assert.ok(state?.HostConfig?.CapDrop?.includes("ALL"))
  assert.ok(state?.HostConfig?.SecurityOpt?.includes("no-new-privileges"))
  assert.deepEqual(state?.HostConfig?.Tmpfs, { "/tmp": "rw,exec,nosuid,nodev,size=512m,uid=65532,gid=65532,mode=1777" })
  const mounts = state.Mounts ?? []
  assert.equal(mounts.length, 3)
  const expected = [
    [sourceRoot, "/workspace/repo"],
    [dependencyRoot, "/workspace/repo/runtime/opencode/node_modules"],
    [packageRoot, "/package"],
  ].sort((a, b) => compare(a[1], b[1]))
  const actual = mounts.map(mount => [mount.Source, mount.Destination]).sort((a, b) => compare(a[1], b[1]))
  assert.deepEqual(actual, expected)
  assert.ok(mounts.every(mount => mount.Type === "bind" && mount.RW === false), "all host mounts are read-only")
  assert.equal(image.Id, IMAGE)
}

async function main() {
  assert.equal(process.platform, "darwin", "container runner executes on the local Docker Desktop host")
  const [archive, dependencyRoot, mode, extra] = process.argv.slice(2)
  assert.ok(archive && dependencyRoot && (mode === undefined || mode === "--product") && extra === undefined,
    "Usage: bun verify-portable-container.mjs PINNED_STOW_ARCHIVE.tgz FROZEN_LINUX_DEPENDENCY_DIR [--product]")
  const productMode = mode === "--product"
  const sourceManifestPaths = productMode
    ? await (await import("./product-source.mjs")).productManifestPaths(REPO, SOURCE_MANIFEST_PATHS)
    : SOURCE_MANIFEST_PATHS
  assert.ok((await lstat(archive)).isFile(), "pinned Stow archive is missing")
  assert.ok((await lstat(join(dependencyRoot, "node_modules"))).isDirectory(), "frozen Linux node_modules is missing")

  const identity = await getOfflineQemuIdentity("hvf")
  const qemuIdentityEvidence = {
    schemaVersion: 1,
    status: "verified-cold-cache-identity",
    guestStarted: false,
    cacheBuild: "pinned stopped checker image; --pull=never; --network=none",
    identity,
  }
  const qemuIdentityTempPath = "/private/tmp/hybrid-portable-opencode-qemu-cache-2026-12-02.json"
  await writeFile(qemuIdentityTempPath, JSON.stringify(qemuIdentityEvidence, null, 2) + "\n", { mode: 0o600 })
  await writeFile(join(REPO, "docs/evidence/hybrid-portable-opencode-qemu-cache-2026-12-02.json"),
    JSON.stringify(qemuIdentityEvidence, null, 2) + "\n", { mode: 0o644 })
  const image = verifyImage()
  const runDirectory = await mkdtemp(join(tmpdir(), "portable-linux-container-"))
  await chmod(runDirectory, 0o700)
  const sourceRoot = join(runDirectory, "repo")
  const dependencyMount = join(dependencyRoot, "node_modules")
  const packageRoot = join(runDirectory, "package")
  const outputPath = join(runDirectory, "raw-receipt.json")
  const logPath = join(runDirectory, "container-output.log")
  let containerName, containerID, started = false, guestReceipt, phase = "offline-linux-identity"
  let sourceDigestSummary, stagedDigestSummary, sourceDriftPaths = []
  try {
    phase = "stow-package"
    const preparedPackage = join(runDirectory, "built-package")
    JSON.parse(run(process.execPath, ["--no-install", join(REPO, "scripts/package-workspace-host.ts"),
      "linux-arm64", resolve(archive), preparedPackage]))
    const packageManifest = JSON.parse(await readFile(join(preparedPackage, "manifest.json"), "utf8"))
    const binaryPath = join(preparedPackage, "stow-s3")
    const stowBinarySHA256 = packageManifest.files["stow-s3"].sha256
    assert.equal(await hashFile(binaryPath), stowBinarySHA256)

    phase = "source-staging"
    const entries = await sourceEntries(productMode)
    phase = "frozen-dependency-lock"
    const preparedPackageJSON = await readFile(join(dependencyRoot, "package.json"))
    const preparedLock = await readFile(join(dependencyRoot, "bun.lock"))
    assert.deepEqual(preparedPackageJSON, await readFile(join(REPO, "runtime/opencode/package.json")))
    assert.deepEqual(preparedLock, await readFile(join(REPO, "runtime/opencode/bun.lock")))
    const dependencyEntries = await walkTree(dependencyMount, "rootfs/workspace/repo/runtime/opencode/node_modules")
    const dependencies = await treeDigest(dependencyEntries, "rootfs/workspace/repo/runtime/opencode/node_modules")

    phase = "source-copy-validation"
    await mkdir(sourceRoot, { recursive: true, mode: 0o755 })
    for (const entry of entries.sort((a, b) => a.name.split("/").length - b.name.split("/").length || compare(a.name, b.name))) {
      await copyEntry(entry, sourceRoot)
    }
    await mkdir(join(sourceRoot, "runtime/opencode/node_modules"), { mode: 0o755 })
    if (productMode) await symlink("runtime/opencode/node_modules", join(sourceRoot, "node_modules"))
    const stagedEntries = await walkTree(sourceRoot, "rootfs/workspace/repo")
    const sourceTree = await treeDigest(stagedEntries, "rootfs/workspace/repo")
    const sourceManifest = await manifestForEntries(stagedEntries, sourceManifestPaths)
    await mkdir(packageRoot, { mode: 0o755 })
    await copyFile(binaryPath, join(packageRoot, "stow-s3"))
    await chmod(join(packageRoot, "stow-s3"), 0o555)
    const driverSource = join(import.meta.dir, "portable-linux-driver.mjs")
    await copyFile(driverSource, join(packageRoot, "managed-linux-smoke.mjs"))
    await chmod(join(packageRoot, "managed-linux-smoke.mjs"), 0o444)
    const input = { schemaVersion: 1, productMode, stowBinarySHA256,
      packageJSONSHA256: hash(preparedPackageJSON), bunLockSHA256: hash(preparedLock),
      sourceTree, dependencies, sourceManifest }
    await writeFile(join(packageRoot, "portable-input.json"), JSON.stringify(input), { mode: 0o444 })
    sourceDigestSummary = sourceTree
    stagedDigestSummary = sourceTree

    phase = "container-create"
    containerName = `portable-linux-${randomUUID()}`
    const args = ["create", "--pull=never", "--network=none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "1073741824",
      "--memory-swap", "1073741824", "--cpus", "1", "--ulimit", "nofile=128:128",
      "--user", "65532:65532", "--workdir", "/workspace/repo/runtime/opencode",
      "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=512m,uid=65532,gid=65532,mode=1777",
      "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp", "--env", "LANG=C",
      "--env", "BUN_INSTALL_AUTO=disable", "--env", "BUN_RUNTIME_TRANSPILER_CACHE_PATH=0",
      "--mount", `type=bind,source=${sourceRoot},target=/workspace/repo,readonly`,
      "--mount", `type=bind,source=${dependencyMount},target=/workspace/repo/runtime/opencode/node_modules,readonly`,
      "--mount", `type=bind,source=${packageRoot},target=/package,readonly`,
      "--name", containerName, "--entrypoint", "/usr/local/bin/bun", IMAGE,
      "--no-env-file", "--no-install", "--config=/opt/aboiteau-check/bunfig.toml",
      "/package/managed-linux-smoke.mjs"]
    containerID = run("docker", args).trim()
    assert.match(containerID, /^[a-f0-9]{64}$/)
    const state = JSON.parse(run("docker", ["inspect", containerName]))[0]
    phase = "container-isolation-validation"
    validateContainer(state, image, sourceRoot, dependencyMount, packageRoot)
    phase = "container-execution"
    const startedResult = Bun.spawnSync(["docker", "start", "--attach", containerName], {
      cwd: REPO, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 600_000, maxBuffer: 16 * 1024 * 1024,
    })
    started = true
    const stdout = startedResult.stdout.toString("utf8")
    const stderr = startedResult.stderr.toString("utf8")
    await writeFile(logPath, stdout + stderr, { mode: 0o600 })
    phase = "receipt-validation"
    const line = stdout.split(/\r?\n/).find(value => value.startsWith("{\"result\":"))
    assert.ok(line, "Linux container did not return the portable receipt")
    guestReceipt = JSON.parse(line)
    assert.equal(startedResult.exitCode, 0, "portable Linux container failed")
    assert.equal(guestReceipt.result, "passed")
    const inspectAfter = JSON.parse(run("docker", ["inspect", containerName]))[0]
    assert.equal(inspectAfter.State?.Status, "exited")
    assert.equal(inspectAfter.State?.ExitCode, 0)
    validateContainer({ ...inspectAfter, State: { Status: "created" } }, image, sourceRoot, dependencyMount, packageRoot)
    phase = "source-drift-check"
    const currentManifest = await workingManifest(sourceManifestPaths)
    sourceDriftPaths = sourceManifestPaths.filter(path => currentManifest[path] !== sourceManifest[path])
    assert.deepEqual(sourceDriftPaths, [], "a verifier input changed during Linux qualification")
    phase = "container-cleanup"
    run("docker", ["rm", containerName])
    containerName = undefined

    const suffix = productMode ? "product-linux" : "linux"
    const receipt = {
      schemaVersion: 1,
      status: "passed",
      verifier: productMode
        ? "portable OpenCode product message pipeline on existing local Linux ARM64 container"
        : "portable OpenCode fixture on existing local Linux ARM64 container",
      backend: {
        kind: "container-on-existing-linux-service-vm",
        imageID: IMAGE,
        imageOS: image.Os,
        imageArchitecture: image.Architecture,
        serviceVMAlreadyRunning: true,
        taskVMStarts: 0,
        guestVMStarted: false,
        containerNetwork: "none (loopback only)",
        rootFilesystemReadOnly: true,
        user: "65532:65532",
        capabilities: "all dropped; no-new-privileges",
        pidsLimit: 64,
        memoryBytes: 1024 ** 3,
        tmpfs: "/tmp, 512 MiB, exec enabled for the verified private Stow copy",
        bindMounts: [
          { target: "/workspace/repo", source: "scoped staged source", readOnly: true },
          { target: "/workspace/repo/runtime/opencode/node_modules", source: "frozen Linux ARM64 dependencies", readOnly: true },
          { target: "/package", source: "verified Stow binary and driver input", readOnly: true },
        ],
        hostHomeOrCredentialsMounted: false,
      },
      invocation: {
        archiveSHA256: await hashFile(archive),
        dependencyDirectory: resolve(dependencyRoot),
        containerID,
        containerCleanupConfirmed: true,
        command: `bun verify-portable-container.mjs PINNED_STOW_ARCHIVE.tgz FROZEN_LINUX_DEPENDENCY_DIR${productMode ? " --product" : ""}`,
      },
      qemuIdentity: identity,
      fingerprints: {
        runnerSHA256: await hashFile(import.meta.filename),
        guestDriverSHA256: await hashFile(join(import.meta.dir, "portable-linux-driver.mjs")),
        sourceTreeSHA256: sourceTree.sha256,
        sourceManifestSHA256: hash(JSON.stringify(sourceManifest)),
        dependencyTreeSHA256: dependencies.sha256,
        runtimePackageJSONSHA256: input.packageJSONSHA256,
        runtimeBunLockSHA256: input.bunLockSHA256,
        stowBinarySHA256,
      },
      packageManifest,
      portableReceipt: guestReceipt.receipt,
      portableQualification: guestReceipt.qualification,
      containerOutputSHA256: await hashFile(logPath),
    }
    await writeFile(outputPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 })
    const tempEvidencePath = `/private/tmp/hybrid-portable-opencode-${suffix}-2026-12-02.json`
    await writeFile(tempEvidencePath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 })
    await writeFile(join(REPO, `docs/evidence/hybrid-portable-opencode-${suffix}-2026-12-02.json`),
      JSON.stringify(receipt, null, 2) + "\n", { mode: 0o644 })
    process.stdout.write(JSON.stringify({ output: tempEvidencePath, evidence: `docs/evidence/hybrid-portable-opencode-${suffix}-2026-12-02.json`,
      status: receipt.status, sessionID: receipt.portableReceipt.conversation.sessionID,
      editedRevision: receipt.portableReceipt.workspace.editedRevision,
      dependencyTreeSHA256: dependencies.sha256, containerID }) + "\n")
  } catch (error) {
    const code = error instanceof Error && error.name === "AssertionError" ? "assertion-failed"
      : error instanceof Error && /failed with exit/.test(error.message) ? "command-failed"
        : "unclassified-failure"
    const failure = { schemaVersion: 1, status: "failed", verifier: "portable OpenCode on existing local Linux ARM64 container",
      backend: { kind: "container-on-existing-linux-service-vm", imageID: IMAGE, taskVMStarts: 0, guestVMStarted: false,
        containerStarted: started },
      ...(containerID ? { containerID } : {}), ...(started ? { containerStarted: true } : {}),
      diagnostic: { code, phase, errorSummary: error instanceof Error ? error.message : String(error) },
      ...(sourceDigestSummary && stagedDigestSummary ? { sourceTreeCheck: { expected: sourceDigestSummary, staged: stagedDigestSummary } } : {}),
      ...(sourceDriftPaths.length ? { sourceDriftPaths } : {}),
      ...(guestReceipt ? { guestResult: guestReceipt.result } : {}) }
    const failedLog = await readFile(logPath).catch(() => null)
    if (failedLog) {
      failure.diagnostic.containerOutputSHA256 = hash(failedLog)
      await writeFile("/private/tmp/hybrid-portable-opencode-linux-container-output.log", failedLog, { mode: 0o600 })
    }
    await writeFile(outputPath, JSON.stringify(failure, null, 2) + "\n", { mode: 0o600 })
    await writeFile("/private/tmp/hybrid-portable-opencode-linux-failure-2026-12-02.json",
      JSON.stringify(failure, null, 2) + "\n", { mode: 0o600 })
    process.stderr.write(JSON.stringify({ output: outputPath, status: "failed", diagnostic: code }) + "\n")
    process.exitCode = 1
  } finally {
    if (containerName) {
      try { run("docker", ["rm", "--force", containerName]) } catch { /* Preserve the primary diagnostic. */ }
    }
    await rm(runDirectory, { recursive: true, force: true })
  }
}

if (import.meta.main) await main()
