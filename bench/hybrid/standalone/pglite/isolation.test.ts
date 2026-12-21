import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join, sep } from "node:path"
import { controllerPaths } from "../controller-paths"
import { locked } from "./owner"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../../../scripts/standalone-conversation-storage"
import { openObjectiveReader, openObjectiveStow } from "../../storage/objective-stow.mjs"
import { observeOwnedExit } from "../../../../tests/fixtures/podman-supervisor"

async function withStores(root: string, marker: string, run: (verify: () => Promise<void>) => Promise<void>) {
  const { workspaceRoot, stateDirectory, settingsDirectory, ledgerStateDirectory } = controllerPaths(root)
  await mkdir(workspaceRoot, { mode: 0o700 })
  const stores: Awaited<ReturnType<typeof openStandaloneConversationStorage>>[] = []
  // PGlite has a Linux comparison owner, not a live controller binding.
  // The Linux owner rejects every path outside this exact disposable namespace.
  const pg = await mkdtemp("/tmp/port-journal-")
  try {
    const sqlite = [stateDirectory, settingsDirectory, ledgerStateDirectory]
    for (const path of sqlite) {
      await mkdir(path, { recursive: true, mode: 0o700 })
      await provisionStandaloneConversationStorage(path)
      const store = await openStandaloneConversationStorage(path, "isolation")
      stores.push(store)
      await store.storage.put("fixture", marker)
    }
    await writeFile(join(pg, "marker"), marker, { mode: 0o600 })
    await locked(pg, marker, true, async db => {
      const checkout = await realpath(workspaceRoot)
      const directories = await Promise.all([...sqlite, join(pg, "db")].map(path => realpath(path)))
      expect(new Set(directories).size).toBe(4)
      for (const path of directories) {
        expect((path + sep).startsWith(checkout + sep) || (checkout + sep).startsWith(path + sep)).toBe(false)
        await writeFile(join(path, "private-marker"), marker, { flag: "wx", mode: 0o600 })
      }
      // Only the pinned file crosses into the checkout. Stow stays outside the mount.
      const workspaceID = crypto.randomUUID()
      const stow = await openObjectiveStow(root, workspaceID)
      const input = { path: "workspace-input", mode: 0o644, data: new TextEncoder().encode(marker) }
      const revision = await stow.seed([input]).finally(() => stow.close())
      // Synthetic canaries only. Never mount a store or use real key material.
      const owner = await realpath(join(root, "objective-owner"))
      const archive = await mkdir(join(root, "synthetic-archive"), { recursive: true, mode: 0o700 })
      if (!archive) throw new Error("Archive canary already exists")
      const privatePaths = [owner, archive, join(stateDirectory, "synthetic-key"), join(settingsDirectory, "management.sock")]
      for (const path of privatePaths.slice(2)) await writeFile(path, marker, { flag: "wx", mode: 0o600 })
      await writeFile(join(checkout, "controller-paths"), [...directories, ...privatePaths].join("\n"))
      const [pinned] = revision.files
      if (!pinned || revision.files.length !== 1) throw new Error("Expected one Stow input")
      expect(pinned).toEqual(input)
      const verify = async () => {
        const reader = await openObjectiveReader(root, workspaceID)
        try {
          expect(await reader.head()).toBe(revision.revisionID)
          expect(await reader.read(revision.revisionID)).toEqual(revision)
          expect(await readFile(join(checkout, input.path), "utf8")).toBe(marker)
        } finally { await reader.close() }
      }
      await writeFile(join(checkout, input.path), pinned.data)
      await verify()
      const verifyOutput = async () => {
        await verify()
        expect(await readFile(join(checkout, "workspace-output"), "utf8")).toBe(marker)
      }
      await run(verifyOutput)
      await verifyOutput()
      for (const path of directories) {
        expect(await readFile(join(path, "private-marker"), "utf8")).toBe(marker)
        await expect(readFile(join(path, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" })
      }
      for (const path of privatePaths.slice(2)) expect(await readFile(path, "utf8")).toBe(marker)
      for (const store of stores) expect(await store.storage.get("fixture")).toBe(marker)
      expect((await db.query("SELECT marker FROM fixture")).rows).toEqual([{ marker }])
    })
  } finally {
    try { await Promise.all(stores.map(store => store.close())) }
    finally { await rm(pg, { recursive: true, force: true }) }
  }
}

if (process.env.ABOITEAU_PODMAN_STORAGE === "1") {
  test("the supervised rootless probe sees only the pinned Stow checkout", async () => {
    await observeOwnedExit(withStores)
    console.log("Rootless storage isolation: same Stow owner, revision and bytes before readiness, at readiness and after private exit; checkout read/write; SQLite conversation, Settings, workspace ledger and PGlite fixture absent; Stow store, synthetic archive/key and management paths absent; markers unchanged")
  }, 180_000)
}
