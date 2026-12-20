import { afterEach, expect, it } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, renameSync, symlinkSync, readFileSync, truncateSync, existsSync, lstatSync, readlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { invokeWorkspacePatch, WorkspacePatchStale } from "../workspace-patch"
import { parseWorkspacePatch, workspacePatchHeader } from "../src/workspace-patch"
import { parseWorkspaceReviewChanges, WORKSPACE_CHANGE_LIMIT } from "../src/workspace-review-changes"
import { invokeWorkspaceSourceCapture } from "../workspace-source-checkpoint"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { workspaceGitHubCIRunURL, type WorkspaceGitHubCIObservation } from "../src/workspace-github-ci"
import { formatWorkspaceReviewSummary } from "../src/workspace-review-summary"
import type { ConversationTurnList } from "../src/conversation/turn-list"

const scratch: string[] = []
const repository = "https://github.com/example/patch-fixture"
const applyScript = join(import.meta.dir, "../scripts/workspace-patch.ts")
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }) })

function directory() {
  const path = mkdtempSync(join(tmpdir(), "aboiteau patch fixture-"))
  scratch.push(path)
  return path
}

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", root, "-c", "user.name=Patch Test", "-c", "user.email=patch@example.invalid", ...args])
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function fixture(files: Record<string, string> = {}) {
  const workspace = directory(), checkout = directory()
  git(workspace, "init", "-b", "main")
  git(workspace, "remote", "add", "origin", repository)
  writeFileSync(join(workspace, "note.txt"), "old\n")
  writeFileSync(join(workspace, "removed.txt"), "removed\n")
  writeFileSync(join(workspace, "data.bin"), Uint8Array.of(0, 128, 255))
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(workspace, name), contents)
  git(workspace, "add", ".")
  git(workspace, "commit", "-m", "base")
  const base = git(workspace, "rev-parse", "HEAD")
  git(checkout, "clone", "--no-local", "--branch", "main", workspace, ".")
  git(workspace, "switch", "-c", "task/patch")
  const workspaceRepository: WorkspaceRepositoryReceipt = {
    schemaVersion: 1, bindingID: crypto.randomUUID(), repository, status: "bound", baseCommit: base,
    baseBranch: "main", workingBranch: "task/patch",
  }
  return { workspace, checkout, workspaceRepository, base }
}

function commitChanges(workspace: string) {
  writeFileSync(join(workspace, "note.txt"), Uint8Array.of(110, 101, 119, 255, 10))
  chmodSync(join(workspace, "note.txt"), 0o755)
  writeFileSync(join(workspace, "data.bin"), Uint8Array.of(0, 255, 2, 227))
  renameSync(join(workspace, "removed.txt"), join(workspace, "renamed with spaces.txt"))
  symlinkSync("note.txt", join(workspace, "shortcut"))
  git(workspace, "add", "-A")
  git(workspace, "commit", "-m", "reviewed changes")
  return { commit: git(workspace, "rev-parse", "HEAD"), tree: git(workspace, "rev-parse", "HEAD^{tree}") }
}

function savePatch(diff: Uint8Array, revision: { base: string; commit: string; tree: string }) {
  const patch = join(directory(), "reviewed.patch")
  writeFileSync(patch, Buffer.concat([Buffer.from(workspacePatchHeader(repository, revision)), diff]))
  return patch
}

function applyPatch(patch: string, checkout: string) {
  return Bun.spawnSync([process.execPath, applyScript, patch, checkout])
}

it("rejects truncated and extended patches even at line boundaries, preserving v1 binary exports", () => {
  const revision = { base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40) }
  const diff = Uint8Array.of(0xff, 10, 0, 10)
  const encode = (size?: number) => new TextEncoder().encode(workspacePatchHeader(repository, revision, size))
  const header = encode(diff.byteLength)
  const read = (bytes: number[]) => parseWorkspacePatch(new Uint8Array(bytes), repository).diff
  expect(read([...header, ...diff])).toEqual(diff)
  expect(read([...encode(), ...diff])).toEqual(diff)
  expect(read([...encode(0)])).toHaveLength(0)
  expect(() => read([...header])).toThrow("byte count")
  expect(() => read([...header, ...diff.subarray(0, 2)])).toThrow("byte count")
  expect(() => read([...header, ...diff, 10])).toThrow("byte count")
})

it("exports committed bytes and reproduces the exact reviewed tree in an independent clean clone", async () => {
  const { workspace, checkout, workspaceRepository, base } = fixture()
  const revision = { base, ...commitChanges(workspace) }
  writeFileSync(join(workspace, "note.txt"), "uncommitted edit\n")
  writeFileSync(join(workspace, "untracked"), "private draft\n")
  const indexBefore = readFileSync(join(workspace, ".git", "index"))

  const diff = await invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command)
  expect(Buffer.from(diff).includes(255)).toBe(true)
  expect(Buffer.from(diff).toString()).not.toMatch(/uncommitted edit|private draft/)
  expect(readFileSync(join(workspace, ".git", "index"))).toEqual(indexBefore)
  const patch = savePatch(diff, revision)
  git(checkout, "apply", "--check", "--index", patch)

  const result = applyPatch(patch, checkout)
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toContain(revision.tree)
  expect(git(checkout, "write-tree")).toBe(revision.tree)
  expect(git(checkout, "rev-parse", "HEAD")).toBe(base)
  expect(git(checkout, "diff", "--name-only")).toBe("")
})

it("reproduces a regression on the base and verifies the revised fix from its exact patch", async () => {
  const source = "retry-window.ts"
  const testFile = "retry-window.test.ts"
  const { workspace, checkout, workspaceRepository, base } = fixture({
    [source]: "export const retryWindow = (seconds?: number | null) => seconds || 30\n",
    [testFile]: [
      'import { expect, test } from "bun:test"',
      'import { retryWindow } from "./retry-window"',
      'test("preserves explicit zero", () => expect(retryWindow(0)).toBe(0))',
      'test("defaults missing values", () => {',
      "  expect(retryWindow()).toBe(30)",
      "  expect(retryWindow(null)).toBe(30)",
      "})",
    ].join("\n"),
  })
  const check = (cwd: string) => Bun.spawnSync([process.execPath, "test", testFile], { cwd })
  const failure = check(checkout)
  expect(failure.exitCode).toBe(1)
  expect(failure.stderr.toString()).toContain("(fail) preserves explicit zero")

  writeFileSync(join(workspace, source), "export const retryWindow = (seconds?: number | null) => seconds == null ? 30 : seconds\n")
  git(workspace, "commit", "-am", "Preserve explicitly configured zero")
  const observedRevision = () => ({ base, commit: git(workspace, "rev-parse", "HEAD"), tree: git(workspace, "rev-parse", "HEAD^{tree}") })
  const initial = observedRevision()
  expect(check(workspace).exitCode).toBe(0)

  writeFileSync(join(workspace, source), "export const retryWindow = (seconds?: number | null) => seconds ?? 30\n")
  git(workspace, "commit", "-am", "Simplify the accepted null check")
  const revision = observedRevision()
  expect(revision.commit).not.toBe(initial.commit)
  expect(git(workspace, "diff", base, revision.commit, "--", testFile)).toBe("")
  await expect(invokeWorkspacePatch({ workspace, workspaceRepository, revision: initial }, command => command))
    .rejects.toBeInstanceOf(WorkspacePatchStale)

  const diff = await invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command)
  const patch = savePatch(diff, revision)
  expect(applyPatch(patch, checkout).exitCode).toBe(0)
  expect(git(checkout, "rev-parse", "HEAD")).toBe(base)
  expect(git(checkout, "write-tree")).toBe(revision.tree)
  expect(check(checkout).exitCode).toBe(0)

  const observedAt = Date.UTC(2026, 11, 11)
  const observation = (identity: { commit: string; tree: string }, runID: number, conclusion: "failure" | "success"): WorkspaceGitHubCIObservation => {
    const attempt = { runID, attempt: 1 }
    return { commit: identity.commit, tree: identity.tree, observedAt, truncated: false, runs: [{
      ...attempt, workflowID: 1, name: "Retry window regression", status: "completed", conclusion,
      updatedAt: observedAt, url: workspaceGitHubCIRunURL(repository, attempt),
    }] }
  }
  const before = observation({ commit: base, tree: git(workspace, "rev-parse", `${base}^{tree}`) }, 101, "failure")
  const after = observation(initial, 102, "success")
  const revised = observation(revision, 103, "success")
  const summary = { binding: workspaceRepository, observedAt, order: null, checks: [] }
  const baseline = formatWorkspaceReviewSummary({
    ...summary, revision: { base, commit: before.commit, tree: before.tree }, githubCI: { current: "observed", observations: [before] },
  })
  expect(baseline).toContain("/runs/101/attempts/1")
  expect(baseline).toContain("conclusion: failure")
  const firstHandoff = formatWorkspaceReviewSummary({ ...summary, revision: initial, githubCI: { current: "observed", observations: [after, before] } })
  expect(firstHandoff).toContain("/runs/102/attempts/1")
  expect(firstHandoff).toContain("conclusion: success")
  expect(firstHandoff).not.toContain("/runs/101/attempts/1")
  const waiting = formatWorkspaceReviewSummary({ ...summary, revision, githubCI: { current: "unverified", observations: [after, before] } })
  expect(waiting).toContain("No GitHub Actions lookup is recorded for this exact commit.")
  expect(waiting).not.toContain("/runs/")
  const empty = formatWorkspaceReviewSummary({ ...summary, revision, githubCI: {
    current: "unverified", observations: [{ ...revised, runs: [] }, after, before],
  } })
  expect(empty).toContain("Provider observation: 2026-12-11T00:00:00.000Z")
  expect(empty).toContain("The GitHub lookup returned no push runs for this exact commit.")
  expect(empty).not.toContain("/runs/")
  const handoff = formatWorkspaceReviewSummary({ ...summary, revision, githubCI: { current: "observed", observations: [revised, after, before] } })
  expect(handoff).toContain(`Reviewed commit: ${revision.commit}`)
  expect(handoff).toContain(`Reviewed tree: ${revision.tree}`)
  expect(handoff).toContain("/runs/103/attempts/1")
  expect(handoff).not.toMatch(/\/runs\/(?:101|102)\//)
})

it("refuses a dirty checkout or a different base before applying the patch", async () => {
  const { workspace, checkout, workspaceRepository, base } = fixture()
  const revision = { base, ...commitChanges(workspace) }
  const diff = await invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command)
  const patch = savePatch(diff, revision)
  writeFileSync(join(checkout, "untracked"), "keep this\n")
  const dirty = applyPatch(patch, checkout)
  expect(dirty.exitCode).toBe(1)
  expect(dirty.stderr.toString()).toContain("local changes")
  expect(git(checkout, "status", "--porcelain")).toBe("?? untracked")

  git(checkout, "add", "untracked")
  git(checkout, "commit", "-m", "different base")
  const mismatched = applyPatch(patch, checkout)
  expect(mismatched.exitCode).toBe(1)
  expect(mismatched.stderr.toString()).toContain(`The patch requires base ${base}`)
  expect(git(checkout, "status", "--porcelain")).toBe("")
})

it("exports an empty change and rejects a request after the reviewed head moves", async () => {
  const { workspace, checkout, workspaceRepository, base } = fixture()
  const revision = { base, commit: base, tree: git(workspace, "rev-parse", "HEAD^{tree}") }
  const diff = await invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command)
  expect(diff.byteLength).toBe(0)
  const applied = applyPatch(savePatch(diff, revision), checkout)
  expect(applied.exitCode).toBe(0)
  expect(git(checkout, "write-tree")).toBe(revision.tree)

  commitChanges(workspace)
  await expect(invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command)).rejects.toBeInstanceOf(WorkspacePatchStale)
})

it("lists exactly the committed changed files with bounded, unambiguous paths", async () => {
  const { workspace, workspaceRepository, base } = fixture()
  commitChanges(workspace)
  mkdirSync(join(workspace, "tests"))
  writeFileSync(join(workspace, "tests", "file\twith space.test.ts"), "test body\n")
  writeFileSync(join(workspace, "package.json"), "{}\n")
  for (let number = 0; number < WORKSPACE_CHANGE_LIMIT; number++) {
    writeFileSync(join(workspace, `other ${number}.md`), "working document\n")
  }
  git(workspace, "add", ".")
  git(workspace, "commit", "-m", "Reviewed test and configuration changes")
  const revision = { base, commit: git(workspace, "rev-parse", "HEAD"), tree: git(workspace, "rev-parse", "HEAD^{tree}") }
  writeFileSync(join(workspace, "uncommitted.test.ts"), "never shown\n")
  const indexBefore = readFileSync(join(workspace, ".git", "index"))

  const bytes = await invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command, "changes")
  const changes = parseWorkspaceReviewChanges(JSON.parse(new TextDecoder().decode(bytes)), revision)
  expect(changes.totalFiles).toBe(WORKSPACE_CHANGE_LIMIT + 7)
  expect(changes.files).toHaveLength(WORKSPACE_CHANGE_LIMIT)
  expect(changes.files.slice(0, 2)).toEqual([
    { path: "package.json", category: "configuration", status: "added" },
    { path: "tests/file\\u0009with space.test.ts", category: "test", status: "added" },
  ])
  expect(changes.files).toContainEqual({ path: "note.txt", category: "other", status: "modified" })
  expect(changes.files.some(file => file.path === "uncommitted.test.ts")).toBe(false)
  expect(readFileSync(join(workspace, ".git", "index"))).toEqual(indexBefore)
  expect(() => parseWorkspaceReviewChanges(changes, { ...revision, tree: "f".repeat(40) })).toThrow("reviewed revision")

  git(workspace, "commit", "--allow-empty", "-m", "Head moved")
  await expect(invokeWorkspacePatch({ workspace, workspaceRepository, revision }, command => command, "changes"))
    .rejects.toBeInstanceOf(WorkspacePatchStale)
})

it("recovers the exact dirty source tree without archiving generated data or changing the live index", async () => {
  const { workspace, checkout, workspaceRepository, base } = fixture()
  const { commit } = commitChanges(workspace)
  writeFileSync(join(workspace, "note.txt"), "staged edit\n")
  git(workspace, "add", "note.txt")
  const indexBefore = readFileSync(join(workspace, ".git", "index"))
  writeFileSync(join(workspace, "note.txt"), "latest unstaged edit\n")
  writeFileSync(join(workspace, ".gitignore"), "*.sqlite\n")
  writeFileSync(join(workspace, "generated.sqlite"), "")
  truncateSync(join(workspace, "generated.sqlite"), 20 * 1024 * 1024)
  mkdirSync(join(workspace, ".stow"))
  writeFileSync(join(workspace, ".stow", "runtime"), "private runtime state")
  writeFileSync(join(workspace, ".git/info/exclude"), "local-only\n")
  writeFileSync(join(workspace, "local-only"), "excluded by this checkout\n")
  writeFileSync(join(workspace, "migration.sql"), "CREATE TABLE directory (id integer);\n")

  const bytes = await invokeWorkspaceSourceCapture({ workspace, workspaceRepository }, command => command)
  const { revision } = parseWorkspacePatch(bytes)
  expect(revision).toMatchObject({ base })
  expect(revision.commit).not.toBe(commit)
  expect(readFileSync(join(workspace, ".git", "index"))).toEqual(indexBefore)
  expect(git(workspace, "rev-parse", "HEAD")).toBe(commit)

  const file = join(directory(), "source.patch")
  writeFileSync(file, bytes)
  const applied = applyPatch(file, checkout)
  expect(applied.stderr.toString()).toBe("")
  expect(applied.exitCode).toBe(0)
  expect(git(checkout, "write-tree")).toBe(revision.tree)
  expect(readFileSync(join(checkout, "note.txt"), "utf8")).toBe("latest unstaged edit\n")
  expect(readFileSync(join(checkout, "migration.sql"), "utf8")).toContain("CREATE TABLE directory")
  expect(readFileSync(join(checkout, "data.bin"))).toEqual(Buffer.from([0, 255, 2, 227]))
  expect(lstatSync(join(checkout, "note.txt")).mode & 0o111).toBe(0o111)
  expect(lstatSync(join(checkout, "shortcut")).isSymbolicLink()).toBe(true)
  expect(readlinkSync(join(checkout, "shortcut"))).toBe("note.txt")
  expect(readFileSync(join(checkout, "renamed with spaces.txt"), "utf8")).toBe("removed\n")
  expect(existsSync(join(checkout, "removed.txt"))).toBe(false)
  for (const excluded of ["generated.sqlite", ".stow", "local-only"]) expect(existsSync(join(checkout, excluded))).toBe(false)
})

function coldDownload(binding: WorkspaceRepositoryReceipt, first: Uint8Array, second: Uint8Array) {
  const fixture = JSON.stringify({
    binding, first: Buffer.from(first).toString("base64"), second: Buffer.from(second).toString("base64"),
  })
  const child = Bun.spawnSync([
    process.execPath, "run", "test:workers", "test/checkpoint-manager.test.ts", "-t", "cold interrupted publication",
    "--silent=false", "--reporter=verbose",
  ], {
    cwd: join(import.meta.dir, ".."), timeout: 75_000,
    env: { ...Bun.env, COLD_PATCH_FIXTURE: fixture },
  })
  const output = Bun.stripANSI(child.stdout.toString())
  const marker = "COLD_PATCH_RESULT="
  const reports = output.split("\n").filter(line => line.startsWith(marker))
  const [report] = reports
  if (child.exitCode !== 0 || reports.length !== 1 || !report) {
    throw new Error(`Cold publication failed: ${child.stderr}\n${output}`)
  }
  return JSON.parse(report.slice(marker.length)) as { status: ConversationTurnList["sourceRecovery"]; bytes: string }
}

it("recovers the first verified source after a cold interrupted publication and renders recovery status", async () => {
  const { workspace, checkout, workspaceRepository, base } = fixture()
  writeFileSync(join(workspace, "note.txt"), "verified first edit\n")
  const original = await invokeWorkspaceSourceCapture({ workspace, workspaceRepository }, command => command)
  const first = parseWorkspacePatch(original).revision
  git(workspace, "add", "-A")
  const independentlyComputedTree = git(workspace, "write-tree")
  expect(first.tree).toBe(independentlyComputedTree)

  writeFileSync(join(workspace, "note.txt"), "second edit\n")
  writeFileSync(join(workspace, "migration.sql"), "CREATE TABLE later(id INT);\n")
  writeFileSync(join(workspace, ".gitignore"), "*.sqlite\n")
  writeFileSync(join(workspace, "generated.sqlite"), "")
  truncateSync(join(workspace, "generated.sqlite"), 32 * 1024 * 1024)
  const second = await invokeWorkspaceSourceCapture({ workspace, workspaceRepository }, command => command)
  expect(Buffer.from(second)).not.toEqual(Buffer.from(original))
  expect(Buffer.from(second).toString()).toContain("migration.sql")
  expect(Buffer.from(second).toString()).not.toContain("generated.sqlite")

  const { status, bytes } = coldDownload(workspaceRepository, original, second)
  const downloaded = Buffer.from(bytes, "base64")
  expect(downloaded).toEqual(Buffer.from(original))

  const saved = join(directory(), "cold-source.patch")
  writeFileSync(saved, downloaded)
  const applied = applyPatch(saved, checkout)
  expect(applied.stderr.toString()).toBe("")
  expect(applied.exitCode).toBe(0)
  expect(git(checkout, "rev-parse", "HEAD")).toBe(base)
  expect(git(checkout, "write-tree")).toBe(first.tree)
  expect(readFileSync(join(checkout, "note.txt"), "utf8")).toBe("verified first edit\n")
  expect(existsSync(join(checkout, "migration.sql"))).toBe(false)
  expect(existsSync(join(checkout, "generated.sqlite"))).toBe(false)

  // As in ui-workspace.test.ts, tsconfig.ui.json checks the TSX component separately.
  const { WorkSourceRecovery } = await import("../web/workspace/work-panel" as string) as {
    WorkSourceRecovery: (props: { recovery: typeof status; token: string; conversation: string }) => React.ReactNode
  }
  const markup = renderToStaticMarkup(createElement(WorkSourceRecovery, {
    recovery: status,
    token: "synthetic-token",
    conversation: "C1:cold-applied",
  }))
  expect(markup).toContain(base)
  expect(markup).toContain("Download checkpoint source")
  expect(markup).toContain("Turn activity was recorded after this checkpoint.")
  expect(markup).toContain("Latest source capture")
}, 90_000)
