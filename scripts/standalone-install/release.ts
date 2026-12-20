import { constants } from "node:fs"
import { copyFile, lstat, mkdir, open, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { provisionStandaloneConversationStorage } from "../standalone-conversation-storage"
import { acquireStateLock } from "../standalone-state-lock"
import { verifyBundle, type BundleManifest } from "./manifest"

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code
}

export async function metadata(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if (hasCode(error, "ENOENT")) return
    throw error
  }
}

async function ensureDirectory(path: string) {
  try { await mkdir(path, { mode: 0o700 }) }
  catch (error) { if (!hasCode(error, "EEXIST")) throw error }
  await privateDirectory(path)
}

export async function privateDirectory(path: string) {
  const entry = await lstat(path)
  if (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o7777) !== 0o700) {
    throw new Error("Release directories must be real, owner-only directories")
  }
}

async function syncDirectory(path: string) {
  const dir = await open(path, "r")
  try { await dir.sync() } finally { await dir.close() }
}

// The exclusive directory also contains every unpublished file. A killed
// writer leaves the lock and its evidence intact; never guess that it is stale.
async function withWriter<T>(root: string, create: boolean, run: (lock: string) => Promise<T>) {
  if (!isAbsolute(root) || root !== resolve(root)) throw new Error("Expected an absolute, normalized installation root")
  const parent = dirname(root)
  const actual = await realpath(parent)
  // macOS exposes its system temporary directories via /var and /tmp.
  if (actual !== parent && !(process.platform === "darwin" && actual === "/private" + parent)) {
    throw new Error("Installation root must not traverse directory aliases")
  }
  if (create) await ensureDirectory(root)
  else await privateDirectory(root)
  const lock = join(root, ".release-lock")
  try { await mkdir(lock, { mode: 0o700 }) }
  catch (error) {
    if (hasCode(error, "EEXIST")) throw new Error("Release writer active or interrupted; inspect the release lock")
    throw error
  }
  try {
    await syncDirectory(root)
    return await withServiceQuiescence(root, () => run(lock))
  } finally {
    await rm(lock, { recursive: true })
    await syncDirectory(root)
  }
}

/** Share the service's instance lock so release switches cannot race startup or a live host. */
async function withServiceQuiescence<T>(root: string, run: () => Promise<T>): Promise<T> {
  const state = join(root, "state")
  if (!await metadata(state)) return run()
  await privateDirectory(state)
  const lock = await acquireStateLock(state, "serve.lock", {
    label: "Standalone service",
    removedMessage: "Stop the standalone service before changing releases",
  })
  try { return await run() } finally { await lock.release() }
}

function versionName(version: string) {
  if (typeof version !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(version)) {
    throw new Error("Unsafe release version")
  }
  return version
}

export async function pointer(root: string, name: "current" | "previous") {
  const path = join(root, name)
  const entry = await metadata(path)
  if (!entry) return
  if (!entry.isSymbolicLink() || entry.uid !== process.getuid?.() || entry.nlink !== 1) {
    throw new Error(`Invalid ${name} release pointer`)
  }
  const target = await readlink(path)
  if (!target.startsWith("releases/")) throw new Error(`Invalid ${name} release target`)
  return versionName(target.slice("releases/".length))
}

async function select(root: string, lock: string, next: string, prior: Awaited<ReturnType<typeof layout>>) {
  const current = join(lock, "current")
  const previous = join(lock, "previous")
  await symlink(`releases/${next}`, current)
  if (prior.current) await symlink(`releases/${prior.current}`, previous)
  if (prior.previous) await symlink(`releases/${prior.previous}`, join(lock, "restore"))
  await syncDirectory(lock)
  if (!isDeepStrictEqual(await layout(root), prior)) throw new Error("Release pointers or data version changed during staging")

  // The running release remains addressable throughout. Publish current last:
  // a reader sees either complete release, never a missing or partial tree.
  if (prior.current) await rename(previous, join(root, "previous"))
  try {
    await syncDirectory(root)
    await rename(current, join(root, "current"))
  } catch (error) {
    if (prior.previous) await rename(join(lock, "restore"), join(root, "previous"))
    else if (prior.current) await unlink(join(root, "previous"))
    throw error
  }
  await syncDirectory(root)
}

export const initialDataVersion = 1

async function readMarker(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o600 || info.size > 32) throw new Error("Unsafe data version marker")
    const value = await file.readFile("utf8")
    if (!/^(0|[1-9]\d*)\n?$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid data version")
    return Number(value)
  } finally { await file.close() }
}

export async function dataVersion(root: string, installed: boolean) {
  const state = join(root, "state")
  if (!installed && !await metadata(state)) return initialDataVersion
  return stateVersion(state)
}

export async function stateVersion(state: string) {
  await privateDirectory(state)
  return readMarker(join(state, "data-version"))
}

export function compatible(bundle: BundleManifest, version: number) {
  if (version < bundle.data.min || version > bundle.data.max) throw new Error("Incompatible data version")
}

// Never open SQLite or enumerate the state directory.
export async function privateDatabase(root: string) {
  const file = join(root, "state", "workspace-tools.sqlite")
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const entry = await metadata(file + suffix)
    if (!entry && suffix) continue
    if (!entry?.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.() ||
      (entry.mode & 0o7777) !== 0o600) return false
  }
  return true
}

async function layout(root: string) {
  const current = await pointer(root, "current")
  const previous = await pointer(root, "previous")
  if (previous && (!current || previous === current)) throw new Error("Inconsistent release pointers")
  const releases = join(root, "releases")
  if (current || await metadata(releases)) {
    await privateDirectory(releases)
    if (current) await privateDirectory(join(releases, current))
    if (previous) await privateDirectory(join(releases, previous))
  }
  const version = await dataVersion(root, !!current)
  if (await metadata(join(root, "state")) && !await privateDatabase(root)) {
    throw new Error("Missing or unsafe shared database")
  }
  return { current, previous, dataVersion: version }
}

async function copyArtifact(source: string, destination: string) {
  const info = await lstat(source)
  if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe release artifact")
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  await copyFile(source, destination, constants.COPYFILE_EXCL)
  const file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    await file.chmod(info.mode & 0o100 ? 0o700 : 0o600)
    await file.sync()
  } finally { await file.close() }
}

const executable = "bin/aboiteau"

async function protectedFiles(directory: string, manifest: BundleManifest) {
  const directories = new Set<string>()
  for (const path of ["manifest.json", ...manifest.files.map(file => file.path)]) {
    const file = join(directory, path)
    const info = await lstat(file)
    const mode = path === executable ? 0o700 : 0o600
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== mode) {
      throw new Error("Unsafe installed release file")
    }
    for (let dir = dirname(file); dir !== directory; dir = dirname(dir)) directories.add(dir)
  }
  for (const dir of directories) await privateDirectory(dir)
}

export async function verifiedRelease(directory: string, version: string) {
  directory = resolve(directory)
  await privateDirectory(directory)
  const manifest = await verifyBundle(directory)
  if (manifest.version !== version) throw new Error("Release version does not match directory")
  if (!manifest.files.some(file => file.path === executable)) throw new Error("Missing packaged executable")
  await protectedFiles(directory, manifest)
  return manifest
}

async function publish(root: string, lock: string, source: string, bundle: BundleManifest) {
  const releases = join(root, "releases")
  const destination = join(releases, versionName(bundle.version))
  const existing = await metadata(destination)
  const directory = existing ? destination : join(lock, "staged")
  if (!existing) {
    await mkdir(directory, { mode: 0o700 })
    for (const { path } of bundle.files) await copyArtifact(join(source, path), join(directory, path))
    await copyArtifact(join(source, "manifest.json"), join(directory, "manifest.json"))
  }
  const actual = await verifiedRelease(directory, bundle.version)
  if (!isDeepStrictEqual(actual, bundle)) throw new Error("Release version already has different contents or staging changed")
  if (existing) return
  await syncDirectory(directory)
  await ensureDirectory(releases)
  await rename(directory, destination)
  await syncDirectory(releases)
}

async function initializeState(root: string, lock: string) {
  const state = join(root, "state")
  if (await metadata(state)) return
  const staged = join(lock, "state")
  await mkdir(staged, { mode: 0o700 })
  const file = await open(join(staged, "data-version"), "wx", 0o600)
  try { await file.writeFile(`${initialDataVersion}\n`); await file.sync() }
  finally { await file.close() }
  await provisionStandaloneConversationStorage(staged)
  await syncDirectory(staged)
  await rename(staged, state)
  await syncDirectory(root)
}

export type ReleaseResult = {
  current: string
  previous: string | undefined
  dataVersion: number
  changed: boolean
}

/** Publish verified files under an immutable version; the shared state is never migrated. */
export async function activateRelease(root: string, bundleDir: string): Promise<ReleaseResult> {
  const first = !await metadata(root) ? await verifyBundle(bundleDir) : undefined
  if (first) compatible(first, initialDataVersion)
  return withWriter(root, true, async lock => {
    const prior = await layout(root)
    const bundle = first ?? await verifyBundle(bundleDir)
    compatible(bundle, prior.dataVersion)
    if (prior.current && prior.current !== bundle.version) {
      await verifiedRelease(join(root, "releases", prior.current), prior.current)
    }
    await publish(root, lock, bundleDir, bundle)
    if (prior.current === bundle.version) return { ...prior, current: bundle.version, changed: false }
    if (!prior.current) await initializeState(root, lock)
    await select(root, lock, bundle.version, prior)
    return { current: bundle.version, previous: prior.current, dataVersion: prior.dataVersion, changed: true }
  })
}

/** Rollback is another selection. Retain the displaced version for an immediate reversal. */
export async function rollbackRelease(root: string): Promise<ReleaseResult> {
  return withWriter(root, false, async lock => {
    const prior = await layout(root)
    if (!prior.current || !prior.previous) throw new Error("No previous release")
    const bundle = await verifiedRelease(join(root, "releases", prior.previous), prior.previous)
    compatible(bundle, prior.dataVersion)
    await select(root, lock, prior.previous, prior)
    return { current: prior.previous, previous: prior.current, dataVersion: prior.dataVersion, changed: true }
  })
}
