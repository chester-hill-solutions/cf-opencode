import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { redactionFindings } from "../scripts/g1-qualification/receipt"
import { inspectInstall, offlineCapabilities } from "../scripts/standalone-install/diagnostics"
import { generateManifest } from "../scripts/standalone-install/manifest"
import { activateRelease } from "../scripts/standalone-install/release"

const marker = "private-customer-canary"
const secret = "ska_v1_synthetic012345"
let directory: string
let root: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), marker))
  root = join(directory, "install")
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

async function install() {
  const bundle = join(directory, "bundle")
  await mkdir(join(bundle, "bin"), { recursive: true })
  await writeFile(join(bundle, "bin/aboiteau"), "fixture", { mode: 0o700 })
  await writeFile(join(bundle, marker), "synthetic host")
  const manifest = await generateManifest(bundle, {
    version: "v1", target: { os: "linux", arch: process.arch === "arm64" ? "arm64" : "x64" },
    data: { min: 1, max: 1 },
    files: [{ path: "bin/aboiteau", license: "MIT", version: "v1" }, { path: marker, license: "MIT", version: secret }],
    dependencies: [], capabilities: offlineCapabilities,
  })
  await writeFile(join(bundle, "manifest.json"), JSON.stringify(manifest))
  await activateRelease(root, bundle)
  return manifest
}

async function inspect() {
  const report = await inspectInstall(root)
  expect(redactionFindings(report, { markers: [marker, directory], secrets: [secret] })).toEqual([])
  return report
}

test("reports declarations without echoing state or artifact metadata", async () => {
  const manifest = await install()
  const payload = join(root, "state", marker)
  await writeFile(payload, secret)
  const report = await inspect()
  expect(report).toMatchObject({ ok: true, database: "private", errors: [], capabilities: manifest.capabilities, dependencies: [] })
  expect(report.capabilities.enabled).not.toContain("local-traces")
  expect(report.capabilities.disabled).toContain("local-traces")
  await writeFile(payload, "changed customer content")
  // A private but unreadable SQLite payload must not be opened by inspection.
  await writeFile(join(root, "state", "workspace-tools.sqlite"), secret)
  expect(await inspect()).toEqual(report)
})

test("refuses missing roots and escaping or aliased release pointers without exposing paths", async () => {
  expect((await inspect()).ok).toBe(false)
  await install()
  const current = join(root, "current")
  for (const target of ["../" + marker, join(root, "releases", "v1"), "releases/../releases/v1"]) {
    await unlink(current)
    await symlink(target, current)
    expect((await inspect()).errors.join(" ")).toContain("current")
  }
})

test("flags unsafe state permissions and incompatible data without modifying the marker", async () => {
  await install()
  const state = join(root, "state")
  await chmod(state, 0o755)
  expect((await inspect()).errors.join(" ")).toContain("0700")
  await chmod(state, 0o700)
  const version = join(state, "data-version")
  await writeFile(version, "2\n")
  expect((await inspect()).errors.join(" ")).toContain("compatible")
  expect(await readFile(version, "utf8")).toBe("2\n")
  await unlink(version)
  await symlink(join(directory, marker), version)
  expect((await inspect()).ok).toBe(false)
})

test("rejects unknown declarations and suppresses claims after integrity failure", async () => {
  const manifest = await install()
  const release = join(root, "releases", "v1")
  const file = join(release, "manifest.json")
  for (const change of [{ dependencies: [secret] }, { capabilities: { enabled: [marker], disabled: [] } },
    { capabilities: { enabled: ["browser"], disabled: [] } },
    { capabilities: { enabled: ["health", "local-traces", "maintenance", "synthetic-limit"],
      disabled: offlineCapabilities.disabled.filter(name => name !== "local-traces") } },
    { capabilities: { enabled: ["health"], disabled: offlineCapabilities.disabled } },
    { capabilities: { enabled: offlineCapabilities.enabled, disabled: ["browser", "email"] } }]) {
    await writeFile(file, JSON.stringify({ ...manifest, ...change }))
    expect((await inspect()).ok).toBe(false)
  }
  await writeFile(file, JSON.stringify(manifest))
  await writeFile(join(release, marker), secret)
  expect(await inspect()).toMatchObject({ ok: false, capabilities: { enabled: [], disabled: [] }, dependencies: [] })
})

test("reports an interrupted release and unsafe database files without repairing them", async () => {
  await install()
  const lock = join(root, ".release-lock")
  await mkdir(lock)
  expect((await inspect()).errors.join(" ")).toContain("writer")
  await rm(lock, { recursive: true })
  const db = join(root, "state", "workspace-tools.sqlite")
  await symlink(db, db + "-wal")
  expect((await inspect()).ok).toBe(false)
  await unlink(db + "-wal")
  await chmod(db, 0o644)
  expect((await inspect()).errors.join(" ")).toContain("0600")
  await unlink(db)
  expect((await inspect()).ok).toBe(false)
  await expect(readFile(db)).rejects.toHaveProperty("code", "ENOENT")
})

test("inspection refuses a non-executable host even when its digest matches", async () => {
  await install()
  await chmod(join(root, "current/bin/aboiteau"), 0o600)
  expect((await inspect()).ok).toBe(false)
})
