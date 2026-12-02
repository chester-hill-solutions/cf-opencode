import { spawn, type ChildProcess } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import { stowReadiness, verifyManagedStowBinary, type parseImportScope } from "./importer-scope"
import { signedRequest } from "../runtime/stow/s3-signing"
import type { WorkspaceReadiness } from "../stow-workspace"

const READY_LIMIT = 16 * 1024
const START_TIMEOUT_MS = 10_000
const STOP_GRACE_MS = 5_000

type ImportScope = ReturnType<typeof parseImportScope>
type ManagedStowConfig = { binaryPath: string; binarySHA256: string }
function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null && child.pid !== undefined
}

async function waitForExit(exited: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function privateSubdirectory(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error("Managed Stow directory is not private")
  }
}

function privateDirectories(root: string): { root: string; dataDir: string; cacheDir: string } {
  const suppliedStat = lstatSync(root)
  if (!suppliedStat.isDirectory() || suppliedStat.isSymbolicLink()) throw new Error("Managed importer root must be a directory")
  const canonicalRoot = realpathSync(root)
  const rootStat = lstatSync(canonicalRoot)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o077)) {
    throw new Error("Managed importer root is not private")
  }
  const dataDir = join(canonicalRoot, "stow-data")
  const cacheDir = join(canonicalRoot, "stow-cache")
  privateSubdirectory(dataDir)
  privateSubdirectory(cacheDir)
  return { root: canonicalRoot, dataDir, cacheDir }
}

function fileDigest(fd: number): string {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024)
  let bytes = readSync(fd, buffer, 0, buffer.length, null)
  while (bytes > 0) {
    hash.update(buffer.subarray(0, bytes))
    bytes = readSync(fd, buffer, 0, buffer.length, null)
  }
  return hash.digest("hex")
}

/** Stage only exact pinned bytes under the private cache, then execute that copy. */
function createPinnedCopy(config: ManagedStowConfig, temporary: string): void {
  const sourceFD = openSync(config.binaryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let outputFD: number | undefined
  try {
    const sourceStat = fstatSync(sourceFD)
    if (!sourceStat.isFile() || sourceStat.size <= 0) throw new Error("Managed Stow executable is invalid")
    outputFD = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o500)
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024)
    let bytes = readSync(sourceFD, buffer, 0, buffer.length, null)
    while (bytes > 0) {
      const chunk = buffer.subarray(0, bytes)
      hash.update(chunk)
      let offset = 0
      while (offset < chunk.length) offset += writeSync(outputFD, chunk, offset, chunk.length - offset)
      bytes = readSync(sourceFD, buffer, 0, buffer.length, null)
    }
    if (hash.digest("hex") !== config.binarySHA256) throw new Error("Managed Stow executable does not match its pin")
    fchmodSync(outputFD, 0o500)
    fsyncSync(outputFD)
  } finally {
    if (outputFD !== undefined) closeSync(outputFD)
    closeSync(sourceFD)
  }
}

function installPinnedCopy(temporary: string, target: string): void {
  try { linkSync(temporary, target) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  unlinkSync(temporary)
}

function verifyCachedBinary(target: string, expectedHash: string): void {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o222) ||
      (stat.mode & 0o111) === 0 || fileDigest(fd) !== expectedHash) throw new Error("Cached managed Stow executable is invalid")
  } finally { closeSync(fd) }
}

function stageVerifiedBinary(config: ManagedStowConfig, cacheDir: string): string {
  const target = join(cacheDir, `stow-${config.binarySHA256}`)
  try {
    verifyCachedBinary(target, config.binarySHA256)
    return target
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const temporary = join(cacheDir, `.stow-${randomUUID()}`)
  try {
    createPinnedCopy(config, temporary)
    installPinnedCopy(temporary, target)
    verifyCachedBinary(target, config.binarySHA256)
    return target
  } finally {
    try { unlinkSync(temporary) } catch { /* The temporary path was already removed. */ }
  }
}

function readReady(child: ChildProcess): Promise<unknown> {
  const stream = child.stdio[3]
  if (!stream || typeof stream.on !== "function") return Promise.reject(new Error("Stow readiness pipe unavailable"))
  return new Promise<unknown>((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let settled = false
    const timer = setTimeout(() => finish(new Error("Timed out waiting for Stow readiness")), START_TIMEOUT_MS)
    const cleanup = () => {
      clearTimeout(timer)
      stream.off("data", onData)
      stream.off("end", onEnd)
      stream.off("error", onStreamError)
      child.off("error", onError)
      child.off("exit", onExit)
    }
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else if (value) resolve(value)
      else reject(new Error("Invalid Stow readiness record"))
    }
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)])
      if (buffer.byteLength > READY_LIMIT) return finish(new Error("Stow readiness record exceeded its size limit"))
      const newline = buffer.indexOf(0x0a)
      if (newline < 0) return
      const trailing = buffer.subarray(newline + 1).toString("utf8").trim()
      if (trailing) return finish(new Error("Unexpected data after Stow readiness"))
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, newline))
        finish(undefined, JSON.parse(text))
      } catch {
        finish(new Error("Invalid Stow readiness record"))
      }
    }
    const onEnd = () => finish(new Error(`Stow readiness pipe closed before a record arrived (${buffer.byteLength} bytes)`))
    const onStreamError = () => finish(new Error("Stow readiness pipe failed"))
    const onError = () => finish(new Error("Stow process failed before readiness"))
    const onExit = () => finish(new Error("Stow exited before readiness"))
    stream.on("data", onData)
    stream.once("end", onEnd)
    stream.once("error", onStreamError)
    child.once("error", onError)
    child.once("exit", onExit)
  })
}

async function signedBucketRequest(readiness: WorkspaceReadiness, method: "HEAD" | "PUT"): Promise<Response> {
  const credentials = {
    endpoint: readiness.endpoint,
    region: readiness.region,
    bucket: readiness.bucket,
    access_key_id: readiness.access_key_id,
    secret_access_key: readiness.secret_access_key,
  }
  const signed = signedRequest(credentials, method, "")
  const headers = new Headers()
  for (const [name, value] of Object.entries(signed.headers)) {
    if (name.toLowerCase() !== "host") headers.set(name, value)
  }
  return fetch(new URL(signed.path, readiness.endpoint), {
    method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
  })
}

async function ensureBucket(readiness: WorkspaceReadiness): Promise<void> {
  const head = await signedBucketRequest(readiness, "HEAD")
  if (head.status === 200) return
  if (head.status !== 404) throw new Error(`Managed Stow bucket check failed (${head.status})`)
  const put = await signedBucketRequest(readiness, "PUT")
  if (put.status === 200 || put.status === 204) return
  if (put.status === 409 && (await signedBucketRequest(readiness, "HEAD")).status === 200) return
  throw new Error(`Managed Stow bucket creation failed (${put.status})`)
}

async function stopChild(child: ChildProcess, exited: Promise<void>): Promise<void> {
  if (!isRunning(child)) { await exited; return }
  child.kill("SIGTERM")
  if (await waitForExit(exited, STOP_GRACE_MS)) return
  child.kill("SIGKILL")
  if (!(await waitForExit(exited, STOP_GRACE_MS))) throw new Error("Timed out waiting for managed Stow to stop")
}

/** Start a private, filesystem-backed Stow process for one selected importer scope. */
export async function startManagedStow(
  root: string,
  config: ManagedStowConfig,
  scope: ImportScope,
): Promise<{ readiness: WorkspaceReadiness; exited: Promise<void>; stop(): Promise<void> }> {
  await verifyManagedStowBinary(config)
  const directories = privateDirectories(root)
  const binaryPath = stageVerifiedBinary(config, directories.cacheDir)
  const child = spawn(binaryPath, ["serve", "--mode", "local", "--backend", "filesystem",
    "--host", "127.0.0.1", "--port", "0", "--data-dir", directories.dataDir,
    "--cache-dir", directories.cacheDir, "--ready-fd", "3", "--parent-pid", String(process.pid)], {
    cwd: directories.root,
    env: { HOME: directories.root, TMPDIR: directories.root, LANG: "C" },
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  })
  let markExited: () => void = () => undefined
  const exited = new Promise<void>(resolve => { markExited = resolve })
  child.once("exit", () => markExited())
  child.once("error", () => markExited())
  let stopped = false
  const stop = async () => {
    if (stopped) { await exited; return }
    stopped = true
    await stopChild(child, exited)
  }
  try {
    const wire = await readReady(child)
    const readiness = stowReadiness(directories.root, scope, wire)
    await ensureBucket(readiness)
    if (!isRunning(child)) throw new Error("Managed Stow exited during bucket initialization")
    return { readiness, exited, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
