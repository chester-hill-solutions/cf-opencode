import { afterEach, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureWorkspaceSource } from "../workspace-source-checkpoint"
import { patchGit } from "../workspace-patch"
import { parseWorkspacePatch, workspacePatchHeader } from "../src/workspace-patch"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { sourceCheckpointSHA256 } from "../src/workspace-source-checkpoint"
import {
  describeRepositorySource, repositorySourceWorkspaceDigest,
} from "../src/provider-channel/repository-source-snapshot"

const scratch: string[] = []
const repository = "https://github.com/example/source-snapshot"
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }) })

function directory() {
  const path = mkdtempSync(join(tmpdir(), "aboiteau-source-snapshot-"))
  scratch.push(path)
  return path
}

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", root, "-c", "user.name=Source Test", "-c", "user.email=source@example.invalid", ...args])
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function fixture() {
  const workspace = directory(), checkout = directory()
  git(workspace, "init", "-b", "main")
  git(workspace, "remote", "add", "origin", repository)
  writeFileSync(join(workspace, "contract.json"), '{"unit":"cent","scale":100}\n')
  writeFileSync(join(workspace, "consumer.json"), '{"prefix":"$","divisor":100,"places":2}\n')
  git(workspace, "add", ".")
  git(workspace, "commit", "-m", "base")
  const base = git(workspace, "rev-parse", "HEAD")
  git(checkout, "clone", "--no-local", "--branch", "main", workspace, ".")
  git(workspace, "switch", "-c", "task/source")
  const workspaceRepository: WorkspaceRepositoryReceipt = parseWorkspaceRepositoryReceipt({
    schemaVersion: 1, bindingID: crypto.randomUUID(), repository, status: "bound", baseCommit: base,
    baseBranch: "main", workingBranch: "task/source",
  })
  return { workspace, checkout, workspaceRepository, base }
}

it("captures the exact uncommitted source, reproduces its verified tree on a clean base, and binds the digest", async () => {
  const { workspace, checkout, workspaceRepository, base } = fixture()
  writeFileSync(join(workspace, "contract.json"), '{"unit":"mill","scale":1000}\n')
  writeFileSync(join(workspace, "consumer.json"), '{"prefix":"USD ","divisor":1000,"places":3}\n')
  const indexBefore = readFileSync(join(workspace, ".git", "index"))

  const bytes = await captureWorkspaceSource({ workspace, workspaceRepository })
  expect(bytes.byteLength).toBeGreaterThan(0)
  expect(git(workspace, "rev-parse", "HEAD")).toBe(base)
  expect(readFileSync(join(workspace, ".git", "index"))).toEqual(indexBefore)
  const { revision, diff } = parseWorkspacePatch(bytes, repository)
  expect(revision.base).toBe(base)
  expect(revision.commit).not.toBe(base)
  expect(revision.tree).not.toBe(base)

  const patchSHA = await sourceCheckpointSHA256(bytes)
  const input = {
    approvalSHA256: "a".repeat(64), assignment: "b".repeat(64), bindingSHA256: "c".repeat(64), criteria: "d".repeat(64),
    objectiveID: "f8a4c5e0-3a5f-4e17-9f8b-0d1e2f3a4b5c", objectiveRevision: 2, turnID: "turn_source_snapshot", binding: workspaceRepository,
  }
  const snapshot = await describeRepositorySource(input, bytes, patchSHA)
  expect(snapshot).toMatchObject({ repository, branch: "task/source", base, commit: revision.commit, tree: revision.tree, patch: patchSHA, bytes: bytes.byteLength })
  expect(snapshot.workspace).toBe(await repositorySourceWorkspaceDigest(snapshot))

  expect(diff.byteLength).toBeGreaterThan(0)
  await patchGit(checkout, ["apply", "--index", "--whitespace=nowarn", "-"], { input: diff })
  expect(git(checkout, "write-tree")).toBe(snapshot.tree)
  expect(git(checkout, "rev-parse", "HEAD")).toBe(base)
  expect(readFileSync(join(checkout, "contract.json"), "utf8")).toBe('{"unit":"mill","scale":1000}\n')
  expect(readFileSync(join(checkout, "consumer.json"), "utf8")).toBe('{"prefix":"USD ","divisor":1000,"places":3}\n')

  expect(await repositorySourceWorkspaceDigest({ ...snapshot, branch: "task/other" })).not.toBe(snapshot.workspace)
  expect(await repositorySourceWorkspaceDigest({ ...snapshot, tree: "0".repeat(40) })).not.toBe(snapshot.workspace)
  const stale = { ...input, binding: { ...workspaceRepository, baseCommit: "f".repeat(40) } }
  await expect(describeRepositorySource(stale, bytes, patchSHA)).rejects.toThrow()
  const truncated = bytes.slice(0, -1)
  await expect(describeRepositorySource(input, truncated, await sourceCheckpointSHA256(truncated))).rejects.toThrow()
  const legacy = new Uint8Array(await new Blob([workspacePatchHeader(repository, revision), diff]).arrayBuffer())
  expect(parseWorkspacePatch(legacy, repository).revision).toEqual(revision)
  await expect(describeRepositorySource(input, legacy, await sourceCheckpointSHA256(legacy))).rejects.toThrow()
  await expect(describeRepositorySource(input, bytes, "0".repeat(64))).rejects.toThrow()
})
