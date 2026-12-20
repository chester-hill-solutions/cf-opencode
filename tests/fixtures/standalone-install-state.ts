import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { openStandaloneConversationStorage } from "../../scripts/standalone-conversation-storage"
import { verifyBundle, type BundleManifest } from "../../scripts/standalone-install/manifest"

type FixtureBundle = { manifest: BundleManifest; manifestText: string }

export function hash(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

export async function seedState(root: string) {
  const state = join(root, "state")
  const store = await openStandaloneConversationStorage(state, "fixture")
  try { await store.storage.put("cursor", 17) } finally { await store.close() }
  return captureState(root, "1\n")
}

export async function captureState(root: string, expectedMarker: string) {
  const state = join(root, "state")
  const database = join(state, "workspace-tools.sqlite")
  const inode = (await lstat(database)).ino
  const databaseHash = hash(await readFile(database))
  return async () => {
    expect((await lstat(database)).ino).toBe(inode)
    expect(hash(await readFile(database))).toBe(databaseHash)
    expect(await readFile(join(state, "data-version"), "utf8")).toBe(expectedMarker)
    for (const lock of [join(root, ".release-lock"), join(state, "serve.lock")]) {
      await expect(lstat(lock)).rejects.toHaveProperty("code", "ENOENT")
    }
  }
}

export async function expectSelected(root: string, pointer: string, bundle: FixtureBundle) {
  const target = "releases/" + bundle.manifest.version
  expect(await readlink(join(root, pointer))).toBe(target)
  const release = join(root, target)
  expect(await readFile(join(release, "manifest.json"), "utf8")).toBe(bundle.manifestText)
  expect(await verifyBundle(release)).toEqual(bundle.manifest)
}

export async function captureSelection(root: string, current: FixtureBundle, previous?: FixtureBundle) {
  const selected = [{ pointer: "current", bundle: current }]
  if (previous) selected.push({ pointer: "previous", bundle: previous })
  const paths = selected.flatMap(({ pointer, bundle }) => {
    const release = join(root, "releases", bundle.manifest.version)
    return [join(root, pointer), release, join(release, "manifest.json")]
  })
  const inodes = () => Promise.all(paths.map(async path => (await lstat(path)).ino))
  const before = await inodes()
  return async () => {
    expect(await inodes()).toEqual(before)
    if (!previous) await expect(lstat(join(root, "previous"))).rejects.toHaveProperty("code", "ENOENT")
    for (const { pointer, bundle } of selected) await expectSelected(root, pointer, bundle)
  }
}
