import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { committedWorkspaceRevision, workspaceCommitArgs, parseCommitRequest } from "../src/workspace-commit"

const valid = { message: "Fix the campaign status write", paths: ["app/a.ts", "test/a.test.ts"] }

describe("commit request", () => {
  test("accepts a bounded request and collapses the message", () => {
    expect(parseCommitRequest({ ...valid, message: "  Fix\n the   write " })).toEqual({
      message: "Fix the write", paths: valid.paths,
    })
  })

  test("deduplicates paths without dropping order", () => {
    expect(parseCommitRequest({ ...valid, paths: ["app/a.ts", "app/a.ts", "test/a.test.ts"] })).toMatchObject({
      paths: ["app/a.ts", "test/a.test.ts"],
    })
  })

  test("refuses absolute, escaping, glob and option-shaped paths", () => {
    for (const path of ["/etc/passwd", "app/../../secret", "-rf", "app/*.ts", ":(glob)**", "app/\\x", ".git/config", "app/.env"]) {
      expect(typeof parseCommitRequest({ ...valid, paths: [path] })).toBe("string")
    }
  })

  test("refuses an empty or oversized message, too many paths, and unknown keys", () => {
    expect(typeof parseCommitRequest({ ...valid, message: "  " })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, message: "x".repeat(201) })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, paths: [] })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, paths: Array.from({ length: 51 }, (_, index) => `app/${index}.ts`) })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, amend: true })).toBe("string")
  })

  test("refuses a non-object body", () => {
    for (const value of [undefined, null, "x", [], 1]) expect(typeof parseCommitRequest(value)).toBe("string")
  })
})

test("returns the selected-path commit and tree even after another Git process advances HEAD", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "aboiteau-commit-revision-"))
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd, env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" },
    })
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
  }
  try {
    expect(git(["init", "-q", "--initial-branch=main"]).code).toBe(0)
    writeFileSync(join(cwd, "selected.ts"), "export const selected = 1\n")
    expect(git(["add", "--", "selected.ts"]).code).toBe(0)
    const first = git(workspaceCommitArgs({ message: "Commit the selected path", paths: ["selected.ts"] }))
    expect(first.code).toBe(0)
    const head = git(["rev-parse", "HEAD"]).output.trim()
    const tree = git(["rev-parse", "HEAD^{tree}"]).output.trim()

    writeFileSync(join(cwd, "independent.ts"), "export const independent = 2\n")
    expect(git(["add", "--", "independent.ts"]).code).toBe(0)
    expect(git(["commit", "--no-verify", "-m", "Advance the branch separately"]).code).toBe(0)
    expect(git(["rev-parse", "HEAD"]).output.trim()).not.toBe(head)
    expect(git(["rev-parse", "HEAD^{tree}"]).output.trim()).not.toBe(tree)

    const lookups: string[][] = []
    const readGit = async (args: string[]) => { lookups.push(args); return git(args) }
    expect(await committedWorkspaceRevision(first.output, readGit)).toEqual({ commit: head, tree })
    expect(lookups).toEqual([["rev-parse", "--verify", head + "^{tree}"]])

    const later = await committedWorkspaceRevision("Unrecognized success summary", readGit)
    expect(later).toEqual({ commit: "", tree: "" })
    expect(lookups).toHaveLength(1)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})
