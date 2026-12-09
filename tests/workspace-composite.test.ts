import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reconcileGitOwnedEntries, splitWorkspaceEntries, workspaceEntryOwner, WorkspaceCompositeError } from "../workspace-composite"
import { workspacePatchHeader } from "../src/workspace-patch"
import { invokeWorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import { stageWorkspace } from "../runtime/check/bootstrap"
import { invokeWorkspaceSourceRestore } from "../workspace-source-checkpoint"

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const gitEnv = {
  ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Composite Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Composite Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
}

function git(cwd: string, args: string[]): Uint8Array {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  if (result.exitCode !== 0) throw new Error("Git fixture failed: " + result.stderr.toString().slice(0, 500))
  return result.stdout
}

function gitText(cwd: string, args: string[]): string { return new TextDecoder().decode(git(cwd, args)).trim() }

function temporary(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function indexDigest(root: string): string {
  return createHash("sha256").update(readFileSync(join(root, ".git", "index"))).digest("hex")
}

type StowModule = {
  createWorkspace(api: StowAPI, files: Array<{ path: string; data: Uint8Array; executable: boolean }>, candidateRevisionID: string): Promise<{ status: string; revisionID: string }>
  readWorkspaceHead(api: StowAPI): Promise<{ revisionID: string }>
  readWorkspaceRevision(api: StowAPI, revisionID: string): Promise<{ revisionID: string; parentRevision: string | null; files: Array<{ path: string; mode: number; data: Uint8Array }> }>
}
type StowAPI = {
  create(): Promise<void>
  get(key: string): Promise<{ data: Uint8Array; etag: string }>
  put(key: string, value: Uint8Array, options: { ifNoneMatch?: string; ifMatch?: string }): Promise<void>
}
const loadStow = new Function("path", "return import(path)") as (path: string) => Promise<StowModule>
const stow = await loadStow(new URL("../bench/hybrid/storage/workspace.mjs", import.meta.url).href)

function memoryApi(): StowAPI {
  const objects = new Map<string, Uint8Array>()
  return {
    create: async () => {},
    get: async key => {
      const data = objects.get(key)
      if (!data) throw Object.assign(new Error("missing"), { status: 404 })
      return { data: new Uint8Array(data), etag: createHash("sha256").update(data).digest("hex") }
    },
    put: async (key, data, options) => {
      const current = objects.get(key)
      if ((options.ifNoneMatch === "*" && current) || (options.ifMatch && (!current || createHash("sha256").update(current).digest("hex") !== options.ifMatch))) {
        throw Object.assign(new Error("precondition"), { code: "precondition_failed" })
      }
      objects.set(key, new Uint8Array(data))
    },
  }
}

type TreeEntry = { path: string; mode: number; data: Uint8Array }

/** Read HEAD exactly as Git reports it, bytes included, without touching the index. */
function headEntries(root: string): TreeEntry[] {
  const listing = git(root, ["ls-tree", "-r", "-z", "HEAD"])
  const entries: TreeEntry[] = []
  let offset = 0
  while (offset < listing.length) {
    const end = listing.indexOf(0, offset)
    if (end < 0) throw new Error("truncated ls-tree")
    const record = listing.subarray(offset, end)
    const tab = record.indexOf(9)
    const [mode = "", , oid = ""] = new TextDecoder().decode(record.subarray(0, tab)).split(" ")
    const path = new TextDecoder().decode(record.subarray(tab + 1))
    entries.push({ path, mode: Number.parseInt(mode, 8), data: new Uint8Array(git(root, ["cat-file", "blob", oid])) })
    offset = end + 1
  }
  return entries
}

function sourcePatch(root: string, base: string, commit: string): Uint8Array<ArrayBuffer> {
  const tree = gitText(root, ["rev-parse", commit + "^{tree}"])
  const header = new TextEncoder().encode(workspacePatchHeader("https://github.com/example/composite", { base, commit, tree }))
  const diff = git(root, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
    "--src-prefix=a/", "--dst-prefix=b/", "--no-relative", "--ignore-submodules=none", "--submodule=short", base, commit, "--"])
  const patch = new Uint8Array(new ArrayBuffer(header.byteLength + diff.byteLength))
  patch.set(header, 0)
  patch.set(diff, header.byteLength)
  return patch
}

/** Lay down the Stow regular-file subset only: the Stow side of the composite. */
function restoreStowSide(checkout: string, revisionID: string, api: StowAPI): Promise<{ files: string[] }> {
  return (async () => {
    const revision = await stow.readWorkspaceRevision(api, revisionID)
    for (const name of readdirSync(checkout)) {
      if (name === ".git") continue
      rmSync(join(checkout, name), { recursive: true, force: true })
    }
    for (const file of revision.files) {
      const absolute = join(checkout, file.path)
      mkdirSync(join(absolute, ".."), { recursive: true })
      writeFileSync(absolute, file.data, { mode: file.mode })
      chmodSync(absolute, file.mode)
    }
    return { files: revision.files.map(file => file.path) }
  })()
}

function symlinkPaths(root: string): string[] {
  const found: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) found.push(path.slice(root.length + 1))
      else if (entry.isDirectory()) walk(path)
    }
  }
  walk(root)
  return found.sort()
}

function fixture(): { repo: string; base: string; commit: string; patch: Uint8Array<ArrayBuffer> } {
  const repo = temporary("aboiteau-composite-repo-")
  git(repo, ["init", "-q", "-b", "main"])
  mkdirSync(join(repo, "src"), { recursive: true })
  writeFileSync(join(repo, "note.txt"), "base note\n")
  writeFileSync(join(repo, "bin.dat"), Uint8Array.of(0, 255, 1, 13, 10))
  writeFileSync(join(repo, "del.txt"), "delete me\n")
  symlinkSync("del.txt", join(repo, "gone"))
  symlinkSync("note.txt", join(repo, "kept"))
  git(repo, ["add", "-A"])
  git(repo, ["commit", "-qm", "base"])
  const base = gitText(repo, ["rev-parse", "HEAD"])

  writeFileSync(join(repo, "src", "note.txt"), "changed note\n")
  writeFileSync(join(repo, "bin.dat"), Uint8Array.of(0, 255, 2, 13, 10))
  chmodSync(join(repo, "bin.dat"), 0o755)
  rmSync(join(repo, "del.txt"))
  unlinkSync(join(repo, "gone"))
  unlinkSync(join(repo, "kept"))
  symlinkSync("src/note.txt", join(repo, "kept"))
  symlinkSync("src/note.txt", join(repo, "shortcut"))
  git(repo, ["add", "-A"])
  git(repo, ["commit", "-qm", "composite"])
  const commit = gitText(repo, ["rev-parse", "HEAD"])
  return { repo, base, commit, patch: sourcePatch(repo, base, commit) }
}

describe("Git-owned entries in the composite workspace checkpoint", () => {
  test("classifies entries and keeps Stow regular-files-only", () => {
    expect(workspaceEntryOwner(0o644)).toBe("stow")
    expect(workspaceEntryOwner(0o755)).toBe("stow")
    expect(workspaceEntryOwner(0o120000)).toBe("git")
    expect(() => workspaceEntryOwner(0o160000)).toThrow(WorkspaceCompositeError)
    expect(splitWorkspaceEntries([{ path: "a", mode: 0o644 }, { path: "b", mode: 0o120000 }, { path: "c", mode: 0o755 }]))
      .toEqual({ stow: [{ path: "a", mode: 0o644 }, { path: "c", mode: 0o755 }], git: [{ path: "b", mode: 0o120000 }] })
  })

  test("save then restore twice preserves a relative symlink, executable mode, binary bytes and a deletion", async () => {
    const { repo, base, commit, patch } = fixture()
    expect(gitText(repo, ["rev-parse", "HEAD"])).toBe(commit)
    const api = memoryApi()

    // Save: Git captures the full tree; Stow receives only the regular-file subset.
    const entries = headEntries(repo)
    const split = splitWorkspaceEntries(entries)
    expect(split.git.map(entry => entry.path).sort()).toEqual(["kept", "shortcut"])
    const created = await stow.createWorkspace(api, split.stow.map(entry => ({ path: entry.path, data: entry.data, executable: (entry.mode & 0o777) === 0o755 })), randomUUID())
    expect(created.status).toBe("committed")
    const saved = await stow.readWorkspaceRevision(api, created.revisionID)
    expect(saved.files.map(file => file.path).sort()).toEqual(["bin.dat", "note.txt", "src/note.txt"])
    expect(saved.files.every(file => file.mode === 0o644 || file.mode === 0o755)).toBe(true)

    for (let round = 0; round < 2; round++) {
      const checkout = join(temporary("aboiteau-composite-restore-"), "workspace")
      cpSync(repo, checkout, { recursive: true })
      git(checkout, ["reset", "-q", "--hard", commit])
      const headBefore = gitText(checkout, ["rev-parse", "HEAD"])
      const indexBefore = indexDigest(checkout)

      // Restore: Stow regular files first. It cannot carry the symlinks.
      const stowed = await restoreStowSide(checkout, created.revisionID, api)
      expect(stowed.files).not.toContain("shortcut")
      expect(symlinkPaths(checkout)).toEqual([])

      // Then the Git source checkpoint reconciles its own entries.
      const result = await reconcileGitOwnedEntries({ workspace: checkout, patch })
      expect(result).toEqual({ status: "reconciled", created: 2, updated: 0, removed: 0, unchanged: 0 })
      expect(symlinkPaths(checkout)).toEqual(["kept", "shortcut"])
      expect(readlinkSync(join(checkout, "kept"))).toBe("src/note.txt")
      expect(readlinkSync(join(checkout, "shortcut"))).toBe("src/note.txt")
      expect(lstatSync(join(checkout, "shortcut")).isSymbolicLink()).toBe(true)
      expect(statSync(join(checkout, "bin.dat")).mode & 0o777).toBe(0o755)
      expect([...readFileSync(join(checkout, "bin.dat"))]).toEqual([0, 255, 2, 13, 10])
      expect(readFileSync(join(checkout, "note.txt"), "utf8")).toBe("base note\n")
      expect(existsSync(join(checkout, "del.txt"))).toBe(false)
      expect(existsSync(join(checkout, "gone"))).toBe(false)
      expect(indexDigest(checkout)).toBe(indexBefore)
      expect(gitText(checkout, ["rev-parse", "HEAD"])).toBe(headBefore)
      // git status may refresh the index stat cache, so it runs after the digest check.
      expect(gitText(checkout, ["status", "--porcelain", "--untracked-files=all"])).toBe("")

      // Saving again sees the same tree; nothing was copied over a newer head.
      const again = sourcePatch(checkout, base, headBefore)
      expect(Buffer.from(again).equals(Buffer.from(patch))).toBe(true)

      if (round === 0) {
        const repository = "https://github.com/example/composite"
        const workingBranch = "aboiteau/composite"
        git(checkout, ["remote", "add", "origin", repository])
        git(checkout, ["switch", "-qc", workingBranch])
        const workspaceRepository = { schemaVersion: 1 as const, bindingID: randomUUID(), repository,
          baseBranch: "main", workingBranch, status: "bound" as const, baseCommit: base }
        const snapshot = await invokeWorkspaceCheckSnapshot({ mode: "snapshot", workspace: checkout, workspaceRepository, commit }, args => args)
        if (!("canonicalJSON" in snapshot)) throw new Error("Missing verified composite snapshot")
        expect(snapshot).toMatchObject({ commit, tree: gitText(checkout, ["rev-parse", "HEAD^{tree}"]) })
        const runner = temporary("aboiteau-composite-runner-")
        const argv = await stageWorkspace(runner, { snapshot: JSON.parse(snapshot.canonicalJSON), argv: ["/bin/cat", "shortcut"] })
        const check = Bun.spawnSync(argv, { cwd: runner, stdout: "pipe", stderr: "pipe" })
        expect(check.exitCode).toBe(0)
        expect(check.stdout.toString()).toBe("changed note\n")
        expect(readlinkSync(join(runner, "shortcut"))).toBe("src/note.txt")
        expect([...readFileSync(join(runner, "bin.dat"))]).toEqual([0, 255, 2, 13, 10])
        expect(statSync(join(runner, "bin.dat")).mode & 0o777).toBe(0o755)
        expect(existsSync(join(runner, "del.txt"))).toBe(false)
      }
    }
  })

  test("updates a retargeted link, removes a deleted one and is idempotent", async () => {
    const { repo, commit, patch } = fixture()
    const checkout = join(temporary("aboiteau-composite-reconcile-"), "workspace")
    cpSync(repo, checkout, { recursive: true })
    git(checkout, ["reset", "-q", "--hard", commit])
    // Leftovers from an older Stow archive: the base links still exist on disk.
    unlinkSync(join(checkout, "kept"))
    symlinkSync("note.txt", join(checkout, "kept"))
    symlinkSync("del.txt", join(checkout, "gone"))
    expect(await reconcileGitOwnedEntries({ workspace: checkout, patch }))
      .toEqual({ status: "reconciled", created: 0, updated: 1, removed: 1, unchanged: 1 })
    expect(readlinkSync(join(checkout, "kept"))).toBe("src/note.txt")
    expect(existsSync(join(checkout, "gone"))).toBe(false)
    expect(readlinkSync(join(checkout, "shortcut"))).toBe("src/note.txt")
    expect(await reconcileGitOwnedEntries({ workspace: checkout, patch }))
      .toEqual({ status: "reconciled", created: 0, updated: 0, removed: 0, unchanged: 2 })
  })

  test("skips a checkout whose head is not the checkpointed commit and reports both commits", async () => {
    const { repo, base, commit, patch } = fixture()
    const checkout = join(temporary("aboiteau-composite-stale-"), "workspace")
    cpSync(repo, checkout, { recursive: true })
    git(checkout, ["reset", "-q", "--hard", base])
    const result = await reconcileGitOwnedEntries({ workspace: checkout, patch })
    expect(result).toEqual({
      status: "skipped", reason: "head_mismatch", base: commit, head: base,
      created: 0, updated: 0, removed: 0, unchanged: 0,
    })
    expect(readlinkSync(join(checkout, "kept"))).toBe("note.txt")
    expect(existsSync(join(checkout, "shortcut"))).toBe(false)
  })

  test("names the tree check when the checkpoint commit exists but its tree does not", async () => {
    const { repo, base, commit } = fixture()
    const checkout = join(temporary("aboiteau-composite-tree-"), "workspace")
    cpSync(repo, checkout, { recursive: true })
    git(checkout, ["reset", "-q", "--hard", commit])
    const patch = new Uint8Array(new TextEncoder().encode(
      workspacePatchHeader("https://github.com/example/composite", { base, commit, tree: "0".repeat(40) }),
    ))
    expect(await reconcileGitOwnedEntries({ workspace: checkout, patch })).toEqual({
      status: "skipped", reason: "head_mismatch", base: commit, head: commit, code: "tree_mismatch",
      created: 0, updated: 0, removed: 0, unchanged: 0,
    })
  })

  test("refuses to convert a regular file and writes nothing when any entry conflicts", async () => {
    const { repo, commit, patch } = fixture()
    const checkout = join(temporary("aboiteau-composite-conflict-"), "workspace")
    cpSync(repo, checkout, { recursive: true })
    git(checkout, ["reset", "-q", "--hard", commit])
    rmSync(join(checkout, "kept"))
    rmSync(join(checkout, "shortcut"))
    writeFileSync(join(checkout, "shortcut"), "not a link\n")
    await expect(reconcileGitOwnedEntries({ workspace: checkout, patch })).rejects.toThrow("refusing to convert")
    await expect(invokeWorkspaceSourceRestore({ workspace: checkout }, patch, args => args)).rejects.toBeInstanceOf(WorkspaceCompositeError)
    expect(readFileSync(join(checkout, "shortcut"), "utf8")).toBe("not a link\n")
    // The plan was validated before writing, so the earlier entry was not created.
    expect(existsSync(join(checkout, "kept"))).toBe(false)
  })

  test("refuses a Git-owned link that resolves outside the workspace before writing", async () => {
    const repo = temporary("aboiteau-composite-escape-")
    git(repo, ["init", "-q", "-b", "main"])
    writeFileSync(join(repo, "note.txt"), "note\n")
    symlinkSync("../outside", join(repo, "escape"))
    git(repo, ["add", "-A"])
    git(repo, ["commit", "-qm", "escape"])
    const commit = gitText(repo, ["rev-parse", "HEAD"])
    const patch = sourcePatch(repo, commit, commit)
    rmSync(join(repo, "escape"))
    await expect(reconcileGitOwnedEntries({ workspace: repo, patch })).rejects.toThrow("escapes the workspace")
    expect(existsSync(join(repo, "escape"))).toBe(false)
  })
})
