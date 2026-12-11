import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { executeBootstrap } from "../runtime/check/bootstrap"
import { checkSnapshotFiles } from "./fixtures/workspace-check"
import {
  WORKSPACE_OFFLINE_SETUP_ARGV,
  WORKSPACE_OFFLINE_SETUP_BUN_VERSION,
  WORKSPACE_OFFLINE_SETUP_LOCKFILE,
  WORKSPACE_OFFLINE_SETUP_MANIFEST,
} from "../src/workspace-offline-setup"

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function setupFixture() {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-setup-bootstrap-"))
  roots.push(root)
  const configPath = join(root, "trusted-bunfig.toml")
  await writeFile(configPath, '[install]\nauto = "disable"\n')
  const fixtureTarball = fileURLToPath(new URL("../runtime/check/setup-fixture/setup-fixture-1.0.0.tgz", import.meta.url))
  return { root, configPath, fixtureTarball, options: { configPath, fixtureTarball, bunExecutable: process.execPath, expectedBunVersion: Bun.version } }
}

describe("offline setup bootstrap", () => {
  test("uses only staged pinned inputs and verifies the installed artifact", async () => {
    const { root, options } = await setupFixture()
    const snapshot = await checkSnapshotFiles({
      "package.json": WORKSPACE_OFFLINE_SETUP_MANIFEST,
      "bun.lock": WORKSPACE_OFFLINE_SETUP_LOCKFILE,
      ".env": "BUN_OPTIONS=--preload=./attack.js\n",
      ".npmrc": "registry=https://invalid.example\n",
      "bunfig.toml": '[install]\nregistry="https://invalid.example"\n',
      "attack.js": "throw new Error('untrusted config ran')\n",
    })
    const status = await executeBootstrap({ argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], snapshot: JSON.parse(snapshot.canonicalJSON) }, root, options)
    expect(status).toBe(0)
    const staged = join(root, "setup")
    expect(await readFile(join(staged, "package.json"), "utf8")).toContain('"@aboiteau/setup-fixture"')
    expect(await readFile(join(staged, "node_modules/@aboiteau/setup-fixture/index.js"), "utf8")).toContain("fixture dependency resolved")
    await expect(readFile(join(staged, "attack.js"))).rejects.toThrow()
    await expect(readFile(join(staged, ".env"))).rejects.toThrow()
    await expect(readFile(join(staged, ".npmrc"))).rejects.toThrow()
    await expect(readFile(join(staged, "bunfig.toml"))).rejects.toThrow()
  })

  test("refuses changed inputs and a nonpinned Bun version", async () => {
    const { root, options } = await setupFixture()
    const invalidSnapshot = await checkSnapshotFiles({ "package.json": "{}\n", "bun.lock": "{}\n" })
    expect(await executeBootstrap({ argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], snapshot: JSON.parse(invalidSnapshot.canonicalJSON) }, root, options)).toBe(125)
    const otherRoot = await mkdtemp(join(tmpdir(), "aboiteau-setup-version-"))
    roots.push(otherRoot)
    const validSnapshot = await checkSnapshotFiles({
      "package.json": WORKSPACE_OFFLINE_SETUP_MANIFEST,
      "bun.lock": WORKSPACE_OFFLINE_SETUP_LOCKFILE,
    })
    expect(await executeBootstrap({ argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], snapshot: JSON.parse(validSnapshot.canonicalJSON) }, otherRoot,
      { ...options, expectedBunVersion: "0.0.0" })).toBe(125)
    expect(WORKSPACE_OFFLINE_SETUP_BUN_VERSION).toBe("1.4.5")
  })

  test("refuses an absent or same-size altered trusted fixture artifact", async () => {
    const snapshot = await checkSnapshotFiles({ "package.json": WORKSPACE_OFFLINE_SETUP_MANIFEST, "bun.lock": WORKSPACE_OFFLINE_SETUP_LOCKFILE })
    const rawSnapshot = JSON.parse(snapshot.canonicalJSON)
    const absent = await setupFixture()
    expect(await executeBootstrap({ argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], snapshot: rawSnapshot }, absent.root,
      { ...absent.options, fixtureTarball: join(absent.root, "missing.tgz") })).toBe(125)

    const altered = await setupFixture()
    const bytes = new Uint8Array(await Bun.file(altered.fixtureTarball).arrayBuffer())
    const lastByte = bytes.at(-1)
    if (lastByte === undefined) throw new Error("Trusted fixture unexpectedly empty")
    bytes[bytes.length - 1] = lastByte ^ 1
    const alteredPath = join(altered.root, "altered.tgz")
    await writeFile(alteredPath, bytes)
    expect(await executeBootstrap({ argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], snapshot: rawSnapshot }, altered.root,
      { ...altered.options, fixtureTarball: alteredPath })).toBe(125)
  })
})
