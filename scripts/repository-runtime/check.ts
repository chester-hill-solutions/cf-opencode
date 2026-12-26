import type { TrustedVerifierIdentity } from "../../bench/hybrid/authority/reader"
import { generateKeyPairSync, sign } from "node:crypto"
import { strict as assert } from "node:assert"
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { digest, git } from "../../integrations/harness/objective-git"
import { pilot } from "../../integrations/harness/objective-spec"
import { reviewBranches } from "../../integrations/harness/review"
import { patchGit, verifyWorkspacePatchTree } from "../../workspace-patch"
import { captureWorkspaceSource } from "../../workspace-source-checkpoint"
import { branchTargets } from "../../src/branch-grant"
import { parseWorkspacePatch } from "../../src/workspace-patch"
import { sourceCheckpointSHA256 } from "../../src/workspace-source-checkpoint"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import {
  describeRepositorySource, repositorySourceWorkspaceDigest, type RepositorySourceSnapshot,
} from "../../src/provider-channel/repository-source-snapshot"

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

/** The original approved binding and turn this source capture belongs to. */
export interface SourceReviewPlan extends ReviewPlan {
  turnID: string
  repository: WorkspaceRepositoryReceipt
  objectiveRevision: number
  approvalSHA256: string
  /** Verified Conversation identity established by the controller. */
  key: string
  ownerHash: string
}

/** Bytes recovered from the Conversation retention boundary, never a caller's claim. */
export interface RetainedSourceEvidence {
  snapshot: RepositorySourceSnapshot
  patch: Uint8Array<ArrayBuffer>
  historical: boolean
}

export interface PatchInspection {
  scratch: string
  plan: SourceReviewPlan
  initial: Snapshot
  captured: Uint8Array<ArrayBuffer>
  evidence: RetainedSourceEvidence
  checker: string
}

export interface CheckerInspection extends Omit<PatchInspection, "checker"> {
  completed: boolean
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

export type Snapshot = Awaited<ReturnType<typeof capture>>

function scope(plan: ReviewPlan) {
  const { agentID, tenantID, runID } = plan
  const { repository, baseBranch, expectedBaseCommit } = pilot
  return { agentID, tenantID, runID, repository, baseBranch, expectedBaseCommit, slots: ["contract"] }
}

async function assertPlanScope(plan: ReviewPlan) {
  const branch = (await branchTargets(scope(plan))).branches[0]
  assert.equal(branch?.selection.workingBranch, plan.branch)
}

function offlineManifest(plan: ReviewPlan) {
  return [{ ...scope(plan), tokenSHA256: "0".repeat(64), expiresAt: "2020-01-01T00:00:00.000Z" }]
}

/** Recheck the recovered capture against the original approved turn and clean Git base. */
export async function verifyRetainedSource(
  scratch: string, plan: SourceReviewPlan, captured: Uint8Array<ArrayBuffer>, evidence: RetainedSourceEvidence,
) {
  requireCoverage(plan)
  assert.equal(evidence.historical, false, "Retained source is historical")
  assert(Buffer.from(evidence.patch).equals(Buffer.from(captured)), "Recovered source differs from the capture")
  const { snapshot, patch } = evidence
  const binding = parseWorkspaceRepositoryReceipt(plan.repository)
  assert.equal(snapshot.bindingSHA256, digest(JSON.stringify(binding)), "Retained source binding digest changed")
  assert.equal(snapshot.assignment, plan.assignment, "Retained source assignment changed")
  assert.equal(snapshot.criteria, plan.criteria, "Retained source criteria changed")
  assert.equal(snapshot.objectiveID, plan.runID, "Retained source objective changed")
  assert.equal(snapshot.objectiveRevision, plan.objectiveRevision, "Retained source revision changed")
  assert.equal(snapshot.turnID, plan.turnID, "Retained source turn changed")
  assert.equal(snapshot.approvalSHA256, plan.approvalSHA256, "Retained source approval changed")
  assert.equal(snapshot.schemaVersion, 1, "Retained source schema changed")
  assert.equal(binding.baseBranch, pilot.baseBranch, "Retained source base branch changed")
  assert.equal(binding.expectedBaseCommit, pilot.expectedBaseCommit, "Retained source expected base changed")
  assert.equal(snapshot.repository, binding.repository, "Retained source repository changed")
  assert.equal(snapshot.repository, pilot.repository)
  assert.equal(snapshot.branch, plan.branch, "Retained source branch changed")
  assert.equal(snapshot.branch, binding.workingBranch)
  const patchSHA = digest(patch)
  assert.equal(snapshot.patch, patchSHA, "Retained source digest changed")
  assert.equal(snapshot.bytes, patch.byteLength, "Retained source length changed")
  const { revision, diff } = parseWorkspacePatch(patch, binding.repository, { requireDiffBytes: true })
  assert.equal(revision.base, pilot.expectedBaseCommit, "Retained source has an unexpected base")
  assert.equal(revision.base, binding.baseCommit)
  assert.equal(snapshot.base, revision.base)
  assert.equal(snapshot.commit, revision.commit)
  assert.equal(snapshot.tree, revision.tree)
  const expected = await describeRepositorySource({
    approvalSHA256: snapshot.approvalSHA256, assignment: snapshot.assignment, bindingSHA256: snapshot.bindingSHA256,
    criteria: snapshot.criteria, objectiveID: snapshot.objectiveID, objectiveRevision: snapshot.objectiveRevision,
    turnID: snapshot.turnID, binding,
  }, patch, patchSHA)
  assert.deepEqual(snapshot, expected, "Retained source snapshot changed")
  assert.equal(snapshot.workspace, await repositorySourceWorkspaceDigest(snapshot), "Retained source workspace digest changed")
  const source = join(scratch, "source")
  assert.equal(await git(source, "rev-parse", "HEAD"), pilot.expectedBaseCommit, "Clean base changed")
  assert.equal(await git(source, "status", "--porcelain"), "", "Clean base is not clean")
  await verifyWorkspacePatchTree(source, revision, diff)
  return { revision, patchSHA, binding }
}

async function currentWorkspace(scratch: string, binding: WorkspaceRepositoryReceipt) {
  const bytes = await captureWorkspaceSource({ workspace: join(scratch, "checkout"), workspaceRepository: binding })
  const { revision } = parseWorkspacePatch(bytes, binding.repository, { requireDiffBytes: true })
  const patch = await sourceCheckpointSHA256(bytes)
  return repositorySourceWorkspaceDigest({
    repository: binding.repository, branch: binding.workingBranch, ...revision, patch, bytes: bytes.byteLength,
  })
}

export async function inspectPatch(input: PatchInspection) {
  const { scratch, plan, initial, captured, evidence, checker } = input
  await assertPlanScope(plan)
  const { revision, patchSHA, binding } = await verifyRetainedSource(scratch, plan, captured, evidence)
  const source = join(scratch, "source")
  const file = join(scratch, "retained-" + revision.commit + ".patch")
  await writeFile(file, evidence.patch, { flag: "wx", mode: 0o600 })
  const manifest = join(scratch, "review.json")
  await writeFile(manifest, JSON.stringify(offlineManifest(plan)), { flag: "wx", mode: 0o600 })
  const review = await reviewBranches(manifest, source, ["contract=" + file])
  try {
    assert.deepEqual(review.reviews, [{
      slot: "contract", base: pilot.expectedBaseCommit, commit: revision.commit, tree: revision.tree, paths: ["contract.json"],
    }])
    assert.equal(review.tree, revision.tree)
    const contract = await regularFile(review.root, "contract.json")
    assert.equal(digest(contract), initial.contract)
    assert.equal(digest(await regularFile(review.root, "consumer.json")), initial.consumer)
    // Single narrow criterion, determined outside the candidate repository.
    const pass = contract.toString() === '{"unit":"mill","scale":1000}\n'
    await capture(join(scratch, "checkout"), plan.branch)
    const workspace = await currentWorkspace(scratch, binding)
    const observedChecker = await freezeChecker()
    assert.equal(observedChecker, checker, "Checker changed")
    return {
      tree: revision.tree, workspace, patch: patchSHA, checker: observedChecker,
      check: { assignment: plan.assignment, criteria, checker, tree: revision.tree, workspace: evidence.snapshot.workspace, patch: patchSHA, pass },
    }
  } finally {
    await rm(review.root, { recursive: true, force: true })
  }
}

// The key never enters OpenCode or the Worker. Only the independent inspection
// of the captured and recovered checkout can produce a signed receipt for this launch.
export async function independentChecker() {
  const checker = await freezeChecker()
  const pair = generateKeyPairSync("ed25519")
  const { x } = pair.publicKey.export({ format: "jwk" })
  assert(x)
  const publicKey = Buffer.from(x, "base64url").toString("hex")
  const identity: TrustedVerifierIdentity = Object.freeze({ checker, publicKey, status: "active" })
  return {
    identity,
    pin: { checker: identity.checker, publicKey: identity.publicKey },
    async inspect(input: CheckerInspection) {
      const { completed } = input
      const proof = await inspectPatch({ ...input, checker })
      const { assignment, criteria, tree, workspace, patch, pass } = proof.check
      const message = JSON.stringify(["repository-check-v1", assignment, criteria, checker, tree, workspace, patch, pass, completed])
      const signature = sign(null, Buffer.from(message), pair.privateKey).toString("hex")
      return { ...proof, check: { ...proof.check, completed, signature } }
    },
  }
}
