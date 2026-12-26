import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { Readable } from "node:stream"
import { createReadStream, createWriteStream } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises"
import { createGzip } from "node:zlib"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { pipeline } from "node:stream/promises"
import { getOfflineQemuIdentity } from "../vm/run.ts"

const REPO = resolve(import.meta.dir, "../../..")
const CACHE = "/private/tmp/aboiteau-qemu-check-cache-v1"
const QEMU = "/Applications/Docker.app/Contents/MacOS/qemu-system-aarch64"
const KERNEL = "/Applications/Docker.app/Contents/Resources/linuxkit/kernel"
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
const MACHINE_MEMORY = "2048M"
const VM_TIMEOUT_MS = 600_000
const hash = value => createHash("sha256").update(value).digest("hex")

function cpioHeader(name, mode, inode, size) {
  const nameSize = Buffer.byteLength(name) + 1
  return Buffer.from("070701" + [inode, mode, 0, 0, 1, 0, size, 0, 0, 0, 0, nameSize, 0]
    .map(value => value.toString(16).padStart(8, "0")).join(""), "ascii")
}

const padding = size => Buffer.alloc((4 - size % 4) % 4)
const depth = path => path.split("/").length

async function walkTree(source, archivePath, options = {}) {
  const result = []
  async function visit(current, target, relativePath) {
    const info = await lstat(current)
    const entry = { source: current, name: target, kind: info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "file",
      mode: info.mode & 0xffff, size: info.size, info }
    if (entry.kind === "file" && !info.isFile()) throw new Error("Unsupported staged filesystem entry")
    result.push(entry)
    if (!info.isDirectory()) return
    for (const child of (await readdir(current)).sort()) {
      const nextRelative = relativePath ? `${relativePath}/${child}` : child
      if (options.exclude?.has(nextRelative)) continue
      if (options.ignoreHidden && child.startsWith(".")) continue
      await visit(join(current, child), `${target}/${child}`, nextRelative)
    }
  }
  await visit(source, archivePath, "")
  return result
}

async function treeDigest(entries, prefix) {
  const rows = []
  for (const entry of entries) {
    if (entry.kind === "directory" || !entry.name.startsWith(prefix + "/")) continue
    const path = entry.name.slice(prefix.length + 1)
    const bytes = entry.kind === "symlink" ? Buffer.from(await readlink(entry.source)) : undefined
    const fileHash = bytes ? hash(bytes) : await hashFile(entry.source)
    const size = bytes ? bytes.length : entry.size
    rows.push({ path, kind: entry.kind, mode: entry.mode & 0o7777, size, digest: fileHash })
  }
  rows.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  const digest = createHash("sha256")
  for (const row of rows) digest.update(`${row.path}\0${row.kind}\0${row.mode.toString(8)}\0${row.size}\0${row.digest}\n`)
  return { sha256: digest.digest("hex"), files: rows.filter(row => row.kind === "file").length,
    symlinks: rows.filter(row => row.kind === "symlink").length,
    bytes: rows.filter(row => row.kind === "file").reduce((sum, row) => sum + row.size, 0) }
}

async function* cpioBytes(entries) {
  let inode = 1
  for (const entry of entries) {
    const content = entry.kind === "symlink" ? Buffer.from(await readlink(entry.source)) : entry.data
    const size = content ? content.length : entry.kind === "file" ? entry.size : 0
    const name = Buffer.from(entry.name + "\0")
    const header = cpioHeader(entry.name, entry.mode, inode++, size)
    yield header; yield name; yield padding(header.length + name.length)
    if (content) yield content
    else if (entry.kind === "file") for await (const chunk of createReadStream(entry.source)) yield chunk
    yield padding(size)
  }
  const trailer = Buffer.from("TRAILER!!!")
  const header = cpioHeader("TRAILER!!!", 0, inode, 0)
  yield header; yield Buffer.concat([trailer, Buffer.from([0])]); yield padding(header.length + trailer.length + 1)
}

async function hashFile(path) {
  const digest = createHash("sha256")
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest("hex")
}

let sourceEntriesByPath = new Map()

async function readSourceManifest() {
  return Object.fromEntries(await Promise.all(SOURCE_MANIFEST_PATHS.map(async path => {
    const entry = sourceEntriesByPath.get(path)
    if (!entry) throw new Error(`Source manifest path was not staged: ${path}`)
    const digest = entry.kind === "symlink" ? hash(Buffer.from(await readlink(entry.source))) : await hashFile(entry.source)
    return [path, digest]
  })))
}

async function assertFrozenRuntime(dependencyRoot) {
  const currentPackage = await readFile(join(REPO, "runtime/opencode/package.json"))
  const currentLock = await readFile(join(REPO, "runtime/opencode/bun.lock"))
  const preparedPackage = await readFile(join(dependencyRoot, "package.json"))
  const preparedLock = await readFile(join(dependencyRoot, "bun.lock"))
  assert.deepEqual(preparedPackage, currentPackage, "frozen Linux runtime package.json differs from source")
  assert.deepEqual(preparedLock, currentLock, "frozen Linux runtime bun.lock differs from source")
  return { packageJSONSHA256: hash(preparedPackage), bunLockSHA256: hash(preparedLock) }
}

async function cachedInitramfs(identity) {
  for (const entry of await readdir(CACHE, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = join(CACHE, entry.name)
    try {
      const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))
      if (manifest.rootfsSHA256 !== identity.rootfsSHA256 || manifest.initramfsSHA256 !== identity.initramfsSHA256) continue
      const path = join(directory, "initramfs.gz")
      assert.equal(await hashFile(path), identity.initramfsSHA256)
      return path
    } catch { /* Ignore unrelated cache entries. */ }
  }
  throw new Error("Verified cached initramfs unavailable")
}

function run(command, args, timeout = 120_000) {
  const result = Bun.spawnSync([command, ...args], { cwd: REPO,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C",
      GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0", GO111MODULE: "off", GOCACHE: "/private/tmp/aboiteau-go-build-cache" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout })
  if (result.exitCode !== 0) throw new Error(`${command} failed with exit ${result.exitCode}`)
  return result.stdout.toString()
}

async function sourceTreeEntries() {
  const entries = []
  for (const path of SOURCE_DIRS) {
    entries.push(...await walkTree(join(REPO, path), `rootfs/workspace/repo/${path}`, { ignoreHidden: true }))
  }
  for (const path of SOURCE_FILES) {
    const source = join(REPO, path), info = await lstat(source)
    assert.ok(info.isFile(), `Expected regular source file: ${path}`)
    entries.push({ source, name: `rootfs/workspace/repo/${path}`, kind: "file", mode: info.mode & 0xffff, size: info.size, info })
  }
  const names = entries.map(entry => entry.name)
  assert.equal(new Set(names).size, names.length, "duplicate staged source paths")
  sourceEntriesByPath = new Map(entries.map(entry => [entry.name.slice("rootfs/workspace/repo/".length), entry]))
  return entries
}

async function stagedEntries(sourceEntries, nodeModules, binaryPath, inputJSON, guestInit) {
  const entries = []
  const addDirectory = name => entries.push({ kind: "directory", name, mode: 0o040755, size: 0 })
  for (const name of ["rootfs/workspace", "rootfs/workspace/repo", "rootfs/workspace/repo/runtime", "rootfs/workspace/repo/runtime/opencode",
    "rootfs/workspace/repo/blood", "rootfs/workspace/repo/blood/backend",
    "rootfs/workspace/repo/scripts", "rootfs/workspace/repo/bench", "rootfs/workspace/repo/bench/hybrid",
    "rootfs/workspace/repo/bench/hybrid/standalone", "rootfs/package"]) addDirectory(name)
  entries.push(...sourceEntries)
  entries.push(...await walkTree(nodeModules, "rootfs/workspace/repo/runtime/opencode/node_modules"))
  const guestDriver = join(import.meta.dir, "portable-linux-driver.mjs")
  entries.push({ name: "init", kind: "file", mode: 0o100755, data: await readFile(guestInit) })
  entries.push({ name: "rootfs/package/stow-s3", kind: "file", mode: 0o100555, source: binaryPath, size: (await lstat(binaryPath)).size })
  entries.push({ name: "rootfs/package/portable-input.json", kind: "file", mode: 0o100444, data: Buffer.from(JSON.stringify(inputJSON)) })
  entries.push({ name: "rootfs/package/managed-linux-smoke.mjs", kind: "file", mode: 0o100444, source: guestDriver,
    size: (await lstat(guestDriver)).size })
  const names = entries.map(entry => entry.name)
  assert.equal(new Set(names).size, names.length, "duplicate CPIO paths")
  entries.sort((left, right) => depth(left.name) - depth(right.name) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return entries
}

function portableRecord(serial) {
  const normalized = serial.replace(/\r\n/g, "\n")
  const line = normalized.split("\n").find(value => value.startsWith("MANAGED_QEMU_RESULT:"))
  assert.ok(line, "Linux guest did not return the portable verifier receipt")
  const result = JSON.parse(line.slice("MANAGED_QEMU_RESULT:".length))
  const exit = normalized.split("\n").find(value => value.startsWith("MANAGED_QEMU_EXIT:"))
  assert.equal(exit, "MANAGED_QEMU_EXIT:0", "portable verifier failed in Linux guest")
  assert.equal(result.result, "passed")
  return result
}

function guestDiagnostic(serial) {
  const line = serial.replace(/\r\n/g, "\n").split("\n").find(value => value.startsWith("MANAGED_QEMU_RESULT:"))
  if (!line) return null
  try {
    const result = JSON.parse(line.slice("MANAGED_QEMU_RESULT:".length))
    return result && result.result === "failed" && result.diagnostic && typeof result.diagnostic.code === "string"
      ? { code: result.diagnostic.code, detail: typeof result.diagnostic.detail === "string" ? result.diagnostic.detail.slice(0, 120) : undefined }
      : null
  } catch { return { code: "malformed-guest-result" } }
}

async function main() {
  assert.equal(process.platform, "darwin", "verifier runs on the local QEMU host")
  const [archive, dependencyRoot, extra] = process.argv.slice(2)
  assert.ok(archive && dependencyRoot && extra === undefined,
    "Usage: bun verify-portable-linux.mjs PINNED_STOW_ARCHIVE.tgz FROZEN_LINUX_DEPENDENCY_DIR")
  assert.ok((await lstat(archive)).isFile(), "pinned Stow archive is missing")
  assert.ok((await lstat(join(dependencyRoot, "node_modules"))).isDirectory(), "frozen Linux node_modules is missing")
  await lstat(QEMU); await lstat(KERNEL)
  const runDirectory = await mkdtemp(join(tmpdir(), "aboiteau-portable-linux-"))
  await chmod(runDirectory, 0o700)
  const output = join(runDirectory, "receipt.json"), serialPath = join(runDirectory, "serial.log")
  const work = join(runDirectory, "work")
  await mkdir(work, { mode: 0o700 })
  let sourceStamp, qemuIdentity, packageManifest, guestResultDiagnostic
  try {
    const preparedRuntime = await assertFrozenRuntime(dependencyRoot)
    const dependencyEntries = await walkTree(join(dependencyRoot, "node_modules"), "rootfs/workspace/repo/runtime/opencode/node_modules")
    const dependencies = await treeDigest(dependencyEntries, "rootfs/workspace/repo/runtime/opencode/node_modules")
    const sourceEntries = await sourceTreeEntries()
    const sourceTree = await treeDigest(sourceEntries, "rootfs/workspace/repo")
    const sourceManifest = await readSourceManifest()
    sourceStamp = { sourceTree, sourceManifestSHA256: hash(JSON.stringify(sourceManifest)), sourceManifest }
    qemuIdentity = await getOfflineQemuIdentity("hvf")
    const packageDirectory = join(work, "package")
    const packageResult = JSON.parse(run(process.execPath, ["--no-install", join(REPO, "scripts/package-workspace-host.ts"),
      "linux-arm64", resolve(archive), packageDirectory]))
    packageManifest = JSON.parse(await readFile(join(packageDirectory, "manifest.json"), "utf8"))
    const binaryPath = join(packageDirectory, "stow-s3")
    const stowBinarySHA256 = packageManifest.files["stow-s3"].sha256
    assert.equal(await hashFile(binaryPath), stowBinarySHA256)
    const input = { schemaVersion: 1, stowBinarySHA256, packageJSONSHA256: preparedRuntime.packageJSONSHA256,
      bunLockSHA256: preparedRuntime.bunLockSHA256, sourceTree, dependencies, sourceManifest }
    const guestInit = join(work, "init")
    run("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", guestInit,
      join(import.meta.dir, "managed-linux-init.go")])
    const initBinarySHA256 = await hashFile(guestInit)
    const entries = await stagedEntries(sourceEntries, join(dependencyRoot, "node_modules"), binaryPath, input, guestInit)
    const combinedInitramfs = join(work, "portable-initramfs.gz")
    const baseInitramfs = await cachedInitramfs(qemuIdentity)
    await pipeline(createReadStream(baseInitramfs), createWriteStream(combinedInitramfs, { flags: "wx", mode: 0o600 }))
    await pipeline(Readable.from(cpioBytes(entries)), createGzip({ level: 6 }), createWriteStream(combinedInitramfs, { flags: "a", mode: 0o600 }))
    const invocation = [QEMU, "-accel", "hvf", "-cpu", "host", "-machine", "virt", "-m", MACHINE_MEMORY, "-smp", "1",
      "-kernel", KERNEL, "-initrd", combinedInitramfs, "-append", "console=ttyAMA0 panic=1", "-serial", `file:${serialPath}`,
      "-monitor", "none", "-display", "none", "-nic", "none", "-no-reboot"]
    const vm = Bun.spawnSync(invocation, { cwd: work, env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: VM_TIMEOUT_MS, maxBuffer: 64 * 1024 })
    const serial = await readFile(serialPath, "utf8").catch(() => "")
    guestResultDiagnostic = guestDiagnostic(serial)
    const portable = vm.exitCode === 0 ? portableRecord(serial) : null
    const receipt = { schemaVersion: 1, status: portable ? "passed" : "failed", verifier: "offline Linux arm64 portable OpenCode qualification",
      serviceVM: true, taskVMStarts: portable ? 0 : null, externalNetworking: "disabled-by-verifier",
      invocation: { command: "bun --no-install bench/hybrid/standalone/verify-portable-linux.mjs PINNED_STOW_ARCHIVE.tgz FROZEN_LINUX_DEPENDENCY_DIR",
        archive: resolve(archive), dependencyRoot: resolve(dependencyRoot) },
      platform: { guest: "linux/arm64", accelerator: "hvf", guestMemory: MACHINE_MEMORY, identityHash: qemuIdentity.identityHash },
      fingerprints: { verifierSHA256: await hashFile(import.meta.filename), guestDriverSHA256: await hashFile(join(import.meta.dir, "portable-linux-driver.mjs")),
        guestInitSourceSHA256: await hashFile(join(import.meta.dir, "managed-linux-init.go")), initBinarySHA256,
        sourceTreeSHA256: sourceStamp.sourceTree.sha256, sourceManifestSHA256: sourceStamp.sourceManifestSHA256,
        dependencyTreeSHA256: dependencies.sha256, runtimePackageJSONSHA256: preparedRuntime.packageJSONSHA256,
        runtimeBunLockSHA256: preparedRuntime.bunLockSHA256 },
      qemu: { sha256: qemuIdentity.qemuSHA256, kernelSHA256: qemuIdentity.kernelSHA256, rootfsSHA256: qemuIdentity.rootfsSHA256,
        initramfsSHA256: qemuIdentity.initramfsSHA256, exitCode: vm.exitCode, signal: vm.signal, stderr: vm.stderr.toString().slice(0, 2000), invocation },
      package: { archiveSHA256: await hashFile(archive), manifestSHA256: hash(await readFile(join(packageDirectory, "manifest.json"))),
        builderReceipt: packageResult, manifest: packageManifest },
      portableReceipt: portable, serialLogSHA256: hash(serial), serialLog: serialPath }
    await writeFile(output, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 })
    if (!portable) throw new Error(`QEMU failed: ${vm.stderr.toString().slice(0, 300)}`)
    process.stdout.write(JSON.stringify({ output, status: receipt.status, sessionID: portable.receipt.conversation.sessionID,
      editedRevision: portable.receipt.workspace.editedRevision, dependencyTreeSHA256: dependencies.sha256 }) + "\n")
  } catch (error) {
    const serial = await readFile(serialPath, "utf8").catch(() => "")
    const receipt = { schemaVersion: 1, status: "failed", verifier: "offline Linux arm64 portable OpenCode qualification",
      serviceVM: true, taskVMStarts: null, failure: error instanceof Error ? error.message.slice(0, 400) : "unknown failure",
      ...(guestResultDiagnostic ? { guestDiagnostic: guestResultDiagnostic } : {}),
      invocation: { command: "bun --no-install bench/hybrid/standalone/verify-portable-linux.mjs PINNED_STOW_ARCHIVE.tgz FROZEN_LINUX_DEPENDENCY_DIR",
        archive: resolve(archive), dependencyRoot: resolve(dependencyRoot) },
      ...(qemuIdentity ? { platform: { guest: "linux/arm64", accelerator: "hvf", identityHash: qemuIdentity.identityHash } } : {}),
      ...(sourceStamp ? { sourceTreeSHA256: sourceStamp.sourceTree.sha256 } : {}),
      serialLogSHA256: hash(serial), serialLog: serialPath }
    await writeFile(output, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 })
    process.stderr.write(JSON.stringify({ output, status: "failed", reason: receipt.failure }) + "\n")
    process.exitCode = 1
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

if (import.meta.main) await main()
