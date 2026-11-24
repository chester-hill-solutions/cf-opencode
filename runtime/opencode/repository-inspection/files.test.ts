import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspectRepository } from "./files.ts"

test("inspects ordinary text and excludes traversal, protected paths and directory symlinks", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "aboiteau-inspection-"))
  try {
    const root = join(fixture, "workspace")
    await mkdir(join(root, "docs"), { recursive: true })
    await mkdir(join(root, ".git"))
    await writeFile(join(root, "docs", "plan.md"), "first line\nhello literal [thing]\n")
    await writeFile(join(root, ".git", "config"), "secret-needle")
    await writeFile(join(root, ".env"), "secret-needle")
    await writeFile(join(fixture, "outside.txt"), "secret-needle")
    await symlink(join(fixture, "outside.txt"), join(root, "outside.txt"))
    await symlink(fixture, join(root, "jump"))
    const inspect = (operation: "read" | "list" | "search", path: string, query?: string) =>
      inspectRepository(root, { operation, path, query }, AbortSignal.timeout(3000))
    expect(await inspect("read", "docs/plan.md")).toContain("docs/plan.md:2: hello literal [thing]")
    expect(await inspect("search", ".", "[thing]")).toContain("docs/plan.md:2:")
    expect(await inspect("list", ".")).toBe("docs/")
    expect(await inspect("search", ".", "secret-needle")).toContain("No matches")
    for (const path of ["../outside.txt", "/etc/passwd", ".git/config", ".env", "jump/outside.txt", "outside.txt"]) {
      await expect(inspect("read", path)).rejects.toThrow()
    }
  } finally { await rm(fixture, { recursive: true, force: true }) }
})
