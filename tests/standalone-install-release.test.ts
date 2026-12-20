import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { generateManifest } from "../scripts/standalone-install/manifest"
import { activateRelease, rollbackRelease } from "../scripts/standalone-install/release"
import { acquireStateLock } from "../scripts/standalone-state-lock"

let sandbox: string
let root: string
let state: string

beforeEach(async () => {
  sandbox = await mkdtemp(join(await realpath(tmpdir()), "release-"))
  root = join(sandbox, "host")
  state = join(root, "state")
})

afterEach(async () => { await rm(sandbox, { recursive: true, force: true }) })

async function bundle(version: string, data = { min: 1, max: 1 }, contents = version) {
  const dir = await mkdtemp(join(sandbox, "bundle-"))
  await mkdir(join(dir, "bin"))
  await writeFile(join(dir, "bin/aboiteau"), contents, { mode: 0o755 })
  const manifest = await generateManifest(dir, {
    version, data, target: { os: "linux", arch: process.arch === "arm64" ? "arm64" : "x64" },
    files: [{ path: "bin/aboiteau", version, license: "MIT" }],
    capabilities: { enabled: ["health"], disabled: [] }, dependencies: [],
  })
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest))
  return dir
}

const current = () => readFile(join(root, "current/bin/aboiteau"), "utf8")
const previous = () => readlink(join(root, "previous"))
const mode = async (path: string) => (await lstat(path)).mode & 0o7777

test("repeated install, upgrade, rollback and reversal retain the same private shared state", async () => {
  const first = await bundle("one")
  expect(await activateRelease(root, first)).toMatchObject({ current: "one", changed: true })
  const database = join(state, "workspace-tools.sqlite")
  expect(await mode(database)).toBe(0o600)
  const original = await openStandaloneConversationStorage(state, "fixture")
  try { await original.storage.put("cursor", 17) } finally { await original.close() }
  const databaseInode = (await lstat(database)).ino
  const file = join(state, "operator-data")
  await writeFile(file, "original")
  const inode = (await lstat(file)).ino
  for (const dir of [root, state, join(root, "releases"), join(root, "releases/one"), join(root, "releases/one/bin")]) {
    expect(await mode(dir)).toBe(0o700)
  }
  expect(await mode(join(root, "current/bin/aboiteau"))).toBe(0o700)
  expect(await mode(join(root, "current/manifest.json"))).toBe(0o600)
  const linkBefore = await lstat(join(root, "current"))
  expect(await activateRelease(root, first)).toMatchObject({ changed: false })
  expect((await lstat(join(root, "current"))).ino).toBe(linkBefore.ino)
  await expect(rollbackRelease(root)).rejects.toThrow("No previous")
  const second = await bundle("two")
  await activateRelease(root, second)
  await activateRelease(root, second)
  expect(await previous()).toBe("releases/one")
  await rm(first, { recursive: true })
  expect(await current()).toBe("two")
  await rollbackRelease(root)
  expect(await current()).toBe("one")
  expect(await previous()).toBe("releases/two")
  await rollbackRelease(root)
  expect(await current()).toBe("two")
  expect(await readFile(file, "utf8")).toBe("original")
  expect((await lstat(file)).ino).toBe(inode)
  expect((await lstat(database)).ino).toBe(databaseInode)
  const reopened = await openStandaloneConversationStorage(state, "fixture")
  try { expect(await reopened.storage.get("cursor")).toBe(17) } finally { await reopened.close() }
}, 20000)

test("incompatible installs, upgrades and rollbacks do not switch or rewrite data", async () => {
  const future = await bundle("future", { min: 2, max: 3 })
  await expect(activateRelease(root, future)).rejects.toThrow("Incompatible")
  await expect(lstat(root)).rejects.toThrow()
  await activateRelease(root, await bundle("one"))
  await expect(activateRelease(root, future)).rejects.toThrow("Incompatible")
  await expect(lstat(join(root, "releases/future"))).rejects.toThrow()
  await activateRelease(root, await bundle("bridge", { min: 1, max: 2 }))
  const marker = join(state, "data-version")
  await writeFile(marker, "2\n")
  await expect(rollbackRelease(root)).rejects.toThrow("Incompatible")
  expect(await current()).toBe("bridge")
  expect(await previous()).toBe("releases/one")
  expect(await readFile(marker, "utf8")).toBe("2\n")
}, 20000)

test("rejects altered sources, same-version replacements and damaged rollback bytes", async () => {
  const first = await bundle("one")
  await activateRelease(root, first)
  await writeFile(join(first, "bin/aboiteau"), "changed")
  await expect(activateRelease(root, first)).rejects.toThrow()
  await expect(activateRelease(root, await bundle("one", undefined, "replacement"))).rejects.toThrow()
  expect(await current()).toBe("one")
  await activateRelease(root, await bundle("two"))
  await writeFile(join(root, "releases/one/bin/aboiteau"), "damaged")
  await expect(rollbackRelease(root)).rejects.toThrow()
  expect(await current()).toBe("two")
  expect(await previous()).toBe("releases/one")
}, 20000)

test("an interrupted writer blocks activation and rollback without losing its staging evidence", async () => {
  await activateRelease(root, await bundle("one"))
  await activateRelease(root, await bundle("two"))
  const lock = join(root, ".release-lock")
  await mkdir(lock, { mode: 0o700 })
  await writeFile(join(lock, "staged"), "partial")
  await expect(activateRelease(root, await bundle("three"))).rejects.toThrow("interrupted")
  await expect(rollbackRelease(root)).rejects.toThrow("interrupted")
  expect(await current()).toBe("two")
  expect(await previous()).toBe("releases/one")
  expect(await readFile(join(lock, "staged"), "utf8")).toBe("partial")
}, 20000)

test("only one concurrent rollback can own the switch", async () => {
  await activateRelease(root, await bundle("one"))
  await activateRelease(root, await bundle("two"))
  const results = await Promise.allSettled([rollbackRelease(root), rollbackRelease(root)])
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
  expect(await current()).toBe("one")
  expect(await previous()).toBe("releases/two")
}, 20000)

test("install and rollback refuse while the service owns state and preserve both releases", async () => {
  await activateRelease(root, await bundle("one"))
  await activateRelease(root, await bundle("two"))
  const three = await bundle("three")
  const database = join(state, "workspace-tools.sqlite")
  const inode = (await lstat(database)).ino
  const lock = await acquireStateLock(state, "serve.lock")
  try {
    await expect(activateRelease(root, three)).rejects.toThrow("Stop the standalone service")
    await expect(rollbackRelease(root)).rejects.toThrow("Stop the standalone service")
    expect(await current()).toBe("two")
    expect(await previous()).toBe("releases/one")
    await expect(lstat(join(root, "releases/three"))).rejects.toHaveProperty("code", "ENOENT")
    expect((await lstat(database)).ino).toBe(inode)
  } finally { await lock.release() }
  await expect(lstat(join(root, "state/serve.lock"))).rejects.toHaveProperty("code", "ENOENT")
})

test("rejects unsafe roots and existing state instead of adopting or repairing them", async () => {
  const input = await bundle("one")
  await symlink(sandbox, root)
  await expect(activateRelease(root, input)).rejects.toThrow()
  await rm(root)
  await mkdir(root, { mode: 0o700 })
  await chmod(root, 0o755)
  await expect(activateRelease(root, input)).rejects.toThrow()
  expect(await mode(root)).toBe(0o755)
  await chmod(root, 0o700)
  await symlink(sandbox, state)
  await expect(activateRelease(root, input)).rejects.toThrow()
  await rm(state)
  await mkdir(state, { mode: 0o700 })
  const data = join(state, "user-data")
  await writeFile(data, "1\n", { mode: 0o600 })
  await expect(activateRelease(root, input)).rejects.toThrow()
  await link(data, join(state, "data-version"))
  await expect(activateRelease(root, input)).rejects.toThrow()
  expect(await readFile(data, "utf8")).toBe("1\n")
  await expect(lstat(join(root, "current"))).rejects.toThrow()
}, 20000)

test("a foreign release pointer or directory cannot redirect a switch", async () => {
  const input = await bundle("one")
  await activateRelease(root, input)
  const active = join(root, "current")
  await rm(active)
  await writeFile(active, "operator-owned")
  await expect(activateRelease(root, input)).rejects.toThrow()
  expect(await readFile(active, "utf8")).toBe("operator-owned")
  await rm(active)
  await symlink("releases/../state", active)
  await expect(activateRelease(root, input)).rejects.toThrow()
  expect(await readlink(active)).toBe("releases/../state")
  await rm(active)
  await symlink("releases/one", active)
  await rename(join(root, "releases"), join(root, "saved"))
  await symlink("saved", join(root, "releases"))
  await expect(activateRelease(root, await bundle("two"))).rejects.toThrow()
  await expect(lstat(join(root, "saved/two"))).rejects.toThrow()
}, 20000)

test("never replaces a partial version or promotes files with unsafe installed modes", async () => {
  const first = await bundle("one")
  const second = await bundle("two")
  await activateRelease(root, first)
  const partial = join(root, "releases/two")
  await mkdir(partial, { mode: 0o700 })
  await writeFile(join(partial, "original"), "keep")
  await expect(activateRelease(root, second)).rejects.toThrow()
  expect(await readFile(join(partial, "original"), "utf8")).toBe("keep")
  expect(await current()).toBe("one")
  await chmod(join(root, "current/bin/aboiteau"), 0o777)
  await expect(activateRelease(root, first)).rejects.toThrow("Unsafe installed")
  await expect(activateRelease(root, await bundle("three"))).rejects.toThrow("Unsafe installed")
  await expect(lstat(join(root, "releases/three"))).rejects.toThrow()
}, 20000)

test("unchanged bytes without owner execute permission cannot be selected", async () => {
  await activateRelease(root, await bundle("one"))
  await activateRelease(root, await bundle("two"))
  const db = join(state, "workspace-tools.sqlite")
  const bytes = await readFile(db)
  const inode = (await lstat(db)).ino
  const third = await bundle("three")
  await chmod(join(third, "bin/aboiteau"), 0o600)
  await expect(activateRelease(root, third)).rejects.toThrow("Unsafe installed")
  await chmod(join(root, "previous/bin/aboiteau"), 0o600)
  await expect(rollbackRelease(root)).rejects.toThrow("Unsafe installed")
  expect(await current()).toBe("two")
  expect(await previous()).toBe("releases/one")
  expect((await lstat(db)).ino).toBe(inode)
  expect(await readFile(db)).toEqual(bytes)
})

test("missing, aliased or exposed SQLite state blocks both switches without repair", async () => {
  await activateRelease(root, await bundle("one"))
  await activateRelease(root, await bundle("two"))
  const third = await bundle("three")
  const db = join(state, "workspace-tools.sqlite")
  const saved = join(state, "saved")
  const bytes = await readFile(db)
  const inode = (await lstat(db)).ino
  async function refused() {
    await expect(activateRelease(root, third)).rejects.toThrow("database")
    await expect(rollbackRelease(root)).rejects.toThrow("database")
    expect(await current()).toBe("two")
    expect(await previous()).toBe("releases/one")
    expect(await readFile(join(state, "data-version"), "utf8")).toBe("1\n")
    await expect(lstat(join(root, "releases/three"))).rejects.toHaveProperty("code", "ENOENT")
  }
  await rename(db, saved)
  await refused()
  await expect(lstat(db)).rejects.toHaveProperty("code", "ENOENT")
  await link(saved, db)
  await refused()
  expect((await lstat(db)).nlink).toBe(2)
  await rm(saved)
  await chmod(db, 0o644)
  await refused()
  expect(await mode(db)).toBe(0o644)
  expect((await lstat(db)).ino).toBe(inode)
  expect(await readFile(db)).toEqual(bytes)
}, 20000)
