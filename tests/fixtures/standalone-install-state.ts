import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { lstat, readFile, readlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { openStandaloneConversationStorage } from "../../scripts/standalone-conversation-storage"
import type { ReleaseSignature } from "../../scripts/standalone-install/attestation"
import { verifyBundle, type BundleManifest } from "../../scripts/standalone-install/manifest"
import type { ReleaseProvenance } from "../../scripts/standalone-install/release-documents"

type FixtureBundle = { manifest: BundleManifest; manifestText: string }

export function hash(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

export const fixtureVersion = "0.1.0"

export async function releaseCli(args: string[], executable = process.execPath, installVersion = fixtureVersion) {
  const child = Bun.spawn([
    executable, "--no-env-file", "--define", "INSTALL_VERSION:" + JSON.stringify(installVersion),
    "scripts/standalone-install/cli.ts", ...args,
  ], { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", env: {} })
  const [exit, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  return { exit, out, err }
}

type SignedFixture = FixtureBundle & {
  dir: string
  signature: ReleaseSignature
  provenance: ReleaseProvenance
  notes: string
}
type CliResult = Awaited<ReturnType<typeof releaseCli>>

export async function stageInstaller(root: string, bundle: SignedFixture, trust: string) {
  const signature = join(dirname(root), bundle.signature.subjectDigest + ".sig.json")
  await writeFile(signature, JSON.stringify(bundle.signature), { mode: 0o600 })
  const args = [bundle.dir, signature, trust]
  const executable = join(bundle.dir, "bin/aboiteau")
  const releaseVersion = bundle.manifest.version
  return {
    async verify(keyId: string) {
      const verified = await releaseCli(["verify", ...args], executable, releaseVersion)
      expect(verified).toMatchObject({ exit: 0, err: "" })
      expect(JSON.parse(verified.out)).toMatchObject({
        ok: true, version: releaseVersion, keyId, subjectDigest: hash(bundle.manifestText),
        payloadDigest: bundle.provenance.integrity.payload.digest, notesSha256: hash(bundle.notes),
      })
    },
    install: () => releaseCli(["install", root, ...args], executable, releaseVersion),
  }
}

export function expectInstalled(result: CliResult, installedVersion: string, changed: boolean) {
  expect(result).toMatchObject({ exit: 0, err: "" })
  expect(JSON.parse(result.out)).toMatchObject({ ok: true, version: installedVersion, changed })
}

export function expectRefusal(result: CliResult, reason: string) {
  expect(result).toMatchObject({ exit: 1, out: "" })
  expect(JSON.parse(result.err)).toEqual({
    ok: false, error: "Check command arguments, verified bundle, private state and listener availability.", reason,
  })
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
