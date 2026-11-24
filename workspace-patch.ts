import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readWorkspaceCheckHead } from "./workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./src/workspace-repository"
import { parseWorkspacePatchRevision, WORKSPACE_PATCH_MAX_BYTES, type WorkspacePatchRevision } from "./src/workspace-patch"

const gitEnvironment = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null",
}
type PatchExport = { workspace: string; workspaceRepository: WorkspaceRepositoryReceipt; revision: WorkspacePatchRevision }

export class WorkspacePatchStale extends Error {}
export class WorkspacePatchSizeLimit extends Error {}

export async function readPatchBytes(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > limit) throw new WorkspacePatchSizeLimit("The patch exceeds the size limit.")
    parts.push(chunk)
  }
  return new Uint8Array(Buffer.concat(parts, size))
}

export async function patchGit(root: string, args: string[], options: {
  input?: Uint8Array<ArrayBuffer>; env?: Record<string, string>; limit?: number
} = {}): Promise<Uint8Array<ArrayBuffer>> {
  const child = Bun.spawn([
    "git", "--no-pager", "--no-optional-locks", "-C", root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "apply.ignoreWhitespace=false", ...args,
  ], {
    cwd: root, env: { ...gitEnvironment, ...options.env }, stdin: options.input ? new Blob([options.input]) : "ignore",
    stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(8_000),
  })
  try {
    const output = await readPatchBytes(child.stdout, options.limit ?? 16_384)
    if (await child.exited !== 0) throw new Error(`Git ${args[0]} failed.`)
    return output
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
  }
}

/** Use an isolated index and object directory even when applying a binary delta. */
export async function verifyWorkspacePatchTree(root: string, revision: WorkspacePatchRevision, diff: Uint8Array<ArrayBuffer>): Promise<void> {
  const objectsPath = await patchGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])
  const alternate = new TextDecoder().decode(objectsPath).replace(/\n$/, "")
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-patch-"))
  const objects = join(scratch, "objects")
  const env = { GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(alternate) }
  try {
    await mkdir(objects)
    await patchGit(root, ["read-tree", revision.base], { env })
    if (diff.byteLength) await patchGit(root, ["apply", "--cached", "--whitespace=nowarn", "-"], { env, input: diff })
    const tree = new TextDecoder().decode(await patchGit(root, ["write-tree"], { env })).trim()
    if (tree !== revision.tree) throw new Error("The patch does not reproduce the reviewed Git tree.")
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function assertReviewedHead(root: string, binding: WorkspaceRepositoryReceipt, revision: WorkspacePatchRevision) {
  const head = await readWorkspaceCheckHead(root, binding)
  if (binding.baseCommit !== revision.base || head.commit !== revision.commit || head.tree !== revision.tree) throw new WorkspacePatchStale()
}

export async function readWorkspacePatch(input: PatchExport): Promise<Uint8Array<ArrayBuffer>> {
  const { workspace, workspaceRepository, revision } = input
  await assertReviewedHead(workspace, workspaceRepository, revision)
  const diff = await patchGit(workspace, [
    "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
    "--src-prefix=a/", "--dst-prefix=b/", "--no-relative", "--ignore-submodules=none", "--submodule=short",
    revision.base, revision.commit, "--",
  ], { limit: WORKSPACE_PATCH_MAX_BYTES })
  await verifyWorkspacePatchTree(workspace, revision, diff)
  await assertReviewedHead(workspace, workspaceRepository, revision)
  return diff
}

export async function invokeWorkspacePatch(input: PatchExport, agentCommand: (argv: string[]) => string[]): Promise<Uint8Array<ArrayBuffer>> {
  const child = Bun.spawn(agentCommand([process.execPath, import.meta.path, "--agent-read"]), {
    cwd: import.meta.dir, env: gitEnvironment, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "ignore",
    detached: true, signal: AbortSignal.timeout(28_000),
  })
  try {
    const diff = await readPatchBytes(child.stdout, WORKSPACE_PATCH_MAX_BYTES)
    const exit = await child.exited
    if (exit === 2) throw new WorkspacePatchStale()
    if (exit === 3) throw new WorkspacePatchSizeLimit()
    if (exit !== 0) throw new Error("Workspace patch export failed.")
    return diff
  } finally {
    try { process.kill(-child.pid, "SIGKILL") } catch { if (child.exitCode === null) child.kill("SIGKILL") }
    await child.exited
  }
}

if (import.meta.main && process.argv[2] === "--agent-read") {
  try {
    const input = JSON.parse(new TextDecoder().decode(await readPatchBytes(Bun.stdin.stream(), 4096))) as PatchExport
    const { base, commit, tree } = input.revision
    const diff = await readWorkspacePatch({
      workspace: input.workspace, workspaceRepository: parseWorkspaceRepositoryReceipt(input.workspaceRepository),
      revision: parseWorkspacePatchRevision(base, commit, tree),
    })
    await Bun.write(Bun.stdout, diff)
  } catch (error) {
    process.exitCode = error instanceof WorkspacePatchStale ? 2 : error instanceof WorkspacePatchSizeLimit ? 3 : 1
  }
}
