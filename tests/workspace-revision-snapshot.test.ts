import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Buffer } from "node:buffer"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { buildWorkspaceRevisionSnapshot } from "../src/workspace-revision-snapshot"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function git(root: string, args: string[], input?: Uint8Array): Uint8Array {
  const result = spawnSync("git", ["-C", root, ...args], {
    input, encoding: "buffer", timeout: 10_000,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" },
  })
  if (result.status !== 0) throw new Error(`Git fixture command failed: ${args.join(" ")}`)
  return new Uint8Array(result.stdout)
}

function text(bytes: Uint8Array): string { return Buffer.from(bytes).toString("utf8").trim() }
function fixtureRepo(): { root: string; parentCommit: string } {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-workspace-revision-snapshot-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  git(root, ["init", "--quiet", "-b", "main"])
  git(root, ["config", "user.name", "Snapshot Fixture"])
  git(root, ["config", "user.email", "snapshot@example.invalid"])
  git(root, ["commit", "--quiet", "--allow-empty", "-m", "base"])
  return { root, parentCommit: text(git(root, ["rev-parse", "HEAD"])) }
}

function receipt(baseCommit: string): WorkspaceRepositoryReceipt {
  return { schemaVersion: 1, bindingID: "11111111-1111-4111-8111-111111111111", repository: "https://github.com/example/revision-snapshot",
    baseBranch: "main", workingBranch: "aboiteau/snapshot", status: "bound", baseCommit }
}

function file(path: string, data: string | ArrayLike<number>, mode = 0o644) {
  return { path, mode, data: typeof data === "string" ? new TextEncoder().encode(data) : Uint8Array.from(data) }
}

async function materializeGitTree(root: string, files: ReturnType<typeof file>[]): Promise<string> {
  for (const item of files) {
    const path = join(root, item.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, item.data)
    chmodSync(path, item.mode)
  }
  git(root, ["add", "--all"])
  return text(git(root, ["write-tree"]))
}

describe("portable Stow revision snapshot builder", () => {
  test("matches Git's sorted nested tree, modes, binary bytes, and child commit parent", async () => {
    const f = fixtureRepo()
    const files = [
      file("foo.bar", "prefix file\n"),
      file("foo/binary.bin", [0, 255, 10, 0, 42]),
      file("folder/z.sh", "#!/bin/sh\nexit 0\n", 0o755),
      file("folder/a.txt", "nested text\n"),
      file("README.md", "root file\n"),
      file("one.two", "another prefix\n"),
      file("one/child.txt", "nested prefix\n"),
    ]
    const revisionID = "22222222-2222-4222-8222-222222222222"
    const snapshot = await buildWorkspaceRevisionSnapshot(receipt(f.parentCommit), f.parentCommit, revisionID, files)
    const actualTree = await materializeGitTree(f.root, files)
    expect(snapshot.tree).toBe(actualTree)
    expect(snapshot.workspaceRepository).toEqual(receipt(f.parentCommit))
    expect(snapshot.commit).toMatch(/^[a-f0-9]{40}$/)

    for (const object of snapshot.objects) {
      const stored = text(git(f.root, ["hash-object", "-w", "-t", object.type, "--stdin"], Buffer.from(object.contentBase64, "base64")))
      expect(stored).toBe(object.oid)
    }
    git(f.root, ["update-ref", "refs/heads/derived", snapshot.commit])
    expect(text(git(f.root, ["rev-parse", "refs/heads/derived^{tree}"]))).toBe(actualTree)
    expect(text(git(f.root, ["rev-parse", "refs/heads/derived^"]))).toBe(f.parentCommit)
    const commitText = text(git(f.root, ["cat-file", "-p", snapshot.commit]))
    expect(commitText).toContain(`parent ${f.parentCommit}`)
    expect(commitText).toContain(`Workspace revision ${revisionID}`)
    git(f.root, ["fsck", "--no-reflogs"])

    const verified = await verifyWorkspaceCheckSnapshot(snapshot)
    expect(verified.files).toEqual([
      { path: "README.md", mode: "100644", contentBase64: Buffer.from("root file\n").toString("base64") },
      { path: "folder/a.txt", mode: "100644", contentBase64: Buffer.from("nested text\n").toString("base64") },
      { path: "folder/z.sh", mode: "100755", contentBase64: Buffer.from("#!/bin/sh\nexit 0\n").toString("base64") },
      { path: "foo.bar", mode: "100644", contentBase64: Buffer.from("prefix file\n").toString("base64") },
      { path: "foo/binary.bin", mode: "100644", contentBase64: "AP8KACo=" },
      { path: "one.two", mode: "100644", contentBase64: Buffer.from("another prefix\n").toString("base64") },
      { path: "one/child.txt", mode: "100644", contentBase64: Buffer.from("nested prefix\n").toString("base64") },
    ])
  })

  test("is deterministic for an immutable revision and supports SHA-256 object IDs", async () => {
    const parent = "a".repeat(64), binding = receipt(parent), files = [file("b.bin", [0, 255]), file("a.txt", "stable\n")]
    const input = { binding, parentCommit: parent, revisionID: "33333333-3333-4333-8333-333333333333", files }
    const first = await buildWorkspaceRevisionSnapshot(input.binding, input.parentCommit, input.revisionID, input.files)
    const second = await buildWorkspaceRevisionSnapshot(input.binding, input.parentCommit, input.revisionID, input.files)
    expect(second).toEqual(first)
    expect(first.commit).toMatch(/^[a-f0-9]{64}$/)
    expect(first.tree).toMatch(/^[a-f0-9]{64}$/)
    expect((await verifyWorkspaceCheckSnapshot(first)).files).toHaveLength(2)
  })

  test("allows an empty revision and emits a valid empty Git tree", async () => {
    const parent = "d".repeat(40)
    const snapshot = await buildWorkspaceRevisionSnapshot(receipt(parent), parent, "44444444-4444-4444-8444-444444444444", [])
    expect(snapshot.objects.map(object => object.type).sort()).toEqual(["commit", "tree"])
    expect((await verifyWorkspaceCheckSnapshot(snapshot)).files).toEqual([])
  })

  test.each(["../escape", "/absolute", "bad\\path", ".git/config", "Dir/.StOw/meta", ".ENV.local", "node_modules/a", "a:b", "bad\nname", "x".repeat(241), "bad\ud800name", "bad\udc00name"])("refuses unsafe or ambiguous path %s", async path => {
    const parent = "e".repeat(40)
    await expect(buildWorkspaceRevisionSnapshot(receipt(parent), parent, "55555555-5555-4555-8555-555555555555", [file(path, "x")] )).rejects.toThrow()
  })

  test("refuses case aliases and file/directory prefix collisions", async () => {
    const parent = "e".repeat(40), revisionID = "66666666-6666-4666-8666-666666666666", binding = receipt(parent)
    for (const files of [
      [file("Readme", "one"), file("README", "two")],
      [file("Dir/a.txt", "one"), file("dir/b.txt", "two")],
      [file("a", "one"), file("a/child.txt", "two")],
      [file("dir", "one"), file("dir/file", "two")],
    ]) await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, files)).rejects.toThrow()
  })

  test("refuses symlinks, unsupported metadata, overlimits, and invalid identities before building", async () => {
    const parent = "f".repeat(40), revisionID = "77777777-7777-4777-8777-777777777777", binding = receipt(parent)
    const unsupportedMetadata = { ...file("x", "x"), symlink: true }
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, [file("link", "target", 0o120000)])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, [unsupportedMetadata])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, [file("large.bin", new Uint8Array(256 * 1024 + 1))])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, Array.from({ length: 65 }, (_, index) => file(`f${index}`, "x")))).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, [file("large.bin", new Uint8Array(1024 * 1024)), file("extra.bin", [1])])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, revisionID, [file("wrong.data", "x", 0o600)])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, "a".repeat(64), revisionID, [])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, "A".repeat(40), revisionID, [])).rejects.toThrow()
    await expect(buildWorkspaceRevisionSnapshot(binding, parent, "not-a-uuid", [])).rejects.toThrow()
  })
})
