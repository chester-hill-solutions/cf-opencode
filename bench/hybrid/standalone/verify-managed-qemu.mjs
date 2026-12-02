import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile, appendFile } from "node:fs/promises"
import { createReadStream } from "node:fs"
import { createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"
import { gzipSync } from "node:zlib"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { getOfflineQemuIdentity } from "../vm/run.ts"

const REPO = resolve(import.meta.dir, "../../..")
const CACHE = "/private/tmp/aboiteau-qemu-check-cache-v1"
const QEMU = "/Applications/Docker.app/Contents/MacOS/qemu-system-aarch64"
const KERNEL = "/Applications/Docker.app/Contents/Resources/linuxkit/kernel"
const BOOT_TIMEOUT_MS = 180_000
const sha256 = value => createHash("sha256").update(value).digest("hex")

function cpioEntry(name, mode, data, inode) {
  const encodedName = Buffer.from(name + "\0")
  const header = Buffer.from("070701" + [inode, mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, encodedName.length, 0]
    .map(value => value.toString(16).padStart(8, "0")).join(""), "ascii")
  const namePadding = Buffer.alloc((4 - ((header.length + encodedName.length) % 4)) % 4)
  const dataPadding = Buffer.alloc((4 - (data.length % 4)) % 4)
  return Buffer.concat([header, encodedName, namePadding, data, dataPadding])
}

function cpioOverlay(entries) {
  const records = entries.map((entry, index) => cpioEntry(entry.name, entry.mode, entry.data, index + 1))
  records.push(cpioEntry("TRAILER!!!", 0, Buffer.alloc(0), entries.length + 1))
  return gzipSync(Buffer.concat(records), { level: 9 })
}

async function hashFile(path) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

async function cachedInitramfs(identity) {
  const entries = await readdir(CACHE, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = join(CACHE, entry.name)
    try {
      const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))
      if (manifest.rootfsSHA256 !== identity.rootfsSHA256 || manifest.initramfsSHA256 !== identity.initramfsSHA256) continue
      const initramfs = join(directory, "initramfs.gz")
      assert.equal(await hashFile(initramfs), identity.initramfsSHA256, "cached initramfs digest mismatch")
      return initramfs
    } catch { /* Not the matching cache entry. */ }
  }
  throw new Error("Could not locate the verified cached initramfs")
}

function run(command, args, options = {}) {
  const result = Bun.spawnSync([command, ...args], {
    cwd: options.cwd ?? REPO,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C", GOCACHE: "/private/tmp/aboiteau-go-build-cache", GO111MODULE: "off", GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: options.timeout ?? 120_000,
  })
  if (result.exitCode !== 0) throw new Error(`${command} failed with exit ${result.exitCode}`)
  return result.stdout.toString()
}

function parseSmokeRecord(serial) {
  const normalized = serial.replace(/\r\n/g, "\n")
  const line = normalized.split("\n").find(value => value.startsWith("MANAGED_QEMU_RESULT:"))
  if (!line) throw new Error("QEMU guest did not return the managed Linux smoke result")
  const resultText = line.slice("MANAGED_QEMU_RESULT:".length)
  const result = JSON.parse(resultText)
  const exitLine = normalized.split("\n").find(value => value.startsWith("MANAGED_QEMU_EXIT:"))
  assert.equal(exitLine, "MANAGED_QEMU_EXIT:0", "managed Linux smoke failed in the guest")
  assert.equal(result.result, "passed", "managed Linux smoke assertions did not pass")
  return result
}

async function main() {
  assert.equal(process.platform, "darwin", "this verifier expects the local macOS QEMU cache host")
  const [stowArchive, extra] = process.argv.slice(2)
  assert.ok(stowArchive && extra === undefined, "Usage: bun verify-managed-qemu.mjs PINNED_STOW_ARCHIVE.tgz")
  assert.equal((await lstat(stowArchive)).isFile(), true, "pinned local Stow archive is missing")
  await lstat(QEMU); await lstat(KERNEL)
  const runDir = await mkdtemp(join(tmpdir(), "aboiteau-managed-qemu-"))
  await chmod(runDir, 0o700)
  const output = join(runDir, "receipt.json")
  const serialPath = join(runDir, "serial.log")
  const identity = await getOfflineQemuIdentity("hvf")
  const sourceSHA256 = await hashFile(stowArchive)
  const smokeSourcePath = join(import.meta.dir, "managed-linux-smoke.mjs")
  const guestInitSourcePath = join(import.meta.dir, "managed-linux-init.go")
  const verifierSHA256 = await hashFile(import.meta.filename)
  const smokeSHA256 = await hashFile(smokeSourcePath)
  const guestInitSourceSHA256 = await hashFile(guestInitSourcePath)
  const work = join(runDir, "work")
  await mkdir(work, { mode: 0o700 })
  const packageDir = join(work, "package")
  const guestInit = join(work, "init")
  const combinedInitrd = join(work, "initramfs-with-managed-overlay.gz")
  const overlayPath = join(work, "overlay.cpio.gz")
  try {
    const packageResult = JSON.parse(run(process.execPath, ["--no-install", join(REPO, "scripts/package-workspace-host.ts"),
      "linux-arm64", stowArchive, packageDir], { timeout: 120_000 }))
    const packageManifest = JSON.parse(await readFile(join(packageDir, "manifest.json"), "utf8"))
    const smokePath = join(packageDir, "managed-linux-smoke.mjs")
    await copyFile(smokeSourcePath, smokePath)
    await chmod(smokePath, 0o444)
    assert.equal(createHash("sha256").update(await readFile(join(packageDir, "stow-s3"))).digest("hex"), packageManifest.files["stow-s3"].sha256)
    run("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", guestInit, guestInitSourcePath], { timeout: 120_000 })
    const guestInitBinarySHA256 = await hashFile(guestInit)
    const overlay = cpioOverlay([
      { name: "init", mode: 0o100755, data: await readFile(guestInit) },
      { name: "rootfs/package", mode: 0o040755, data: Buffer.alloc(0) },
      { name: "rootfs/package/import-host.js", mode: 0o100555, data: await readFile(join(packageDir, "import-host.js")) },
      { name: "rootfs/package/manifest.json", mode: 0o100444, data: await readFile(join(packageDir, "manifest.json")) },
      { name: "rootfs/package/managed-linux-smoke.mjs", mode: 0o100444, data: await readFile(smokePath) },
      { name: "rootfs/package/stow-s3", mode: 0o100555, data: await readFile(join(packageDir, "stow-s3")) },
    ])
    await writeFile(overlayPath, overlay, { mode: 0o600, flag: "wx" })
    await pipeline(createReadStream(await cachedInitramfs(identity)), createWriteStream(combinedInitrd, { flags: "wx", mode: 0o600 }))
    await appendFile(combinedInitrd, overlay)
    const qemuArgs = ["-accel", "hvf", "-cpu", "host", "-machine", "virt", "-m", "1024M", "-smp", "1",
      "-kernel", KERNEL, "-initrd", combinedInitrd, "-append", "console=ttyAMA0 panic=1",
      "-serial", `file:${serialPath}`, "-monitor", "none", "-display", "none", "-nic", "none", "-no-reboot"]
    const invocation = [QEMU, ...qemuArgs]
    const vm = Bun.spawnSync(invocation, { cwd: work, env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: BOOT_TIMEOUT_MS, maxBuffer: 64 * 1024 })
    const serial = await readFile(serialPath, "utf8").catch(() => "")
    await writeFile(output, JSON.stringify({
      schemaVersion: 1,
      result: vm.exitCode === 0 ? "passed" : "failed",
      verifier: "offline Linux arm64 QEMU service smoke",
      serviceVM: true,
      taskVMsStarted: 0,
      externalNetworking: "disabled-by-verifier",
      invocation: { command: "bun --no-install bench/hybrid/standalone/verify-managed-qemu.mjs PINNED_STOW_ARCHIVE.tgz", archive: stowArchive },
      fingerprints: { verifierSHA256, smokeSHA256, guestInitSourceSHA256, guestInitBinarySHA256 },
      qemu: { accelerator: "hvf", sha256: identity.qemuSHA256, kernelSHA256: identity.kernelSHA256,
        rootfsSHA256: identity.rootfsSHA256, initramfsSHA256: identity.initramfsSHA256, identityHash: identity.identityHash,
        exitCode: vm.exitCode, signal: vm.signal, stderr: vm.stderr.toString().slice(0, 4000), invocation },
      package: { archiveSHA256: sourceSHA256, hostSHA256: packageManifest.files["import-host.js"].sha256,
        stowSHA256: packageManifest.files["stow-s3"].sha256,
        manifestSHA256: await hashFile(join(packageDir, "manifest.json")), manifest: packageResult },
      smoke: vm.exitCode === 0 ? parseSmokeRecord(serial) : null,
      serialLogSHA256: sha256(serial),
      serialLog: serialPath,
    }, null, 2) + "\n", { mode: 0o600 })
    const report = JSON.parse(await readFile(output, "utf8"))
    if (report.result !== "passed") throw new Error(`QEMU did not exit successfully: ${vm.stderr.toString().slice(0, 500)}`)
    process.stdout.write(JSON.stringify({ output, result: report.result, qemuIdentity: identity.identityHash,
      packageStowSHA256: report.package.stowSHA256, assertions: report.smoke.assertions }) + "\n")
  } catch (error) {
    const serial = await readFile(serialPath, "utf8").catch(() => "")
    const report = { schemaVersion: 1, result: "failed", verifier: "offline Linux arm64 QEMU service smoke",
      serviceVM: true, taskVMsStarted: 0, failure: error instanceof Error ? error.message.slice(0, 300) : "unknown failure",
      externalNetworking: "disabled-by-verifier",
      invocation: { command: "bun --no-install bench/hybrid/standalone/verify-managed-qemu.mjs PINNED_STOW_ARCHIVE.tgz", archive: stowArchive },
      fingerprints: { verifierSHA256, smokeSHA256, guestInitSourceSHA256 },
      serialLogSHA256: sha256(serial), serialLog: serialPath }
    await writeFile(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
    process.stderr.write(JSON.stringify({ output, result: "failed", reason: report.failure }) + "\n")
    process.exitCode = 1
  } finally {
    await rm(packageDir, { recursive: true, force: true }).catch(() => {})
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

if (import.meta.main) await main()
