import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { issueBranches } from "../integrations/harness/grant"
import { branchGrant, branchScope, resolveBranchScope } from "../src/branch-grant"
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

test("branch authorization short-circuits environment reads and keeps refusals empty", async () => {
  const token = "x".repeat(32)
  const grant = {
    tokenSHA256: await sha256Hex(token), runID: crypto.randomUUID(), tenantID: "tenant", agentID: "agent",
    repository: "https://github.com/example/demo", baseBranch: "main", expectedBaseCommit: "a".repeat(40),
    slots: ["tests"], expiresAt: "2099-01-01T00:00:00Z",
  }
  const request = new Request("https://example.test", { headers: { authorization: `Bearer ${token}` } })
  for (const [grants, status, reads] of [
    [undefined, 404, ["config"]],
    [[grant, grant], 401, ["config", "config"]],
    [Array(33).fill(grant), 503, ["config", "config"]],
    [[grant], 503, ["config", "config", "db"]],
  ] as const) {
    const seen: string[] = []
    const response = await resolveBranchScope(request, {
      get BRANCH_MCP_GRANTS() { seen.push("config"); return JSON.stringify(grants) },
      get TENANCY() { seen.push("db"); return undefined },
      get TENANCY_MODE() { seen.push("mode"); return "strict" },
    })
    expect(seen).toEqual([...reads])
    if (!(response instanceof Response)) throw new Error("Expected refusal")
    expect(response.status).toBe(status)
    expect(await response.text()).toBe("")
  }

  for (const mode of ["legacy", "strict"]) {
    const seen: string[] = []
    const response = await resolveBranchScope(request, {
      BRANCH_MCP_GRANTS: JSON.stringify([grant]),
      get TENANCY() {
        seen.push("db")
        return { prepare(): never { seen.push("query"); throw new Error("private database failure") } }
      },
      get TENANCY_MODE() { seen.push("mode"); return mode },
    })
    expect(seen).toEqual(mode === "legacy" ? ["db", "db", "mode"] : ["db", "db", "mode", "db", "query"])
    if (!(response instanceof Response)) throw new Error("Expected refusal")
    expect(response.status).toBe(503)
    expect(await response.text()).toBe("")
  }
})
