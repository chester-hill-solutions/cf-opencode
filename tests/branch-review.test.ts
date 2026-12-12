import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { issueBranches } from "../integrations/harness/grant"
import { reviewBranches } from "../integrations/harness/review"
import { workspacePatchHeader } from "../src/workspace-patch"

const repository = "https://github.com/example/project"
const scratch: string[] = []
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }) })

function git(root: string, ...args: string[]) {
  const out = Bun.spawnSync(["git", "-C", root, "-c", "user.name=Review", "-c", "user.email=test@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args])
  if (out.exitCode) throw new Error(out.stderr.toString())
  return out.stdout.toString().trim()
}

async function fixture() {
  const source = mkdtempSync(join(tmpdir(), "branch review source-"))
  scratch.push(source)
  git(source, "init", "-b", "main")
  writeFileSync(join(source, "base.txt"), "original\n")
  git(source, "add", "base.txt")
  git(source, "commit", "-m", "base")
  const base = git(source, "rev-parse", "HEAD")
  const grants = await issueBranches(["--split", "demo", "agent", repository, "main", base, "docs", "tests"], source)
  const manifest = join(grants, "grants.json")
  function patch(slot: string, path: string, content: string, overrides: Record<string, string> = {}) {
    git(source, "switch", "-c", slot, base)
    writeFileSync(join(source, path), content)
    git(source, "add", path)
    git(source, "commit", "-m", slot)
    const commit = git(source, "rev-parse", "HEAD")
    const tree = git(source, "rev-parse", "HEAD^{tree}")
    const header = workspacePatchHeader(repository, { base, commit, tree, ...overrides })
    const diff = git(source, "diff", "--binary", "--full-index", base, commit)
    const file = join(source, slot + ".patch")
    writeFileSync(file, header + diff + "\n")
    return slot + "=" + file
  }
  return { source, base, manifest, patch }
}

test("restores two reviewed trees in a fresh offline checkout without disturbing the operator's files", async () => {
  const { source, base, manifest, patch } = await fixture()
  const docs = patch("docs", "guide.md", "guide\n")
  const tests = patch("tests", "hello.test.ts", 'import { expect, test } from "bun:test"\ntest("guide", () => expect(Bun.file("guide.md").size).toBe(6))\n')
  writeFileSync(join(source, "base.txt"), "unsaved draft\n")
  const snapshot = git(source, "status", "--porcelain")
  const review = await reviewBranches(manifest, source, [docs, tests])
  scratch.push(review.root)
  expect(review.reviews.map(item => item.paths)).toEqual([["guide.md"], ["hello.test.ts"]])
  expect(git(review.root, "rev-parse", "HEAD")).toBe(base)
  expect(git(review.root, "write-tree")).toBe(review.tree)
  expect(git(review.root, "remote")).toBe("")
  expect(readFileSync(join(review.root, "base.txt"), "utf8")).toBe("original\n")
  expect(readFileSync(join(source, "base.txt"), "utf8")).toBe("unsaved draft\n")
  expect(git(source, "status", "--porcelain")).toBe(snapshot)
  expect(Bun.spawnSync([process.execPath, "test", "hello.test.ts"], { cwd: review.root }).exitCode).toBe(0)
  const restored = await reviewBranches(manifest, source, [tests, docs])
  scratch.push(restored.root)
  expect(restored.tree).toBe(review.tree)
})

test("rejects overlaps, repeated slots, wrong base, damaged trees and other repositories", async () => {
  const { source, manifest, patch } = await fixture()
  const docs = patch("docs", "base.txt", "guide\n")
  const tests = patch("tests", "base.txt", "tests\n")
  const review = (...args: string[]) => reviewBranches(manifest, source, args)
  await expect(review(docs, tests)).rejects.toThrow(/Overlapping changes.*base.txt/)
  await expect(review(docs, docs)).rejects.toThrow(/one patch per slot/)
  await expect(review(docs.replace("docs=", "extra="))).rejects.toThrow(/granted slot/)
  const path = join(source, "docs.patch")
  const original = readFileSync(path, "utf8")
  writeFileSync(path, original.replace(repository, repository + "2"))
  await expect(review(docs)).rejects.toThrow(/different repository/)
  writeFileSync(path, original.replace(/"base":"[0-9a-f]+"/, `"base":"${"c".repeat(40)}"`))
  await expect(review(docs)).rejects.toThrow(/Wrong base/)
  writeFileSync(path, original.replace("+guide", "+modified"))
  await expect(review(docs)).rejects.toThrow(/declared Git tree/)
})
