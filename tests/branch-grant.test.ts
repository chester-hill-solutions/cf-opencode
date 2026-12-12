import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { issueBranches } from "../integrations/harness/grant"
import { branchGrant, branchScope } from "../src/branch-grant"
import { sha256Hex } from "../src/control-auth"
import { KEY_PATTERN } from "../src/conversation-key"

const args = ["tenant", "agent", "https://github.com/Example/Project.git", "main", "a".repeat(40), "tests", "docs"]

describe("branch setup", () => {
  test("splits a run into private single-slot credentials and stores only their hashes in the manifest", async () => {
    const dir = await issueBranches(["--split", ...args], await mkdtemp(join(tmpdir(), "branch-test-")))
    expect((await stat(dir)).mode & 0o077).toBe(0)
    const serialized = await readFile(join(dir, "grants.json"), "utf8")
    const grants = branchGrant.array().parse(JSON.parse(serialized))
    expect(grants.map(item => item.slots)).toEqual([["tests"], ["docs"]])
    expect(new Set(grants.map(item => item.runID)).size).toBe(1)
    expect(new Set(grants.map(item => item.tokenSHA256)).size).toBe(2)
    await Promise.all(grants.map(async grant => {
      const path = join(dir, `${grant.slots[0]}.token`)
      expect((await stat(path)).mode & 0o077).toBe(0)
      const token = (await readFile(path, "utf8")).trim()
      expect(token).toHaveLength(64)
      expect(serialized).not.toContain(token)
      expect(await sha256Hex(token)).toBe(grant.tokenSHA256)
      const scope = await branchScope(grant)
      expect(scope.branches[0]?.selection.expectedBaseCommit).toBe("a".repeat(40))
      expect(scope.repository).toBe("https://github.com/example/project")
      const changed = await branchScope({ ...grant, baseBranch: "develop" })
      expect(scope.branches[0]?.key).not.toBe(changed.branches[0]?.key)
      expect(scope.branches[0]?.selection.workingBranch).not.toBe(changed.branches[0]?.selection.workingBranch)
    }))
  })

  test("bounds the default supervisor grant and supports maximum length names", async () => {
    const dir = await issueBranches(args, tmpdir())
    const [grant] = branchGrant.array().parse(JSON.parse(await readFile(join(dir, "grants.json"), "utf8")))
    if (!grant) throw new Error("Missing grant")
    expect(grant.slots).toEqual(["tests", "docs"])
    expect(await sha256Hex((await readFile(join(dir, "supervisor.token"), "utf8")).trim())).toBe(grant.tokenSHA256)
    expect(Date.parse(grant.expiresAt) - Date.now()).toBeLessThanOrEqual(86400000)
    const scope = await branchScope({ ...grant, tenantID: "a".repeat(64), agentID: "b".repeat(64), slots: ["c".repeat(28)] })
    expect(scope.branches[0]?.key).toMatch(KEY_PATTERN)
    await expect(issueBranches([...args, "docs"], tmpdir())).rejects.toThrow()
    await expect(issueBranches([...args, "../other"], tmpdir())).rejects.toThrow()
    await expect(issueBranches([...args, ..."abcdefg"], tmpdir())).rejects.toThrow()
  })
})
