import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test.each(["cancel", "replace", "ticket"])("standalone composer keeps a conflict without discard authority: %s", async scenario => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-owner-"))
  try {
    const fixture = join(import.meta.dir, "fixtures/standalone-owner-fence.mjs")
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", fixture, directory, scenario], {
      env: {}, stdout: "ignore", stderr: "inherit",
    })
    expect(await child.exited).toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
