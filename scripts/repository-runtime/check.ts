import { strict as assert } from "node:assert"
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkout, digest, exportChange, git } from "../../integrations/harness/objective-git"
import { pilot } from "../../integrations/harness/objective-spec"
import { reviewBranches } from "../../integrations/harness/review"
import { patchGit } from "../../workspace-patch"
import { branchTargets } from "../../src/branch-grant"

// No runtime token, user-provided test code, or grant leaves the trusted fixture.
export interface ReviewPlan {
  tenantID: string
  agentID: string
  runID: string
  branch: string
  goal: string
  assignment: string
  criteria: string
}

// Only this independently selected order is covered by the byte check below.
// Changing the requested task cannot silently redefine the check's coverage.
const goal = digest("Change contract.json to mills.")
const criteria = digest(JSON.stringify(["objective-criteria-v1", "One dollar equals 1000 mills."]))

export function requireCoverage(plan: ReviewPlan) {
  assert.equal(plan.goal, goal, "Unsupported goal")
  assert.equal(plan.criteria, criteria, "Unsupported criteria")
}

export async function freezeChecker() {
  return digest(await readFile(import.meta.path))
}

async function regularFile(root: string, name: string) {
  const path = join(root, name)
  const info = await lstat(path)
  assert(info.isFile() && !(info.mode & 0o111) && info.size < 4096, "Unexpected file metadata")
  return readFile(path)
}

/** Snapshot both tracked files. A clean-looking diff can hide ignored files,
 * staged changes, chmod changes and skip-worktree or assume-unchanged flags. */
export async function capture(root: string, branch: string) {
  assert.equal(await git(root, "branch", "--show-current"), branch)
  assert.equal(await git(root, "rev-parse", "HEAD"), pilot.expectedBaseCommit)
  assert.deepEqual((await readdir(root)).sort(), [".git", "consumer.json", "contract.json"])
  assert.equal(await git(root, "ls-files", "-v"), "H consumer.json\nH contract.json")
  assert.equal(await git(root, "status", "--porcelain", "--untracked-files=all", "--ignored"), "M contract.json")
  assert.equal(await git(root, "diff", "--numstat"), "1\t1\tcontract.json")
  assert.equal(await git(root, "diff", "--summary"), "")
  const diff = await patchGit(root, ["diff", "--full-index", "--binary", "--no-ext-diff", "--no-textconv", "--"])
  const contract = digest(await regularFile(root, "contract.json"))
  const consumer = digest(await regularFile(root, "consumer.json"))
  const workspace = digest(JSON.stringify([pilot.expectedBaseCommit, branch, contract, consumer, digest(diff)]))
  return { diff, workspace, contract, consumer }
}

function scope(plan: ReviewPlan) {
  const { agentID, tenantID, runID } = plan
  const { repository, baseBranch, expectedBaseCommit } = pilot
  return { agentID, tenantID, runID, repository, baseBranch, expectedBaseCommit, slots: ["contract"] }
}

// Materialize the observed diff as a commit only in a separate reviewer copy.
async function materialize(scratch: string, source: string, plan: ReviewPlan, diff: Uint8Array<ArrayBuffer>) {
  const branch = (await branchTargets(scope(plan))).branches[0]
  assert.equal(branch?.selection.workingBranch, plan.branch)
  const root = join(scratch, "snapshot")
  await checkout(root, source, plan.branch)
  await patchGit(root, ["apply", "--index", "-"], { input: diff })
  await git(root, "commit", "-m", "Capture the observed single-slot diff")
  const patch = await exportChange(root, "contract", scratch)
  const manifest = join(scratch, "review.json")
  const offline = { ...scope(plan), tokenSHA256: "0".repeat(64), expiresAt: "2020-01-01T00:00:00.000Z" }
  await writeFile(manifest, JSON.stringify([offline]), { flag: "wx", mode: 0o600 })
  return { ...patch, manifest }
}

type Snapshot = Awaited<ReturnType<typeof capture>>
export async function inspectPatch(scratch: string, plan: ReviewPlan, initial: Snapshot, checker: string) {
  requireCoverage(plan)
  const source = join(scratch, "source")
  const patch = await materialize(scratch, source, plan, initial.diff)
  const sha = digest(await readFile(patch.file))
  const review = await reviewBranches(patch.manifest, source, ["contract=" + patch.file])
  try {
    assert.deepEqual(review.reviews, [{
      slot: "contract", base: pilot.expectedBaseCommit, commit: patch.commit, tree: patch.tree, paths: ["contract.json"],
    }])
    assert.equal(review.tree, patch.tree)
    const contract = await regularFile(review.root, "contract.json")
    assert.equal(digest(contract), initial.contract)
    assert.equal(digest(await regularFile(review.root, "consumer.json")), initial.consumer)
    // Single narrow criterion, determined outside the candidate repository.
    const pass = contract.toString() === '{"unit":"mill","scale":1000}\n'
    const current = await capture(join(scratch, "checkout"), plan.branch)
    const observed = digest(await readFile(patch.file))
    return {
      workspace: current.workspace, patch: observed, checker: await freezeChecker(),
      check: { assignment: plan.assignment, criteria, checker, workspace: initial.workspace, patch: sha, pass },
    }
  } finally {
    await rm(review.root, { recursive: true, force: true })
  }
}
