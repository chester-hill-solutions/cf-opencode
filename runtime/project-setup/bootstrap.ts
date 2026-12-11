import { createHash } from "node:crypto"
import { lstat, mkdir, open, readFile, rm, writeFile } from "node:fs/promises"
import { createReadStream } from "node:fs"
import { join } from "node:path"
import {
  parseWorkspaceProjectSetupProfile, WORKSPACE_PROJECT_SETUP_GUEST_EXIT, WORKSPACE_PROJECT_SETUP_LIMITS, workspaceProjectSetupInputs,
  type WorkspaceProjectSetupGuestFailureStage, type WorkspaceProjectSetupPackage,
} from "../../src/workspace-project-setup"

const MAX_HEADER_BYTES = 1024 * 1024
const PINNED_BUN_VERSION = "1.4.5"
const BUN = "/usr/local/bin/bun"
const PRIVATE_PATH = "/usr/local/bin:/usr/bin:/bin"

type ProjectSetupProfile = ReturnType<typeof parseWorkspaceProjectSetupProfile>
type GuestPaths = { root: string; cacheDir: string; home: string; temp: string; bunfig: string; pack: string }
export type GuestSpawn = (argv: string[], options: { cwd: string; env: Record<string, string>; stdin: "ignore"; stdout: "ignore"; stderr: "ignore" }) => { exited: Promise<number> }
type GuestOptions = { testRuntime?: true; bunExecutable?: string; expectedBunVersion?: string; spawn?: GuestSpawn; writeOutput?: (value: string) => void; writeError?: (value: string) => void }
type Header = ReturnType<typeof parseHeader>
type FrameReader = AsyncIterator<Uint8Array>

function fail(reason: string): never { throw new Error(reason) }

class GuestFailure extends Error {
  constructor(readonly stage: WorkspaceProjectSetupGuestFailureStage, readonly packageName?: string) {
    super(stage)
  }
}

async function insideGuestStage<T>(stage: WorkspaceProjectSetupGuestFailureStage, operation: () => Promise<T>): Promise<T> {
  try { return await operation() }
  catch (error) {
    if (error instanceof GuestFailure) throw error
    throw new GuestFailure(stage)
  }
}

function parseHeader(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("invalid frame header")
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 3 || !Object.hasOwn(record, "profile") || typeof record.manifest !== "string" || typeof record.lockfile !== "string") {
    return fail("invalid frame header")
  }
  const profile = parseWorkspaceProjectSetupProfile(record.profile)
  const inputs = workspaceProjectSetupInputs(profile, record.manifest, record.lockfile)
  return { profile, packages: inputs.packages, manifest: record.manifest, lockfile: record.lockfile, cache: profile.cache }
}

async function writeAll(file: Awaited<ReturnType<typeof open>>, bytes: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const result = await file.write(bytes, offset, bytes.byteLength - offset)
    if (result.bytesWritten <= 0) fail("cache staging failed")
    offset += result.bytesWritten
  }
}

function makePaths(workspace: string): GuestPaths {
  const root = join(workspace, "project")
  return { root, cacheDir: join(workspace, "cache"), home: join(workspace, "home"), temp: join(workspace, "tmp"),
    bunfig: join(workspace, "bunfig.toml"), pack: join(workspace, "cache", "project-cache.pack") }
}

async function readHeader(reader: FrameReader): Promise<{ header: Header; remainder: Uint8Array }> {
  const pending: Uint8Array[] = []
  let headerSize = 0
  for (;;) {
    const next = await reader.next()
    if (next.done) return fail("missing frame header")
    const chunk = next.value, newline = chunk.indexOf(10)
    const headerPart = newline < 0 ? chunk : chunk.subarray(0, newline)
    headerSize += headerPart.byteLength
    if (headerSize > MAX_HEADER_BYTES) return fail("frame header too large")
    pending.push(new Uint8Array(headerPart))
    if (newline < 0) continue
    const line = new Uint8Array(headerSize)
    let offset = 0
    for (const part of pending) { line.set(part, offset); offset += part.byteLength }
    const header = parseHeader(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(line)))
    return { header, remainder: chunk.subarray(newline + 1) }
  }
}

async function stageProject(header: Header, paths: GuestPaths): Promise<void> {
  await Promise.all([mkdir(paths.root, { mode: 0o700 }), mkdir(paths.cacheDir, { mode: 0o700 }),
    mkdir(paths.home, { mode: 0o700 }), mkdir(paths.temp, { mode: 0o700 })])
  await writeFile(join(paths.root, "package.json"), header.manifest, { flag: "wx", mode: 0o600 })
  await writeFile(join(paths.root, "bun.lock"), header.lockfile, { flag: "wx", mode: 0o600 })
  await writeFile(paths.bunfig, `[install]\nregistry = ${JSON.stringify(header.profile.registry)}\n`, { flag: "wx", mode: 0o600 })
}

async function stageCache(header: Header, paths: GuestPaths, reader: FrameReader, remainder: Uint8Array): Promise<void> {
  const pack = await open(paths.pack, "wx", 0o600), cacheHash = createHash("sha256")
  let cacheBytes = 0
  const consume = async (chunk: Uint8Array) => {
    if (cacheBytes + chunk.byteLength > header.cache.bytes) fail("cache length mismatch")
    await writeAll(pack, chunk)
    cacheHash.update(chunk)
    cacheBytes += chunk.byteLength
  }
  try {
    if (remainder.byteLength) await consume(remainder)
    for (;;) {
      const next = await reader.next()
      if (next.done) break
      await consume(next.value)
    }
    await pack.close()
    if (cacheBytes !== header.cache.bytes || cacheHash.digest("hex") !== header.cache.sha256) fail("cache digest mismatch")
    if (await fileDigest(paths.pack, WORKSPACE_PROJECT_SETUP_LIMITS.cacheBytes) !== header.cache.sha256) fail("staged cache digest mismatch")
  } catch (error) {
    await pack.close().catch(() => {})
    throw error
  }
}

async function readFrame(input: ReadableStream<Uint8Array>, workspace: string): Promise<{ header: Header; paths: GuestPaths }> {
  const paths = makePaths(workspace)
  try {
    const reader = input[Symbol.asyncIterator](), { header, remainder } = await readHeader(reader)
    await stageProject(header, paths)
    await stageCache(header, paths, reader, remainder)
    return { header, paths }
  } catch (error) {
    await rm(workspace, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function fileDigest(path: string, maximum: number): Promise<string> {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) return fail("staged input changed")
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.byteLength
    if (bytes > maximum) return fail("staged input changed")
    hash.update(chunk)
  }
  return hash.digest("hex")
}

function childEnv(paths: GuestPaths) {
  return {
    PATH: PRIVATE_PATH, HOME: paths.home, TMPDIR: paths.temp, BUN_OPTIONS: "",
    XDG_CONFIG_HOME: paths.home, XDG_CACHE_HOME: paths.cacheDir, BUN_INSTALL_CACHE_DIR: paths.cacheDir,
  }
}

async function runBun(paths: GuestPaths, options: GuestOptions, stage: "cache_unpack" | "frozen_install"): Promise<void> {
  const config = `--config=${paths.bunfig}`
  const argv = stage === "cache_unpack" ? [config, "pm", "cache", "unpack", paths.pack] :
    ["install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--no-env-file", config]
  const child = (options.spawn ?? Bun.spawn)([options.bunExecutable ?? BUN, ...argv], {
    cwd: paths.root, env: childEnv(paths), stdin: "ignore", stdout: "ignore", stderr: "ignore",
  })
  if (await child.exited !== 0) throw new GuestFailure(stage)
  if (stage === "cache_unpack") await rm(paths.pack)
}

async function regularDirectory(path: string): Promise<boolean> {
  const stat = await lstat(path)
  return stat.isDirectory() && !stat.isSymbolicLink()
}

async function installedPackage(projectRoot: string, expected: WorkspaceProjectSetupPackage): Promise<boolean> {
  const components = expected.name.startsWith("@") ? expected.name.split("/") : [expected.name]
  let directory = join(projectRoot, "node_modules")
  if (!await regularDirectory(directory)) return false
  for (const component of components) {
    directory = join(directory, component)
    if (!await regularDirectory(directory)) return false
  }
  const packageFile = join(directory, "package.json"), stat = await lstat(packageFile)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) return false
  const metadata = JSON.parse(await readFile(packageFile, "utf8")) as Record<string, unknown>
  return metadata.name === expected.name && metadata.version === expected.version
}

export async function firstUnverifiedProjectSetupPackage(projectRoot: string, packages: WorkspaceProjectSetupPackage[]): Promise<string | undefined> {
  for (const pkg of packages) if (!await installedPackage(projectRoot, pkg).catch(() => false)) return pkg.name
  return undefined
}

async function verifyOutputs(paths: GuestPaths, header: Header): Promise<void> {
  const inputDigests = await Promise.all([fileDigest(join(paths.root, "package.json"), 512 * 1024), fileDigest(join(paths.root, "bun.lock"), 512 * 1024)])
  const manifestHash = createHash("sha256").update(header.manifest).digest("hex")
  const lockfileHash = createHash("sha256").update(header.lockfile).digest("hex")
  if (inputDigests[0] !== manifestHash || inputDigests[1] !== lockfileHash) throw new GuestFailure("verify_outputs")
  const unverifiedPackage = await firstUnverifiedProjectSetupPackage(paths.root, header.packages)
  if (unverifiedPackage) throw new GuestFailure("verify_outputs", unverifiedPackage)
}

function supportedRuntime(profile: ProjectSetupProfile, options: GuestOptions): boolean {
  if (options.testRuntime) return !options.expectedBunVersion || Bun.version === options.expectedBunVersion
  return Bun.version === profile.checker.bunVersion && Bun.version === PINNED_BUN_VERSION && process.platform === "linux" && process.arch === "x64"
}

async function execute(input: ReadableStream<Uint8Array>, workspace: string, options: GuestOptions): Promise<string> {
  const { header, paths } = await insideGuestStage("frame", () => readFrame(input, workspace))
  if (!supportedRuntime(header.profile, options)) throw new GuestFailure("runtime")
  await insideGuestStage("cache_unpack", () => runBun(paths, options, "cache_unpack"))
  await insideGuestStage("frozen_install", () => runBun(paths, options, "frozen_install"))
  await insideGuestStage("verify_outputs", () => verifyOutputs(paths, header))
  return JSON.stringify({ schemaVersion: 1, packages: header.packages })
}

/** Test seam for isolated guest tests; production always uses pinned defaults. */
export async function executeProjectSetup(input: ReadableStream<Uint8Array>, workspace = "/workspace", options: GuestOptions = {}): Promise<number> {
  try {
    const output = await execute(input, workspace, options)
    ;(options.writeOutput ?? (value => process.stdout.write(value)))(`${output}\n`)
    return 0
  } catch (error) {
    if (!(error instanceof GuestFailure)) return 125
    if (error.packageName) options.writeError?.(`unverified-package=${error.packageName}\n`)
    return WORKSPACE_PROJECT_SETUP_GUEST_EXIT[error.stage]
  }
}

async function readInput(): Promise<ReadableStream<Uint8Array>> { return Bun.stdin.stream() }

if (import.meta.main) {
  const result = await executeProjectSetup(await readInput(), "/workspace", { writeError: value => process.stderr.write(value) })
  process.exitCode = result
}
