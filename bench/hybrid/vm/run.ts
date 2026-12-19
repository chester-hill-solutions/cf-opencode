import { createHash, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createReadStream, existsSync, lstatSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseWorkspaceCheckRequest } from "../../../src/workspace-check"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { buildWorkspaceRevisionSnapshot } from "../../../src/workspace-revision-snapshot"
import { workspaceEditError } from "../../../src/native-writer-edits"

export const PINNED_CHECKER_IMAGE = "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2"
const QEMU = "/Applications/Docker.app/Contents/MacOS/qemu-system-aarch64"
const KERNEL = "/Applications/Docker.app/Contents/Resources/linuxkit/kernel"
const CACHE = "/private/tmp/aboiteau-qemu-check-cache-v1"
const INPUT_MAGIC = Buffer.from("ABOITEAU-JOB-V1\0")
const RESULT_MAGIC = Buffer.from("ABOITEAU-RESULT1")
const HEADER_SIZE = 512
const MAX_INPUT = 48 * 1024 * 1024
const MAX_RESULT = 1024 * 1024
const MAX_CAPTURE_RESULT = 4 * 1024 * 1024
const MAX_LOG = 64 * 1024
const MAX_EDIT_FILES = 64
const MAX_EDIT_FILE_BYTES = 256 * 1024
const comparePath = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0

export interface OfflineQemuInput { request: unknown; snapshot: unknown }
export type OfflineQemuAccelerator = "hvf" | "tcg"
export interface OfflineQemuOptions { accelerator: OfflineQemuAccelerator; timeoutGraceMs?: number; expectedIdentity?: OfflineQemuIdentity; captureWorkspaceChanges?: boolean }
export type OfflineQemuWorkspaceChange =
  | { path: string; action: "upsert"; mode: "100644" | "100755"; dataBase64: string; bytes: number; sha256: string }
  | { path: string; action: "delete" }
export interface OfflineQemuWorkspaceEdits {
  schemaVersion: 1
  status: "verified"
  requestID: string
  inputCommitOID: string
  inputTreeOID: string
  inputSnapshotSHA256: string
  finalFiles: Array<{ path: string; mode: "100644" | "100755"; bytes: number; sha256: string }>
  finalFilesSHA256: string
  changes: OfflineQemuWorkspaceChange[]
  changesSHA256: string
}
export interface VMCheckResult {
  status: "completed" | "vm_error" | "timed_out" | "cleanup_failed"
  requestID: string
  imageID: string
  commitOID: string
  treeOID: string
  snapshotSHA256: string
  rootfsSHA256: string | null
  initramfsSHA256: string | null
  qemuSHA256: string
  runnerSHA256: string
  guestInitSHA256: string
  rootfsPreparerSHA256: string
  kernelSHA256: string
  accelerator: OfflineQemuAccelerator | null
  invocation: string[]
  vmStarted: boolean
  qemuStopped: boolean
  qemuStartedAt: string | null
  qemuFinishedAt: string | null
  qemuExitCode: number | null
  qemuSignal: string | null
  commandExitCode: number | null
  commandSignal: string | null
  commandOutcome: string | null
  timedOut: boolean
  outputExceeded: boolean
  stdout: string
  stderr: string
  stdoutBytes: number
  stderrBytes: number
  stdoutSHA256: string | null
  stderrSHA256: string | null
  cleanupConfirmed: boolean
  rootfsCacheHit: boolean
  workspaceEdits?: OfflineQemuWorkspaceEdits
  error?: string
}

export interface OfflineQemuIdentity {
  schemaVersion: 1
  profile: "offline-qemu-arm64-v1"
  imageID: string
  accelerator: OfflineQemuAccelerator
  qemuSHA256: string
  kernelSHA256: string
  runnerSHA256: string
  guestInitSHA256: string
  rootfsPreparerSHA256: string
  rootfsSHA256: string
  initramfsSHA256: string
  identityHash: string
}

type GuestRecord = {
  schemaVersion: number; requestID: string; imageID: string; commitOID: string; argv: string[];
  childUID: number; childGID: number; outcome: string; exitCode: number | null; signal: string;
  timedOut: boolean; outputExceeded: boolean; stdoutBase64: string; stderrBase64: string;
  stdoutBytes: number; stderrBytes: number; stdoutSHA256: string; stderrSHA256: string;
  poweroffIssued: boolean; workspaceFiles?: GuestWorkspaceFile[]; error?: string
}
type GuestWorkspaceFile = { path: string; mode: "100644" | "100755"; bytes: number; sha256: string; contentBase64?: string }

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const errorText = (error: unknown) => error instanceof Error ? error.message.slice(0, 500) : "local VM operation failed"
const hashText = /^[0-9a-f]{64}$/

async function hashFile(filename: string) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(filename)) hash.update(chunk)
  return hash.digest("hex")
}

async function ensurePrivateCacheRoot() {
  await mkdir(CACHE, { recursive: true, mode: 0o700 })
  const [info, canonical] = await Promise.all([lstat(CACHE), realpath(CACHE)])
  if (info.isSymbolicLink() || !info.isDirectory() || canonical !== CACHE || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("VM cache root is not a private owned directory")
  }
}

async function verifyCacheFile(filename: string) {
  const info = await lstat(filename)
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    throw new Error("VM cache contains an unsafe file")
  }
}

async function createOfflineQemuIdentity(prepared: PreparedRootfs, accelerator: OfflineQemuAccelerator): Promise<OfflineQemuIdentity> {
  const [qemu, kernel, guestInit, preparer, runner] = await Promise.all([
    readFile(QEMU), readFile(KERNEL), readFile(join(import.meta.dir, "guest-init.go")), readFile(join(import.meta.dir, "prepare.go")), readFile(join(import.meta.dir, "run.ts")),
  ])
  const values = {
    schemaVersion: 1 as const, profile: "offline-qemu-arm64-v1" as const, imageID: PINNED_CHECKER_IMAGE, accelerator,
    qemuSHA256: sha256(qemu), kernelSHA256: sha256(kernel), runnerSHA256: sha256(runner),
    guestInitSHA256: sha256(guestInit), rootfsPreparerSHA256: sha256(preparer),
    rootfsSHA256: prepared.rootfsSHA, initramfsSHA256: prepared.initramfsSHA,
  }
  return { ...values, identityHash: sha256(Buffer.from(JSON.stringify(values))) }
}

export async function getOfflineQemuIdentity(accelerator: OfflineQemuAccelerator): Promise<OfflineQemuIdentity> {
  if (accelerator !== "hvf" && accelerator !== "tcg") throw new Error("Unsupported QEMU accelerator")
  return createOfflineQemuIdentity(await prepareRootfs(), accelerator)
}

function verifyExpectedIdentity(expected: OfflineQemuIdentity | undefined, actual: OfflineQemuIdentity) {
  if (!expected) return
  const fields: Array<keyof OfflineQemuIdentity> = [
    "schemaVersion", "profile", "imageID", "accelerator", "qemuSHA256", "kernelSHA256", "runnerSHA256",
    "guestInitSHA256", "rootfsPreparerSHA256", "rootfsSHA256", "initramfsSHA256", "identityHash",
  ]
  if (!fields.every(field => expected[field] === actual[field])) {
    throw new Error("Prepared VM identity differs from the pre-claim identity; refusing to launch QEMU")
  }
}

/** Docker Desktop may install only a per-user socket. Keep the CLI's credential-free HOME. */
function localDockerArgs(args: string[]): string[] {
  if (process.platform !== "darwin" || existsSync("/var/run/docker.sock")) return args
  const uid = process.geteuid?.()
  if (uid === undefined) return args
  const account = spawnSync("/usr/bin/dscacheutil", ["-q", "user", "-a", "uid", String(uid)], { encoding: "utf8", timeout: 3000, env: { LANG: "C" } })
  const home = /^dir: (\/[^\r\n]+)$/m.exec(account.stdout)?.[1]
  if (!home) return args
  const socket = join(home, ".docker", "run", "docker.sock")
  const info = lstatSync(socket, { throwIfNoEntry: false })
  return info?.isSocket() && info.uid === uid ? ["--host", `unix://${socket}`, ...args] : args
}

function run(file: string, args: string[], timeout = 30000) {
  const result = spawnSync(file, file === "docker" ? localDockerArgs(args) : args, { encoding: "utf8", timeout, maxBuffer: 1024 * 1024, env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" } })
  if (result.error || result.status !== 0) throw new Error(`${file} failed: ${(result.stderr || result.error?.message || "nonzero exit").slice(0, 400)}`)
  return result.stdout
}

function validatePair(input: OfflineQemuInput) {
  const request = parseWorkspaceCheckRequest(input.request)
  if (request.imageID !== PINNED_CHECKER_IMAGE || JSON.stringify(request.argv) !== JSON.stringify(["bun", "test"])) throw new Error("Only the pinned offline checker request is allowed")
  const snapshotPromise = verifyWorkspaceCheckSnapshot(input.snapshot)
  return { request, snapshotPromise }
}

type PreparedRootfs = { directory: string; hit: boolean; rootfsSHA: string; initramfsSHA: string }

async function cacheKey(kernel: Buffer) {
  const guest = await readFile(join(import.meta.dir, "guest-init.go")), preparer = await readFile(join(import.meta.dir, "prepare.go"))
  return sha256(Buffer.from(`${PINNED_CHECKER_IMAGE}\n${sha256(kernel)}\n${sha256(guest)}\n${sha256(preparer)}`))
}

async function cachedRootfs(directory: string, key: string, kernel: Buffer): Promise<PreparedRootfs | null> {
  try {
    const info = await lstat(directory)
    if (!privateCacheDirectory(info)) return null
    const manifestPath = join(directory, "manifest.json"), initramfsPath = join(directory, "initramfs.gz"), rootfsPath = join(directory, "rootfs.tar")
    await Promise.all([verifyCacheFile(manifestPath), verifyCacheFile(initramfsPath), verifyCacheFile(rootfsPath)])
    const manifestText = await readFile(manifestPath, "utf8"), manifest = JSON.parse(manifestText)
    if (!validManifest(manifest, manifestText, key, kernel)) return null
    if (!await validCachedDigests(rootfsPath, initramfsPath, manifest)) return null
    return { directory, hit: true, rootfsSHA: manifest.rootfsSHA256, initramfsSHA: manifest.initramfsSHA256 }
  } catch { return null }
}

function privateCacheDirectory(info: Awaited<ReturnType<typeof lstat>>) {
  return !info.isSymbolicLink() && info.isDirectory() && info.uid === process.getuid?.() && (Number(info.mode) & 0o077) === 0
}

function validManifest(manifest: Record<string, string>, text: string, key: string, kernel: Buffer) {
  const keys = Object.keys(manifest).sort().join(",")
  return JSON.stringify(manifest) === text && keys === "imageID,initramfsSHA256,kernelSHA256,key,rootfsSHA256,rootfsTarSHA256"
    && manifest.key === key && manifest.imageID === PINNED_CHECKER_IMAGE && manifest.kernelSHA256 === sha256(kernel)
    && [manifest.rootfsSHA256, manifest.rootfsTarSHA256, manifest.initramfsSHA256]
      .every(hash => typeof hash === "string" && hashText.test(hash))
}

async function validCachedDigests(rootfsPath: string, initramfsPath: string, manifest: Record<string, string>) {
  const [rootfsSHA, initramfsSHA] = await Promise.all([hashFile(rootfsPath), hashFile(initramfsPath)])
  return manifest.rootfsTarSHA256 === rootfsSHA && manifest.initramfsSHA256 === initramfsSHA
}

type DockerConfig = { User?: string; Entrypoint?: string[]; Labels?: Record<string, string> }
type DockerImageRecord = { Os?: string; Architecture?: string; Config?: DockerConfig }
type DockerContainerRecord = { State?: { Status?: string }; HostConfig?: { NetworkMode?: string; ReadonlyRootfs?: boolean }; Mounts?: unknown[] }

function imageConfigMatches(config: DockerConfig | undefined) {
  const entrypoint = "/usr/local/bin/bun\0--no-env-file\0--no-install\0--config=/opt/aboiteau-check/bunfig.toml\0/opt/aboiteau-check/runtime/check/bootstrap.ts"
  return config?.User === "65532:65532" && config?.Entrypoint?.join("\0") === entrypoint
    && config?.Labels?.["org.aboiteau.check.profile"] === "committed-offline-v1"
}

function verifyPinnedImage() {
  const image = JSON.parse(run("docker", ["image", "inspect", PINNED_CHECKER_IMAGE]))[0] as DockerImageRecord
  const valid = image?.Os === "linux" && image?.Architecture === "arm64" && imageConfigMatches(image?.Config)
  if (!valid) throw new Error("Pinned checker image configuration differs")
}

function createStoppedImage(container: string) {
  const created = run("docker", ["create", "--pull=never", "--network=none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "536870912", "--memory-swap", "536870912", "--cpus", "1", "--ulimit", "nofile=128:128", "--user", "65532:65532", "--workdir", "/workspace", "--name", container, PINNED_CHECKER_IMAGE]).trim()
  if (!/^[0-9a-f]{64}$/.test(created)) throw new Error("Docker did not create the pinned stopped checker")
  verifyContainerIsolation(JSON.parse(run("docker", ["inspect", container]))[0] as DockerContainerRecord)
}

function verifyContainerIsolation(state: DockerContainerRecord) {
  const safe = [isCreated(state), hasNoNetwork(state), hasReadOnlyRoot(state), hasNoMounts(state)].every(Boolean)
  if (!safe) throw new Error("Preparation container is not stopped and isolated")
}

const isCreated = (state: DockerContainerRecord) => state.State?.Status === "created"
const hasNoNetwork = (state: DockerContainerRecord) => state.HostConfig?.NetworkMode === "none"
const hasReadOnlyRoot = (state: DockerContainerRecord) => state.HostConfig?.ReadonlyRootfs === true
const hasNoMounts = (state: DockerContainerRecord) => state.Mounts?.length === 0

function buildInitramfs(staging: string, archive: string, output: string) {
  const init = join(staging, "init"), preparer = join(staging, "prepare")
  run("env", ["GOCACHE=/private/tmp/aboiteau-go-build-cache", "GO111MODULE=off", "GOOS=linux", "GOARCH=arm64", "CGO_ENABLED=0", "go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", init, join(import.meta.dir, "guest-init.go")], 120000)
  run("env", ["GOCACHE=/private/tmp/aboiteau-go-build-cache", "GO111MODULE=off", "go", "build", "-trimpath", "-buildvcs=false", "-o", preparer, join(import.meta.dir, "prepare.go")], 120000)
  const result = JSON.parse(run(preparer, ["--archive", archive, "--init", init, "--output", output], 120000)) as { rootfsSHA256?: string }
  if (!result.rootfsSHA256 || !hashText.test(result.rootfsSHA256)) throw new Error("Rootfs preparer returned an invalid canonical content digest")
  return result.rootfsSHA256
}

async function publishCache(input: { directory: string; key: string; kernel: Buffer; archivePath: string; initramfsPath: string; rootfsSHA256: string }) {
  const { directory, key, kernel, archivePath, initramfsPath, rootfsSHA256 } = input
  const staging = `${directory}.new-${crypto.randomUUID()}`
  const rootfsTarSHA256 = await hashFile(archivePath), initramfsSHA256 = await hashFile(initramfsPath)
  const manifest = { key, imageID: PINNED_CHECKER_IMAGE, kernelSHA256: sha256(kernel), rootfsSHA256, rootfsTarSHA256, initramfsSHA256 }
  try {
    await mkdir(staging, { recursive: false, mode: 0o700 })
    await copyFile(archivePath, join(staging, "rootfs.tar"))
    await copyFile(initramfsPath, join(staging, "initramfs.gz"))
    await chmod(join(staging, "rootfs.tar"), 0o400)
    await chmod(join(staging, "initramfs.gz"), 0o400)
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest), { mode: 0o400, flag: "wx" })
    await chmod(staging, 0o500)
    await rename(staging, directory)
  } catch (error) {
    await chmod(staging, 0o700).catch(() => {})
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  return { directory, hit: false, rootfsSHA: manifest.rootfsSHA256, initramfsSHA: manifest.initramfsSHA256 }
}

async function prepareRootfs(): Promise<PreparedRootfs> {
  const kernel = await readFile(KERNEL), key = await cacheKey(kernel), directory = join(CACHE, key)
  await ensurePrivateCacheRoot()
  const cached = await cachedRootfs(directory, key, kernel)
  if (cached) return cached
  const lock = await acquireCacheLock(key)
  try {
    const lockedCache = await cachedRootfs(directory, key, kernel)
    return lockedCache ?? await buildRootfsCache(kernel, key, directory)
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
}

async function removeInvalidOwnedCache(directory: string) {
  try {
    const info = await lstat(directory)
    if (!privateCacheDirectory(info)) throw new Error("Refusing to replace an unsafe VM cache entry")
    await chmod(directory, 0o700)
    await rm(directory, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

async function buildRootfsCache(kernel: Buffer, key: string, directory: string): Promise<PreparedRootfs> {
  await removeInvalidOwnedCache(directory)
  const staging = await mkdtemp(join(CACHE, ".prepare-")), container = `aboiteau-qemu-prep-${crypto.randomUUID()}`
  let created = false, failure: unknown, prepared: PreparedRootfs | null = null
  try {
    verifyPinnedImage()
    createStoppedImage(container); created = true
    const archive = join(staging, "rootfs.tar"), initramfs = join(staging, "initramfs.gz")
    run("docker", ["export", "--output", archive, container], 120000)
    run("docker", ["rm", container]); created = false
    const rootfsSHA256 = buildInitramfs(staging, archive, initramfs)
    prepared = await publishCache({ directory, key, kernel, archivePath: archive, initramfsPath: initramfs, rootfsSHA256 })
  } catch (error) { failure = error }
  if (created) {
    try { run("docker", ["rm", container]) } catch { failure = new Error("Preparation container cleanup was not confirmed") }
  }
  try { await rm(staging, { recursive: true, force: true }) } catch { failure = new Error("Preparation files cleanup was not confirmed") }
  if (failure) throw failure
  if (!prepared) throw new Error("Rootfs preparation produced no cache result")
  return prepared
}

async function acquireCacheLock(key: string) {
  const lock = join(CACHE, `.${key}.lock`), deadline = Date.now() + 300_000
  for (;;) {
    let created = false
    try {
      await mkdir(lock, { mode: 0o700 })
      created = true
      await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { mode: 0o400, flag: "wx" })
      return lock
    } catch (error) {
      if (created) await rm(lock, { recursive: true, force: true })
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    if (await removeDeadCacheLock(lock)) continue
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the VM cache preparer")
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

async function removeDeadCacheLock(lock: string) {
  try {
    const owner = JSON.parse(await readFile(join(lock, "owner.json"), "utf8"))
    if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) return false
    try { process.kill(owner.pid, 0); return false }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false
      await rm(lock, { recursive: true, force: true })
      return true
    }
  } catch {
    try {
      const info = await lstat(lock)
      if (Date.now() - info.mtimeMs < 30_000) return false
      await rm(lock, { recursive: true, force: true })
      return true
    } catch { return false }
  }
}

function diskHeader(magic: Buffer, payload: Buffer) {
  if (payload.length === 0 || payload.length > MAX_INPUT) throw new Error("job payload exceeds input bound")
  const disk = Buffer.alloc(HEADER_SIZE + payload.length)
  magic.copy(disk, 0)
  disk.writeUInt32BE(payload.length, 16)
  Buffer.from(sha256(payload), "hex").copy(disk, 20)
  payload.copy(disk, HEADER_SIZE)
  return disk
}

function validateGuestIdentity(value: GuestRecord, requestID: string, commitOID: string) {
  const identityMatches = value.schemaVersion === 1 && value.requestID === requestID && value.commitOID === commitOID
    && value.imageID === PINNED_CHECKER_IMAGE && value.argv.join("\0") === "bun\0test"
    && value.childUID === 65532 && value.childGID === 65532 && value.poweroffIssued === true
  if (!identityMatches) throw new Error("Guest result identity or isolation mismatch")
}

function validateGuestLogs(value: GuestRecord) {
  const stdout = Buffer.from(value.stdoutBase64, "base64"), stderr = Buffer.from(value.stderrBase64, "base64")
  const validLogs = stdout.length <= MAX_LOG && stderr.length <= MAX_LOG
    && stdout.toString("base64") === value.stdoutBase64 && stderr.toString("base64") === value.stderrBase64
    && value.stdoutBytes >= stdout.length && value.stderrBytes >= stderr.length
    && sha256(stdout) === value.stdoutSHA256 && sha256(stderr) === value.stderrSHA256
  if (!validLogs) throw new Error("Guest output record is invalid")
}

async function readGuestRecord(filename: string, requestID: string, commitOID: string, captureWorkspaceChanges: boolean): Promise<GuestRecord> {
  const resultLimit = captureWorkspaceChanges ? MAX_CAPTURE_RESULT : MAX_RESULT
  const payload = await readGuestPayload(filename, resultLimit)
  const value = JSON.parse(payload.toString("utf8")) as GuestRecord
  validateGuestIdentity(value, requestID, commitOID)
  validateGuestLogs(value)
  validateGuestWorkspaceResult(value, captureWorkspaceChanges)
  return value
}

async function readGuestPayload(filename: string, resultLimit: number) {
  const file = await readFile(filename)
  if (file.length !== resultLimit || !file.subarray(0, RESULT_MAGIC.length).equals(RESULT_MAGIC)) throw new Error("Guest result control block is missing")
  const length = file.readUInt32BE(16)
  if (!length || length > resultLimit - HEADER_SIZE) throw new Error("Guest result size is invalid")
  const payload = file.subarray(HEADER_SIZE, HEADER_SIZE + length)
  if (!Buffer.from(sha256(payload), "hex").equals(file.subarray(20, 52))) throw new Error("Guest result digest mismatch")
  return payload
}

function validateGuestWorkspaceResult(value: GuestRecord, captureWorkspaceChanges: boolean) {
  if (captureWorkspaceChanges && value.outcome === "passed" && value.exitCode === 0 && !value.workspaceFiles) throw new Error("Guest omitted requested workspace export")
  if (!captureWorkspaceChanges && value.workspaceFiles !== undefined) throw new Error("Guest returned an unrequested workspace export")
}

type GuestRun = {
  directory: string; started: boolean; qemuStopped: boolean; accelerator: OfflineQemuAccelerator | null; timedOut: boolean;
  record: GuestRecord | null; cleanupConfirmed: boolean; invocation: string[]; qemuStartedAt: string | null; qemuFinishedAt: string | null;
  qemuExitCode: number | null; qemuSignal: string | null; error?: string
}

function qemuArgs(directory: string, prepared: PreparedRootfs) {
  const input = join(directory, "job.raw"), result = join(directory, "result.raw"), serial = join(directory, "serial.log")
  const args = ["-machine", "virt", "-m", "1024M", "-smp", "1", "-kernel", KERNEL, "-initrd", join(prepared.directory, "initramfs.gz"), "-append", "console=ttyAMA0 panic=1", "-serial", `file:${serial}`, "-monitor", "none", "-display", "none", "-nic", "none", "-no-reboot", "-drive", `if=none,id=input,file=${input},format=raw,readonly=on`, "-device", "virtio-blk-device,drive=input", "-drive", `if=none,id=result,file=${result},format=raw`, "-device", "virtio-blk-device,drive=result"]
  return { args, result }
}

function launchQemu(baseArgs: string[], timeoutMs: number, accelerator: OfflineQemuAccelerator) {
  const flags = accelerator === "hvf" ? ["-accel", "hvf", "-cpu", "host"] : ["-accel", "tcg", "-cpu", "max"]
  return runQemuCandidate(flags, baseArgs, timeoutMs, accelerator)
}

function runQemuCandidate(candidate: readonly string[], args: string[], timeoutMs: number, accelerator: OfflineQemuAccelerator) {
  const processResult = spawnSync(QEMU, [...candidate, ...args], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" } })
  const invocation = [QEMU, ...candidate, ...args]
  const started = processResult.status !== null || processResult.signal !== null
  const timedOut = processResult.error?.name === "Error" && /timed out/i.test(processResult.error.message)
  return { processResult, accelerator, invocation, started, timedOut }
}

async function createJobFiles(directory: string, request: ReturnType<typeof parseWorkspaceCheckRequest>, snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, captureWorkspaceChanges: boolean) {
  const baseline = captureWorkspaceChanges ? snapshot.files.map(file => {
    const content = Buffer.from(file.contentBase64, "base64")
    return { path: file.path, mode: file.mode, bytes: content.byteLength, sha256: sha256(content) }
  }) : undefined
  const envelope = Buffer.from(JSON.stringify({ request, snapshot: JSON.parse(snapshot.canonicalJSON), ...(captureWorkspaceChanges ? { captureWorkspaceChanges: true, baseline } : {}) }))
  await writeFile(join(directory, "job.raw"), diskHeader(INPUT_MAGIC, envelope), { mode: 0o400, flag: "wx" })
  await writeFile(join(directory, "result.raw"), Buffer.alloc(captureWorkspaceChanges ? MAX_CAPTURE_RESULT : MAX_RESULT), { mode: 0o600, flag: "wx" })
}
function validExportPath(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 240 || !/^[A-Za-z0-9._/-]+$/.test(value) || value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false
  const parts = value.split("/")
  return parts.length <= 32 && parts.every(part => {
    const folded = part.toLowerCase()
    return part !== "." && part !== ".." && part.length <= 255 && folded !== ".git" && folded !== ".stow" &&
      folded !== ".ssh" && folded !== ".state" && folded !== "node_modules" && !folded.startsWith(".env")
  })
}

function validateExportPaths(paths: string[]) {
  const files = new Set<string>(), directories = new Map<string, string>()
  for (const value of paths) {
    if (!validExportPath(value) || files.has(value.toLowerCase())) workspaceEditError("escaped_path", "Guest workspace export contains an unsafe or duplicate path")
    files.add(value.toLowerCase())
  }
  for (const value of paths) {
    const parts = value.split("/")
    for (let index = 1; index < parts.length; index++) {
      const prefix = parts.slice(0, index).join("/"), folded = prefix.toLowerCase()
      if (files.has(folded)) workspaceEditError("escaped_path", "Guest workspace export contains a file-directory conflict")
      const prior = directories.get(folded)
      if (prior !== undefined && prior !== prefix) workspaceEditError("escaped_path", "Guest workspace export has case-colliding directories")
      directories.set(folded, prefix)
    }
    if (directories.has(value.toLowerCase())) workspaceEditError("escaped_path", "Guest workspace export contains a file-directory conflict")
  }
}

function parseGuestWorkspaceFile(item: unknown): GuestWorkspaceFile {
  if (!item || typeof item !== "object" || Array.isArray(item)) workspaceEditError("unsupported_metadata", "Invalid guest workspace file record")
  const record = item as Record<string, unknown>, hasContent = Object.hasOwn(record, "contentBase64")
  assertGuestFileMetadata(record, hasContent)
  if (hasContent) validateGuestFileContent(record)
  return { path: record.path as string, mode: record.mode as GuestWorkspaceFile["mode"], bytes: Number(record.bytes), sha256: record.sha256 as string,
    ...(hasContent ? { contentBase64: String(record.contentBase64) } : {}) }
}

function assertGuestFileMetadata(record: Record<string, unknown>, hasContent: boolean) {
  const keys = hasContent ? "bytes,contentBase64,mode,path,sha256" : "bytes,mode,path,sha256"
  if (!validExportPath(record.path)) workspaceEditError("escaped_path", "Guest workspace file metadata is invalid")
  if (!guestFileKeysMatch(record, keys) || !validDigest(record.sha256)) workspaceEditError("unsupported_metadata", "Guest workspace file metadata is invalid")
  if (!validGitMode(record.mode) || !boundedGuestFileSize(record.bytes)) workspaceEditError(record.mode === "120000" ? "symlink_not_supported" : !validGitMode(record.mode) ? "unsupported_metadata" : "size_limit", "Guest workspace file metadata is invalid")
}
function guestFileKeysMatch(record: Record<string, unknown>, keys: string) { return Object.keys(record).sort().join(",") === keys }
function validGitMode(value: unknown): value is "100644" | "100755" { return value === "100644" || value === "100755" }
function boundedGuestFileSize(value: unknown) { return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 4 * 1024 * 1024 }
function validDigest(value: unknown): value is string { return typeof value === "string" && hashText.test(value) }

function validateGuestFileContent(record: Record<string, unknown>) {
  if (typeof record.contentBase64 !== "string") workspaceEditError("unsupported_metadata", "Guest workspace content is invalid")
  const content = Buffer.from(record.contentBase64, "base64")
  if (content.length > MAX_EDIT_FILE_BYTES) workspaceEditError("size_limit", "Guest workspace content does not match its digest or bounds")
  if (content.toString("base64") !== record.contentBase64 || content.length !== record.bytes || sha256(content) !== record.sha256) workspaceEditError("invalid_workspace_delta", "Guest workspace content does not match its digest or bounds")
}

function parsedFinalFiles(value: unknown): GuestWorkspaceFile[] {
  if (!Array.isArray(value) || value.length > 2048) workspaceEditError("size_limit", "Guest workspace file list exceeds bounds")
  const files: GuestWorkspaceFile[] = []; let total = 0
  for (const item of value) {
    const file = parseGuestWorkspaceFile(item)
    total += file.bytes
    if (total > 32 * 1024 * 1024) workspaceEditError("size_limit", "Guest workspace file bytes exceed bounds")
    files.push(file)
  }
  files.sort((left, right) => comparePath(left.path, right.path))
  validateExportPaths(files.map(file => file.path))
  return files
}

function normalizedEditChange(value: unknown): OfflineQemuWorkspaceChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) workspaceEditError("unsupported_metadata", "Invalid workspace edit")
  const record = value as Record<string, unknown>
  if (record.action === "delete") return parseDeleteChange(record)
  return parseUpsertChange(record)
}

function parseDeleteChange(record: Record<string, unknown>): OfflineQemuWorkspaceChange {
  const keys = Object.keys(record).sort().join(",")
  if (keys !== "action,path" || !validExportPath(record.path)) workspaceEditError(keys !== "action,path" ? "unsupported_metadata" : "escaped_path", "Workspace deletion record is malformed")
  return { path: record.path as string, action: "delete" }
}

function parseUpsertChange(record: Record<string, unknown>): OfflineQemuWorkspaceChange {
  assertUpsertMetadata(record)
  const dataBase64 = record.dataBase64 as string
  const content = Buffer.from(dataBase64, "base64")
  if (content.toString("base64") !== dataBase64 || content.length !== record.bytes || sha256(content) !== record.sha256) workspaceEditError("invalid_workspace_delta", "Workspace edit bytes do not match their digest")
  return { path: record.path as string, action: "upsert", mode: record.mode as GuestWorkspaceFile["mode"], dataBase64, bytes: Number(record.bytes), sha256: record.sha256 as string }
}
function assertUpsertMetadata(record: Record<string, unknown>) {
  if (record.action !== "upsert" || Object.keys(record).sort().join(",") !== "action,bytes,dataBase64,mode,path,sha256" || typeof record.dataBase64 !== "string") workspaceEditError("unsupported_metadata", "Workspace edit record is malformed")
  if (!validExportPath(record.path)) workspaceEditError("escaped_path", "Workspace edit record is malformed")
  if (!validGitMode(record.mode)) workspaceEditError(record.mode === "120000" ? "symlink_not_supported" : "unsupported_metadata", "Workspace edit record is malformed")
  if (!boundedEditFileSize(record.bytes) || !validDigest(record.sha256)) workspaceEditError(!boundedEditFileSize(record.bytes) ? "size_limit" : "unsupported_metadata", "Workspace edit record is malformed")
}
function boundedEditFileSize(value: unknown) { return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= MAX_EDIT_FILE_BYTES }

function editsDigestPayload(value: Omit<OfflineQemuWorkspaceEdits, "changesSHA256">) {
  return { schemaVersion: value.schemaVersion, status: value.status, requestID: value.requestID, inputCommitOID: value.inputCommitOID,
    inputTreeOID: value.inputTreeOID, inputSnapshotSHA256: value.inputSnapshotSHA256, finalFiles: value.finalFiles,
    finalFilesSHA256: value.finalFilesSHA256, changes: value.changes }
}

/** Revalidate an exported edit result after a process restart using the exact pinned input snapshot. */
export async function verifyOfflineQemuWorkspaceEdits(requestValue: unknown, snapshotValue: unknown, editsValue: unknown): Promise<OfflineQemuWorkspaceEdits> {
  const request = parseWorkspaceCheckRequest(requestValue), snapshot = await verifyWorkspaceCheckSnapshot(snapshotValue)
  const raw = parseEditEnvelope(editsValue, request, snapshot)
  const finalFiles = parsedFinalFiles(raw.finalFiles), finalFilesSHA256 = digestFinalFiles(raw.finalFilesSHA256, finalFiles)
  const changes = parsedChanges(raw.changes)
  verifyExactDelta(snapshot, finalFiles, changes)
  await verifyRevisionContract(snapshot, changes)
  return verifiedEditResult({ request, snapshot, raw, finalFiles, finalFilesSHA256, changes })
}

function parseEditEnvelope(value: unknown, request: ReturnType<typeof parseWorkspaceCheckRequest>, snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>) {
  if (!value || typeof value !== "object" || Array.isArray(value)) workspaceEditError("unsupported_metadata", "Workspace edit export is malformed")
  const raw = value as Record<string, unknown>
  if (!matchesEditEnvelope(raw, request, snapshot)) workspaceEditError("invalid_workspace_delta", "Workspace edit input identity mismatch")
  return raw
}
function matchesEditEnvelope(raw: Record<string, unknown>, request: ReturnType<typeof parseWorkspaceCheckRequest>, snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>) {
  const keys = "changes,changesSHA256,finalFiles,finalFilesSHA256,inputCommitOID,inputSnapshotSHA256,inputTreeOID,requestID,schemaVersion,status"
  return Object.keys(raw).sort().join(",") === keys && raw.schemaVersion === 1 && raw.status === "verified" &&
    raw.requestID === request.requestID && raw.inputCommitOID === snapshot.commit && raw.inputTreeOID === snapshot.tree &&
    raw.inputSnapshotSHA256 === snapshot.snapshotSHA256
}
function digestFinalFiles(value: unknown, finalFiles: OfflineQemuWorkspaceEdits["finalFiles"]) {
  const digest = sha256(Buffer.from(JSON.stringify(finalFiles)))
  if (value !== digest) workspaceEditError("invalid_workspace_delta", "Workspace final file manifest digest mismatch")
  return digest
}
function parsedChanges(value: unknown) {
  if (!Array.isArray(value)) workspaceEditError("unsupported_metadata", "Workspace edit list is malformed")
  if (value.length > MAX_EDIT_FILES) workspaceEditError("size_limit", "Workspace edit count or uniqueness is invalid")
  const changes = value.map(normalizedEditChange).sort((left, right) => comparePath(left.path, right.path))
  if (changes.some((change, index) => index > 0 && changes[index - 1]?.path === change.path)) workspaceEditError("unsupported_metadata", "Workspace edit count or uniqueness is invalid")
  return changes
}
function verifyExactDelta(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, finalFiles: OfflineQemuWorkspaceEdits["finalFiles"], changes: OfflineQemuWorkspaceChange[]) {
  const base = new Map(snapshot.files.map(file => [file.path, { mode: file.mode, content: Buffer.from(file.contentBase64, "base64") }]))
  const final = new Map(finalFiles.map(file => [file.path, file])), byChange = new Map(changes.map(change => [change.path, change]))
  const expected = finalFiles.map(file => verifyFinalEntryDelta(file, base.get(file.path), byChange.get(file.path))).filter(isEditChange)
  expected.push(...snapshot.files.filter(file => !final.has(file.path)).map(file => verifyDeletedEntry(file.path, byChange)))
  expected.sort((left, right) => comparePath(left.path, right.path))
  if (JSON.stringify(expected) !== JSON.stringify(changes)) workspaceEditError("invalid_workspace_delta", "Workspace edit list is not the exact snapshot delta")
}
function verifyFinalEntryDelta(file: OfflineQemuWorkspaceEdits["finalFiles"][number], original: { mode: "100644" | "100755"; content: Buffer } | undefined,
  change: OfflineQemuWorkspaceChange | undefined): OfflineQemuWorkspaceChange | undefined {
  if (sameFileContent(file, original)) return verifyUnchangedEntry(change)
  if (!matchesUpsertEntry(file, change)) workspaceEditError("invalid_workspace_delta", "Workspace edit omitted or altered changed file content")
  return change
}
function verifyUnchangedEntry(change: OfflineQemuWorkspaceChange | undefined) {
  if (change) workspaceEditError("invalid_workspace_delta", "Workspace edit includes an unchanged file")
  return undefined
}
function matchesUpsertEntry(file: OfflineQemuWorkspaceEdits["finalFiles"][number], change: OfflineQemuWorkspaceChange | undefined) {
  return change?.action === "upsert" && change.mode === file.mode && change.bytes === file.bytes && change.sha256 === file.sha256
}
function verifyDeletedEntry(path: string, changes: Map<string, OfflineQemuWorkspaceChange>) {
  const change = changes.get(path)
  if (!change || change.action !== "delete") workspaceEditError("invalid_workspace_delta", "Workspace edit omitted a deletion")
  return change
}
function isEditChange(value: OfflineQemuWorkspaceChange | undefined): value is OfflineQemuWorkspaceChange { return value !== undefined }
async function verifyRevisionContract(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, changes: OfflineQemuWorkspaceChange[]) {
  const contractFiles = changes.map(change => change.action === "upsert" ? { path: change.path, mode: change.mode === "100755" ? 0o755 : 0o644, data: Buffer.from(change.dataBase64, "base64") } : { path: change.path, mode: 0o644, data: new Uint8Array() })
  const totalBytes = contractFiles.reduce((sum, file) => sum + file.data.byteLength, 0)
  if (contractFiles.length > MAX_EDIT_FILES || totalBytes > 1024 * 1024) workspaceEditError("size_limit", "Workspace revision contract rejected the exact change set")
  await buildWorkspaceRevisionSnapshot(snapshot.workspaceRepository, snapshot.commit, randomUUID(), contractFiles).catch(() => workspaceEditError("invalid_workspace_delta", "Workspace revision contract rejected the exact change set"))
}
function verifiedEditResult(input: { request: ReturnType<typeof parseWorkspaceCheckRequest>; snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>;
  raw: Record<string, unknown>; finalFiles: OfflineQemuWorkspaceEdits["finalFiles"]; finalFilesSHA256: string; changes: OfflineQemuWorkspaceChange[] }) {
  const { request, snapshot, raw, finalFiles, finalFilesSHA256, changes } = input
  const normalized = { schemaVersion: 1 as const, status: "verified" as const, requestID: request.requestID,
    inputCommitOID: snapshot.commit, inputTreeOID: snapshot.tree, inputSnapshotSHA256: snapshot.snapshotSHA256, finalFiles, finalFilesSHA256, changes }
  const changesSHA256 = sha256(Buffer.from(JSON.stringify(editsDigestPayload(normalized))))
  if (raw.changesSHA256 !== changesSHA256) workspaceEditError("invalid_workspace_delta", "Workspace edit result digest mismatch")
  return { ...normalized, changesSHA256 }
}

async function workspaceEditsFromGuest(request: ReturnType<typeof parseWorkspaceCheckRequest>, snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, workspaceFiles: unknown): Promise<OfflineQemuWorkspaceEdits> {
  const guestFiles = parsedFinalFiles(workspaceFiles), finalFiles = guestFiles.map(({ path, mode, bytes, sha256: digest }) => ({ path, mode, bytes, sha256: digest }))
  const changes = deriveWorkspaceChanges(snapshot, finalFiles, guestFiles)
  const finalFilesSHA256 = sha256(Buffer.from(JSON.stringify(finalFiles)))
  const baseValue = { schemaVersion: 1 as const, status: "verified" as const, requestID: request.requestID,
    inputCommitOID: snapshot.commit, inputTreeOID: snapshot.tree, inputSnapshotSHA256: snapshot.snapshotSHA256,
    finalFiles, finalFilesSHA256, changes }
  const candidate = { ...baseValue, changesSHA256: sha256(Buffer.from(JSON.stringify(editsDigestPayload(baseValue)))) }
  return verifyOfflineQemuWorkspaceEdits(request, JSON.parse(snapshot.canonicalJSON), candidate)
}
function deriveWorkspaceChanges(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, finalFiles: OfflineQemuWorkspaceEdits["finalFiles"], guestFiles: GuestWorkspaceFile[]) {
  const base = new Map(snapshot.files.map(file => [file.path, { mode: file.mode, content: Buffer.from(file.contentBase64, "base64") }]))
  const changes = finalFiles.flatMap((file, index) => deriveUpsert(file, guestFiles[index], base.get(file.path)))
  const finalPaths = new Set(finalFiles.map(file => file.path))
  for (const original of snapshot.files) if (!finalPaths.has(original.path)) changes.push({ path: original.path, action: "delete" })
  return changes.sort((left, right) => comparePath(left.path, right.path))
}
function deriveUpsert(file: OfflineQemuWorkspaceEdits["finalFiles"][number], guestFile: GuestWorkspaceFile | undefined,
  original: { mode: "100644" | "100755"; content: Buffer } | undefined): OfflineQemuWorkspaceChange[] {
  if (!guestFile || guestFile.path !== file.path) workspaceEditError("invalid_workspace_delta", "Guest workspace manifest index mismatch")
  const content = guestFile.contentBase64 === undefined ? undefined : Buffer.from(guestFile.contentBase64, "base64")
  if (sameFileContent(file, original)) return unchangedGuestFile(content)
  if (!content) workspaceEditError("invalid_workspace_delta", "Guest omitted changed file bytes")
  return [{ path: file.path, action: "upsert", mode: file.mode, dataBase64: content.toString("base64"), bytes: content.length, sha256: sha256(content) }]
}
function sameFileContent(file: OfflineQemuWorkspaceEdits["finalFiles"][number], original: { mode: "100644" | "100755"; content: Buffer } | undefined) {
  return original !== undefined && original.mode === file.mode && original.content.length === file.bytes && sha256(original.content) === file.sha256
}
function unchangedGuestFile(content: Buffer | undefined): OfflineQemuWorkspaceChange[] {
  if (content) workspaceEditError("invalid_workspace_delta", "Guest returned bytes for an unchanged file")
  return []
}

type GuestAttempt = Pick<GuestRun, "started" | "qemuStopped" | "accelerator" | "timedOut" | "record" | "invocation" | "qemuStartedAt" | "qemuFinishedAt" | "qemuExitCode" | "qemuSignal" | "error">

type PerformGuestArgs = { directory: string; request: ReturnType<typeof parseWorkspaceCheckRequest>; snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>; prepared: PreparedRootfs; options: OfflineQemuOptions }

async function performGuest(input: PerformGuestArgs): Promise<GuestAttempt> {
  const { directory, request, snapshot, prepared, options } = input
  let launched: ReturnType<typeof launchQemu> | undefined, record: GuestRecord | null = null
  let error: string | undefined, qemuStartedAt: string | null = null, qemuFinishedAt: string | null = null
  try {
    await createJobFiles(directory, request, snapshot, options.captureWorkspaceChanges === true)
    const { args, result } = qemuArgs(directory, prepared)
    qemuStartedAt = new Date().toISOString()
    launched = launchQemu(args, request.timeoutMs + (options.timeoutGraceMs ?? 60000), options.accelerator)
    qemuFinishedAt = new Date().toISOString()
    record = await resultFromGuest(result, request, options.captureWorkspaceChanges === true)
    error = qemuError(launched, error)
  } catch (fault) { error = errorText(fault) }
  return guestAttempt({ launched, record, qemuStartedAt, qemuFinishedAt, error, accelerator: options.accelerator })
}

function guestAttempt(input: { launched: ReturnType<typeof launchQemu> | undefined; record: GuestRecord | null; qemuStartedAt: string | null; qemuFinishedAt: string | null; accelerator: OfflineQemuAccelerator; error?: string }): GuestAttempt {
  const { launched, record, qemuStartedAt, qemuFinishedAt, accelerator, error } = input
  return { ...launchFacts(launched, accelerator), record, qemuStartedAt, qemuFinishedAt, error }
}

function launchFacts(launched: ReturnType<typeof launchQemu> | undefined, selected: OfflineQemuAccelerator): Pick<GuestAttempt, "started" | "qemuStopped" | "accelerator" | "timedOut" | "invocation" | "qemuExitCode" | "qemuSignal"> {
  if (!launched) return { started: false, qemuStopped: true, accelerator: selected, timedOut: false, invocation: [], qemuExitCode: null, qemuSignal: null }
  return {
    started: launched.started, qemuStopped: launched.processResult.status !== null || launched.processResult.signal !== null || !launched.started,
    accelerator: launched.accelerator, timedOut: launched.timedOut,
    invocation: launched.invocation, qemuExitCode: launched.processResult.status, qemuSignal: launched.processResult.signal,
  }
}

function qemuError(launched: ReturnType<typeof launchQemu> | undefined, current: string | undefined) {
  if (!launched || launched.processResult.status === 0) return current
  if (launched.timedOut) return "QEMU watchdog expired"
  if (launched.processResult.signal) return `QEMU terminated by ${launched.processResult.signal}`
  if (launched.processResult.error) return errorText(launched.processResult.error)
  return `QEMU exited with ${launched.processResult.status}`
}

async function resultFromGuest(filename: string, request: ReturnType<typeof parseWorkspaceCheckRequest>, captureWorkspaceChanges: boolean) {
  try { return await readGuestRecord(filename, request.requestID, request.commitOID, captureWorkspaceChanges) }
  catch (fault) { throw new Error(errorText(fault)) }
}

async function removeJobFiles(directory: string) {
  try { await rm(directory, { recursive: true, force: true }); return true }
  catch { return false }
}

async function executeGuest(request: ReturnType<typeof parseWorkspaceCheckRequest>, snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, prepared: PreparedRootfs, options: OfflineQemuOptions): Promise<GuestRun> {
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-qemu-job-"))
  const attempt = await performGuest({ directory, request, snapshot, prepared, options })
  const filesRemoved = await removeJobFiles(directory)
  const cleanupConfirmed = attempt.qemuStopped && filesRemoved
  const error = cleanupConfirmed ? attempt.error : "Per-job VM files cleanup was not confirmed"
  return {
    ...attempt, directory, cleanupConfirmed, ...(attempt.record?.error ? { error: attempt.record.error } : error ? { error } : {}),
  }
}

function vmStatus(guest: GuestRun): VMCheckResult["status"] {
  if (!guest.cleanupConfirmed || !guest.qemuStopped) return "cleanup_failed"
  if (guest.timedOut || guest.record?.timedOut) return "timed_out"
  if (!guest.record || guest.qemuExitCode !== 0 || guest.qemuSignal !== null || guest.record.outcome === "guest_error") return "vm_error"
  return "completed"
}

function commandEvidence(record: GuestRecord | null, guest: GuestRun) {
  if (!record) return { commandExitCode: null, commandSignal: null, commandOutcome: null, timedOut: guest.timedOut, outputExceeded: false }
  return { commandExitCode: record.exitCode, commandSignal: record.signal || null, commandOutcome: record.outcome, timedOut: record.timedOut, outputExceeded: record.outputExceeded }
}

function outputEvidence(record: GuestRecord | null) {
  if (!record) return { stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, stdoutSHA256: null, stderrSHA256: null }
  return { stdout: record.stdoutBase64, stderr: record.stderrBase64, stdoutBytes: record.stdoutBytes, stderrBytes: record.stderrBytes, stdoutSHA256: record.stdoutSHA256, stderrSHA256: record.stderrSHA256 }
}

function makeVMResult(input: { request: ReturnType<typeof parseWorkspaceCheckRequest>; snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>; prepared: PreparedRootfs; identity: OfflineQemuIdentity; guest: GuestRun }): VMCheckResult {
  const { request, snapshot, prepared, identity, guest } = input
  const record = guest.record, status = vmStatus(guest), command = commandEvidence(record, guest), output = outputEvidence(record)
  return {
    status, requestID: request.requestID, imageID: request.imageID, commitOID: request.commitOID, treeOID: snapshot.tree,
    snapshotSHA256: snapshot.snapshotSHA256, rootfsSHA256: prepared.rootfsSHA, initramfsSHA256: prepared.initramfsSHA,
    qemuSHA256: identity.qemuSHA256, kernelSHA256: identity.kernelSHA256, runnerSHA256: identity.runnerSHA256,
    guestInitSHA256: identity.guestInitSHA256, rootfsPreparerSHA256: identity.rootfsPreparerSHA256,
    accelerator: guest.accelerator, invocation: guest.invocation, vmStarted: guest.started, qemuStopped: guest.qemuStopped,
    qemuStartedAt: guest.qemuStartedAt, qemuFinishedAt: guest.qemuFinishedAt,
    qemuExitCode: guest.qemuExitCode, qemuSignal: guest.qemuSignal,
    ...command, ...output,
    cleanupConfirmed: guest.cleanupConfirmed, rootfsCacheHit: prepared.hit,
    ...(guest.error ? { error: guest.error } : {}),
  }
}

export async function runOfflineQemuCheck(input: OfflineQemuInput, options: OfflineQemuOptions): Promise<VMCheckResult> {
  const accelerator = options?.accelerator
  if (accelerator !== "hvf" && accelerator !== "tcg") throw new Error("Choose one supported QEMU accelerator explicitly")
  const { request, snapshotPromise } = validatePair(input), snapshot = await snapshotPromise
  if (snapshot.commit !== request.commitOID || snapshot.workspaceRepository.bindingID !== request.expectedBindingID) throw new Error("Verified snapshot does not match checker request")
  const prepared = await prepareRootfs(), identity = await createOfflineQemuIdentity(prepared, accelerator)
  verifyExpectedIdentity(options.expectedIdentity, identity)
  const guest = await executeGuest(request, snapshot, prepared, options)
  const result = makeVMResult({ request, snapshot, prepared, identity, guest })
  return attachWorkspaceEdits({ result, capture: options.captureWorkspaceChanges === true, request, snapshot, record: guest.record })
}

async function attachWorkspaceEdits(input: { result: VMCheckResult; capture: boolean; request: ReturnType<typeof parseWorkspaceCheckRequest>;
  snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>; record: GuestRecord | null }): Promise<VMCheckResult> {
  const { result, capture, request, snapshot, record } = input
  if (!capture || record?.outcome !== "passed" || record.exitCode !== 0) return result
  if (result.status !== "completed" || !record.workspaceFiles) throw new Error("Completed guest did not provide a trusted workspace export")
  return { ...result, workspaceEdits: await workspaceEditsFromGuest(request, snapshot, record.workspaceFiles) }
}

if (import.meta.main) {
  const [intentFile, snapshotFile] = Bun.argv.slice(2)
  if (!intentFile || !snapshotFile || Bun.argv.length !== 4) throw new Error("usage: bun run.ts INTENT.json SNAPSHOT.json")
  const intent = JSON.parse(await readFile(intentFile, "utf8"))
  const snapshot = JSON.parse(await readFile(snapshotFile, "utf8"))
  const accelerator = Bun.env.ABOITEAU_QEMU_ACCELERATOR
  if (accelerator !== "hvf" && accelerator !== "tcg") throw new Error("set ABOITEAU_QEMU_ACCELERATOR to hvf or tcg")
  console.log(JSON.stringify(await runOfflineQemuCheck({ request: intent.request, snapshot }, { accelerator }), null, 2))
}
