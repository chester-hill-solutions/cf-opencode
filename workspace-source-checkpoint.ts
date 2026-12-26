import { constants } from "node:fs"
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readWorkspaceCheckHead } from "./workspace-check-snapshot"
import { patchGit, readPatchBytes, verifyWorkspacePatchTree, WorkspacePatchSizeLimit, WorkspacePatchStale } from "./workspace-patch"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./src/workspace-repository"
import { parseWorkspacePatchRevision, WORKSPACE_PATCH_MAX_BYTES, workspacePatchHeader } from "./src/workspace-patch"
import { parseSourceRestore, SOURCE_PATCH_LIMIT, type SourceRestoreResult } from "./src/workspace-source-checkpoint"
import { reconcileGitOwnedEntries, WorkspaceCompositeError } from "./workspace-composite"

type Capture = { workspace: string; workspaceRepository: WorkspaceRepositoryReceipt }
export class WorkspaceSourceCaptureTimeout extends Error {}
const text = new TextDecoder()
const SOURCE_RESTORE_CONFLICT_EXIT = 2
const identity = {
  GIT_AUTHOR_NAME: "Aboiteau Source Checkpoint", GIT_COMMITTER_NAME: "Aboiteau Source Checkpoint",
  GIT_AUTHOR_EMAIL: "checkpoint@aboiteau.invalid", GIT_COMMITTER_EMAIL: "checkpoint@aboiteau.invalid",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
}

async function gitPath(root: string, path: string): Promise<string> {
  return text.decode(await patchGit(root, ["rev-parse", "--path-format=absolute", "--git-path", path])).replace(/\n$/, "")
}

async function copyLocalExcludes(root: string, gitDir: string): Promise<void> {
  const original = await gitPath(root, "info/exclude")
  const source = await open(original, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
  if (!source) return
  try {
    const stat = await source.stat()
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("The local Git exclude file could not be captured safely.")
    const buffer = Buffer.alloc(stat.size)
    const { bytesRead } = await source.read(buffer)
    await mkdir(join(gitDir, "info"), { recursive: true })
    await writeFile(join(gitDir, "info", "exclude"), buffer.subarray(0, bytesRead))
  } finally { await source.close() }
}

async function prepareIndex(scratch: string, root: string, head: string) {
  await patchGit(scratch, ["init", "--quiet", "--template=", `--object-format=${head.length === 64 ? "sha256" : "sha1"}`])
  const gitDir = join(scratch, ".git")
  await copyLocalExcludes(root, gitDir)
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: root,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(await gitPath(root, "objects")), GIT_ATTR_NOSYSTEM: "1", ...identity }
  await patchGit(root, ["read-tree", head], { env })
  await patchGit(root, ["add", "--all", "--", ".", ":(top,exclude).stow", ":(glob,exclude)**/node_modules/**"], { env })
  return env
}

/** Produce a verified Git patch without changing the live checkout, its index, or refs. */
export async function captureWorkspaceSource({ workspace, workspaceRepository }: Capture): Promise<Uint8Array<ArrayBuffer>> {
  const base = workspaceRepository.baseCommit
  const before = await readWorkspaceCheckHead(workspace, workspaceRepository, base)
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-source-"))
  try {
    const env = await prepareIndex(scratch, workspace, before.commit)
    const tree = text.decode(await patchGit(workspace, ["write-tree"], { env })).trim()
    const commit = tree === before.tree ? before.commit : text.decode(await patchGit(workspace,
      ["-c", "commit.gpgSign=false", "commit-tree", tree, "-p", before.commit, "-m", "Aboiteau source checkpoint"], { env })).trim()
    const revision = parseWorkspacePatchRevision(base, commit, tree)
    const diff = await patchGit(workspace, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color",
      "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--no-relative", "--submodule=short",
      base, tree, "--", ".", ":(top,exclude).stow"], { env, limit: WORKSPACE_PATCH_MAX_BYTES })
    await verifyWorkspacePatchTree(workspace, revision, diff)
    if ((await readWorkspaceCheckHead(workspace, workspaceRepository)).commit !== before.commit) throw new WorkspacePatchStale()
    const header = workspacePatchHeader(workspaceRepository.repository, revision, diff.byteLength)
    return new Uint8Array(await new Blob([header, diff]).arrayBuffer())
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function invokeWorkspaceSourceCapture(input: Capture, agentCommand: (argv: string[]) => string[]): Promise<Uint8Array<ArrayBuffer>> {
  const deadline = AbortSignal.timeout(28_000)
  const child = Bun.spawn(agentCommand([process.execPath, "--no-env-file", "--no-install", import.meta.path, "--agent-capture"]), {
    cwd: import.meta.dir, env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C" }, stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe", stderr: "ignore", detached: true, signal: deadline,
  })
  try {
    const bytes = await readPatchBytes(child.stdout, SOURCE_PATCH_LIMIT)
    const code = await child.exited
    if (code === 2) throw new WorkspacePatchStale()
    if (code === 3) throw new WorkspacePatchSizeLimit()
    if (code !== 0) throw new Error("Workspace source capture failed.")
    return bytes
  } catch (error) {
    if (deadline.aborted) throw new WorkspaceSourceCaptureTimeout()
    throw error
  } finally {
    try { process.kill(-child.pid, "SIGKILL") } catch { if (child.exitCode === null) child.kill("SIGKILL") }
    await child.exited
  }
}

/** Reconcile Git-owned entries after the Stow side of a restore, as the agent user. */
export async function invokeWorkspaceSourceRestore(input: { workspace: string }, patch: Uint8Array<ArrayBuffer>,
  agentCommand: (argv: string[]) => string[]): Promise<SourceRestoreResult> {
  const deadline = AbortSignal.timeout(28_000)
  const child = Bun.spawn(agentCommand([process.execPath, "--no-env-file", "--no-install", import.meta.path, "--agent-restore", input.workspace]), {
    cwd: import.meta.dir, env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C" }, stdin: new Blob([patch]),
    stdout: "pipe", stderr: "ignore", detached: true, signal: deadline,
  })
  try {
    const bytes = await readPatchBytes(child.stdout, 4096)
    const code = await child.exited
    if (code === SOURCE_RESTORE_CONFLICT_EXIT) throw new WorkspaceCompositeError("Workspace source restore conflicts with the checkout.")
    if (code !== 0) throw new Error("Workspace source restore failed.")
    return parseSourceRestore(JSON.parse(text.decode(bytes)))
  } catch (error) {
    if (deadline.aborted) throw new WorkspaceSourceCaptureTimeout()
    throw error
  } finally {
    try { process.kill(-child.pid, "SIGKILL") } catch { if (child.exitCode === null) child.kill("SIGKILL") }
    await child.exited
  }
}

if (import.meta.main && process.argv[2] === "--agent-capture") {
  try {
    const input = JSON.parse(text.decode(await readPatchBytes(Bun.stdin.stream(), 4096))) as Capture
    const workspaceRepository = parseWorkspaceRepositoryReceipt(input.workspaceRepository)
    await Bun.write(Bun.stdout, await captureWorkspaceSource({ workspace: input.workspace, workspaceRepository }))
  } catch (error) {
    process.exitCode = error instanceof WorkspacePatchStale ? 2 : error instanceof WorkspacePatchSizeLimit ? 3 : 1
  }
}

if (import.meta.main && process.argv[2] === "--agent-restore") {
  try {
    const workspace = process.argv[3]
    if (!workspace) throw new Error("A workspace is required.")
    const patch = await readPatchBytes(Bun.stdin.stream(), SOURCE_PATCH_LIMIT)
    await Bun.write(Bun.stdout, JSON.stringify(await reconcileGitOwnedEntries({ workspace, patch })))
  } catch (error) {
    process.exitCode = error instanceof WorkspaceCompositeError ? SOURCE_RESTORE_CONFLICT_EXIT : 1
  }
}
