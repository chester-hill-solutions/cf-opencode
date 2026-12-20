import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join, sep } from "node:path"
import { controllerPaths } from "../controller-paths"
import { locked } from "./owner"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../../../scripts/standalone-conversation-storage"
import { readPodmanCapabilities } from "../../../../scripts/standalone-podman-discovery"
import { observeLimits } from "../../../../tests/standalone-podman-fixture"

async function withStores(root: string, marker: string, run: () => Promise<void>) {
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
      await writeFile(join(checkout, "controller-paths"), directories.join("\n"))
      await writeFile(join(checkout, "workspace-input"), marker)
      await run()
      expect(await readFile(join(checkout, "workspace-output"), "utf8")).toBe(marker)
      for (const path of directories) {
        expect(await readFile(join(path, "private-marker"), "utf8")).toBe(marker)
        await expect(readFile(join(path, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" })
      }
      for (const store of stores) expect(await store.storage.get("fixture")).toBe(marker)
      expect((await db.query("SELECT marker FROM fixture")).rows).toEqual([{ marker }])
    })
  } finally {
    try { await Promise.all(stores.map(store => store.close())) }
    finally { await rm(pg, { recursive: true, force: true }) }
  }
}

if (process.env.ABOITEAU_PODMAN_STORAGE === "1") {
  const host = await readPodmanCapabilities()
  if (host.status !== "available") console.log(`::notice::Rootless storage isolation unqualified: ${host.reason}`)
  test.skipIf(host.status !== "available")("only the product checkout is visible to the rootless probe", async () => {
    const result = await observeLimits(withStores)
    expect(result.status).toBe("observed")
    console.log("Rootless storage isolation: checkout read/write; SQLite conversation, Settings, workspace ledger and PGlite fixture absent; markers unchanged")
  }, 180_000)
}
