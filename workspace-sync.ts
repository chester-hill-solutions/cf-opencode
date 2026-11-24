import { chmod, mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { WorkspaceRepositoryReceipt } from "./src/workspace-repository"
import { WorkspaceRepositoryConflictError } from "./src/workspace-repository"
import type { WorkspaceSyncOutcome } from "./src/workspace-sync"

export interface SyncCommits { expected: string; target: string }
export type SyncGit = (args: string[], cwd: string) => Promise<string>

export async function withSyncBundle<T>(
  binding: WorkspaceRepositoryReceipt,
  target: string,
  fetchGit: SyncGit,
  apply: (bundle: string | null) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp("/tmp/aboiteau-sync-")
  try {
    const bare = join(directory, "remote.git")
    const bundle = join(directory, "remote.bundle")
    await fetchGit(["init", "--bare", "--template=", "--", bare], directory)
    const ref = "refs/heads/workspace-sync"
    await fetchGit(["-C", bare, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance",
      "--", binding.repository, `refs/heads/${binding.workingBranch}:${ref}`], bare)
    if (await fetchGit(["rev-parse", "--verify", `${ref}^{commit}`], bare) !== target) return apply(null)
    await fetchGit(["bundle", "create", bundle, ref], bare)
    await chmod(bundle, 0o644)
    await chmod(directory, 0o711)
    return await apply(bundle)
  } finally { await rm(directory, { recursive: true, force: true }) }
}

async function syncWorktreeIsClean(root: string, expected: string, git: (...args: string[]) => Promise<string>) {
  if (await git("ls-tree", expected, "--", ".stow")) return false
  // The platform-owned .stow directory lives alongside the checkout.
  const status = await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", "--", ".", ":(exclude,top).stow")
  return status === "" && !["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]
    .some(name => existsSync(join(root, ".git", name)))
}

export async function applyWorkspaceSync(run: SyncGit, root: string, commits: SyncCommits, bundle?: string): Promise<WorkspaceSyncOutcome> {
  const git = (...args: string[]) => run(["-C", root, ...args], root)
  if (await git("rev-parse", "HEAD") !== commits.expected) return "changed"
  if (!await syncWorktreeIsClean(root, commits.expected, git)) return "dirty"
  if (!bundle) return "current"
  await git("bundle", "unbundle", bundle)
  const ancestor = await git("merge-base", commits.expected, commits.target).catch(() => "")
  if (ancestor === commits.target) return "local-ahead"
  if (ancestor !== commits.expected) return "diverged"
  if (await git("ls-tree", commits.target, "--", ".stow")) throw new WorkspaceRepositoryConflictError()
  if (await git("rev-parse", "HEAD") !== commits.expected) return "changed"
  if (!await syncWorktreeIsClean(root, commits.expected, git)) return "dirty"
  await git("-c", "submodule.recurse=false", "merge", "--ff-only", "--no-edit", "--no-autostash",
    "--no-verify-signatures", "--no-overwrite-ignore", "--", commits.target)
  if (await git("rev-parse", "HEAD") !== commits.target) throw new WorkspaceRepositoryConflictError()
  return "synced"
}
