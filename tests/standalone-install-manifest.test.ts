import { afterEach, beforeEach, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateManifest, verifyBundle, type BundleSpec } from "../scripts/standalone-install/manifest"

let root: string
const arch = process.arch === "arm64" ? "arm64" : "x64"
const spec: BundleSpec = {
  version: "test-1",
  target: { os: "linux", arch },
  data: { min: 1, max: 2 },
  files: ["bin/host", "NOTICE"].map(path => ({ path, version: "test-1", license: "MIT" })),
  dependencies: [],
  capabilities: { enabled: ["health"], disabled: ["browser", "email"] },
}

function save(value: unknown) {
  return writeFile(join(root, "manifest.json"), JSON.stringify(value))
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "offline-bundle-"))
  await mkdir(join(root, "bin"))
  await writeFile(join(root, "bin/host"), Buffer.alloc(65537, 42))
  await writeFile(join(root, "NOTICE"), "abc")
  await save(await generateManifest(root, spec))
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

test("produces deterministic offline metadata and verifies every byte", async () => {
  const manifest = await verifyBundle(root)
  const reversed = await generateManifest(root, { ...spec, files: [...spec.files].reverse() })
  expect(JSON.stringify(reversed)).toBe(JSON.stringify(manifest))
  expect(manifest.files[0]).toMatchObject({ path: "NOTICE", bytes: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" })
  expect(manifest.files[1]?.bytes).toBe(65537)
  await expect(verifyBundle(root, arch === "x64" ? "arm64" : "x64")).rejects.toThrow("architecture")
})

test("rejects changed, truncated, absent and unlisted contents", async () => {
  const notice = join(root, "NOTICE")
  for (const content of ["abd", "ab", ""]) {
    await writeFile(notice, content)
    await expect(verifyBundle(root)).rejects.toThrow()
  }
  await rm(notice)
  await expect(verifyBundle(root)).rejects.toThrow("missing")
  await writeFile(notice, "abc")
  await writeFile(join(root, "unexpected"), "extra")
  await expect(verifyBundle(root)).rejects.toThrow("undeclared")
})

test("rejects links in place of a file, ancestor directory or manifest", async () => {
  const notice = join(root, "NOTICE")
  await rm(notice)
  await link(join(root, "bin/host"), notice)
  await expect(verifyBundle(root)).rejects.toThrow("linked")
  await rm(notice)
  await symlink("bin/host", notice)
  await expect(verifyBundle(root)).rejects.toThrow("regular file")
  await rm(notice)
  await writeFile(notice, "abc")
  await rename(join(root, "bin"), join(root, "actual"))
  await symlink("actual", join(root, "bin"))
  await expect(verifyBundle(root)).rejects.toThrow("regular file")
  await rename(join(root, "manifest.json"), join(root, "metadata"))
  await symlink("metadata", join(root, "manifest.json"))
  await expect(verifyBundle(root)).rejects.toThrow()
})

test("rejects invalid compatibility, metadata, unsafe paths and duplicate declarations", async () => {
  const manifest = await verifyBundle(root)
  const [notice, host] = manifest.files
  for (const change of [
    { schemaVersion: 2 }, { version: "" }, { target: { os: "darwin", arch } }, { data: { min: 2, max: 1 } },
    { dependencies: ["https://private@example.test"] }, { capabilities: { enabled: ["x"], disabled: ["x"] } },
    { files: [] }, { files: [host, host] }, { files: [{ ...notice, license: "" }, host] },
    ...["../NOTICE", "bin/../NOTICE", "/NOTICE", "bin\\host", "manifest.json"].map(path => ({
      files: [{ ...notice, path }, host],
    })),
  ]) {
    await save({ ...manifest, ...change })
    await expect(verifyBundle(root)).rejects.toThrow()
  }
})

test("a recomputed bundle digest cannot repin a matrix asset", async () => {
  const manifest = await verifyBundle(root)
  await rename(join(root, "NOTICE"), join(root, "pglite.data"))
  const files = manifest.files.map(file => file.path === "NOTICE" ? { ...file, path: "pglite.data" } : file)
  await save({ ...manifest, files })
  await expect(verifyBundle(root)).rejects.toThrow("package pin")
})

test("verifies an existing offline lock against the matrix before generating metadata", async () => {
  const path = "runtime/opencode/bun.lock"
  const source = join(import.meta.dir, "..", path)
  await mkdir(join(root, "runtime/opencode"), { recursive: true })
  const lock = join(root, path)
  await writeFile(lock, await Bun.file(source).bytes())
  const input = { ...spec, files: [...spec.files, { path, version: spec.version, license: "MIT" }] }
  await save(await generateManifest(root, input))
  expect((await verifyBundle(root)).files).toHaveLength(3)
  await writeFile(lock, "truncated")
  await expect(generateManifest(root, input)).rejects.toThrow("lock pin")
})
