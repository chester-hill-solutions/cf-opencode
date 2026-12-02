import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { packageWorkspaceHost } from "../scripts/package-workspace-host"

test("a substituted archive is rejected before any standalone package is assembled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-host-package-"))
  try {
    const archive = join(directory, "stow.tgz")
    await writeFile(archive, "substituted archive")
    await expect(packageWorkspaceHost("linux-arm64", archive, join(directory, "service"))).rejects.toThrow("locked release")
    expect(await readdir(directory)).toEqual(["stow.tgz"])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
