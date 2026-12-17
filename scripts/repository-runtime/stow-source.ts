import { strict as assert } from "node:assert"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkout, digest, git, seed } from "../../integrations/harness/objective-git"
import { pilot } from "../../integrations/harness/objective-spec"
import { describeRepositorySource, type RepositorySourceSnapshot } from "../../src/provider-channel/repository-source-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import { buildWorkspaceRevisionSnapshot } from "../../src/workspace-revision-snapshot"
import { captureWorkspaceSource } from "../../workspace-source-checkpoint"
import { capture, independentChecker, type SourceReviewPlan } from "./check"

type File = { path: string; mode: number; data: Uint8Array }
type Revision = { revisionID: string; parentRevision: string | null; files: File[] }

// The operation witness pins the IDs. Compare trees, not synthetic Stow
// commit IDs: Git source checkpoints use a different commit envelope.
type Review = { plan: SourceReviewPlan; patch: Uint8Array<ArrayBuffer>; completed: boolean }
export async function verifyStowSource(
  input: WorkspaceRepositoryReceipt | Review, snapshot: RepositorySourceSnapshot, parent: Revision, selected: Revision,
) {
  const review = "plan" in input ? input : undefined
  const receipt = "plan" in input ? input.plan.repository : input
  const binding = parseWorkspaceRepositoryReceipt(receipt)
  const base = pilot.expectedBaseCommit
  assert.equal(binding.repository, pilot.repository)
  assert.equal(binding.baseBranch, pilot.baseBranch)
  assert.equal(binding.expectedBaseCommit, base)
  assert.equal(binding.baseCommit, base)
  assert.equal(snapshot.bindingSHA256, digest(JSON.stringify(binding)))
  assert.equal(snapshot.branch, binding.workingBranch)
  assert.equal(snapshot.base, base)
  assert.equal(parent.parentRevision, null, "Expected the original Stow seed")
  assert.equal(selected.parentRevision, parent.revisionID)
  assert.notEqual(selected.revisionID, parent.revisionID)

  for (const { files } of [parent, selected]) {
    assert.deepEqual(files.map(file => file.path).sort(), ["consumer.json", "contract.json"])
    assert(files.every(file => file.mode === 0o644 && file.data.byteLength < 4096))
  }
  const contract = selected.files.find(file => file.path === "contract.json")
  assert(contract)
  const bytes = new Uint8Array(contract.data)
  const tree = (revision: Revision) => buildWorkspaceRevisionSnapshot(binding, base, revision.revisionID, revision.files)
  const [original, output] = await Promise.all([tree(parent), tree(selected)])
  assert.equal(output.tree, snapshot.tree, "Selected Stow tree differs from retained source")

  const scratch = await mkdtemp(join(tmpdir(), "stow-source-"))
  const source = join(scratch, "source")
  const workspace = join(scratch, "checkout")
  try {
    assert.equal(await seed(source), base)
    assert.equal(original.tree, await git(source, "rev-parse", "HEAD^{tree}"), "Stow parent differs from Git base")
    await checkout(workspace, source, binding.workingBranch)
    // Only the contract may change. Leave the consumer and modes from Git
    // intact and let the independent checker judge the contract's value.
    await writeFile(join(workspace, "contract.json"), bytes)
    const patch = await captureWorkspaceSource({ workspace, workspaceRepository: binding })
    const { approvalSHA256, assignment, bindingSHA256, criteria, objectiveID, objectiveRevision, turnID } = snapshot
    const recovered = await describeRepositorySource({
      approvalSHA256, assignment, bindingSHA256, criteria, objectiveID, objectiveRevision, turnID, binding,
    }, patch, snapshot.patch)
    assert.deepEqual(recovered, snapshot, "Stow reconstruction differs from retained capture")
    if (review) {
      // A fresh checker compares the decrypted patch with the reconstruction.
      // Its local observation never replaces the originally pinned signature.
      const checker = await independentChecker()
      const result = await checker.inspect({
        scratch, plan: review.plan, completed: review.completed, captured: patch,
        initial: await capture(workspace, binding.workingBranch),
        evidence: { snapshot, patch: review.patch, historical: false },
      })
      return { checker: result.checker, pass: result.check.pass }
    }
    return undefined
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
