import { createPublicKey, verify } from "node:crypto"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { branchTargets } from "../src/branch-grant"
import { orders, pilot } from "../integrations/harness/objective-spec"
import { checkout, digest, git, seed } from "../integrations/harness/objective-git"
import {
  capture, freezeChecker, independentChecker, inspectPatch, type RetainedSourceEvidence, type SourceReviewPlan,
} from "../scripts/repository-runtime/check"
import { describeRepositorySource } from "../src/provider-channel/repository-source-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { captureWorkspaceSource } from "../workspace-source-checkpoint"
import { sourceCheckpointSHA256 } from "../src/workspace-source-checkpoint"

const criteria = digest(JSON.stringify(["objective-criteria-v1", orders.contract.acceptanceCriteria]))

function receiptFor(branch: string): WorkspaceRepositoryReceipt {
  return parseWorkspaceRepositoryReceipt({
    schemaVersion: 1, bindingID: crypto.randomUUID(), repository: pilot.repository, status: "bound",
    baseCommit: pilot.expectedBaseCommit, expectedBaseCommit: pilot.expectedBaseCommit,
    baseBranch: pilot.baseBranch, workingBranch: branch,
  })
}

function reviewPlan(branch: string, receipt: WorkspaceRepositoryReceipt, overrides: Partial<SourceReviewPlan> = {}): SourceReviewPlan {
  return {
    ...pilot, branch, criteria, goal: digest(orders.contract.goal), assignment: digest("task"),
    turnID: "turn_fixture", repository: receipt, objectiveRevision: 1, approvalSHA256: digest("approval"),
    key: "tenant:runtime:agent:bound:fixture", ownerHash: digest("owner"), ...overrides,
  }
}

async function evidenceFor(root: string, plan: SourceReviewPlan) {
  const captured = await captureWorkspaceSource({ workspace: root, workspaceRepository: plan.repository })
  const sha256 = await sourceCheckpointSHA256(captured)
  const snapshot = await describeRepositorySource({
    approvalSHA256: plan.approvalSHA256, assignment: plan.assignment,
    bindingSHA256: digest(JSON.stringify(plan.repository)), criteria: plan.criteria,
    objectiveID: plan.runID, objectiveRevision: plan.objectiveRevision, turnID: plan.turnID, binding: plan.repository,
  }, captured, sha256)
  const evidence: RetainedSourceEvidence = { snapshot, patch: captured, historical: false }
  return { captured, evidence }
}

async function fixture(run: (scratch: string, root: string, branch: string) => Promise<void>, scale = 1000) {
  const scratch = await mkdtemp(join(tmpdir(), "broker-check-"))
  try {
    const target = (await branchTargets({ ...pilot, slots: ["contract"] })).branches[0]
    if (!target) throw new Error("Missing branch")
    const branch = target.selection.workingBranch
    const root = join(scratch, "checkout")
    const source = join(scratch, "source")
    await seed(source)
    await checkout(root, source, branch)
    await writeFile(join(root, "contract.json"), JSON.stringify({ unit: "mill", scale }) + "\n")
    await run(scratch, root, branch)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

for (const scale of [999, 1000]) test("independently checks the exported patch for scale " + scale, () =>
  fixture(async (scratch, root, branch) => {
    const plan = reviewPlan(branch, receiptFor(branch))
    const reviewer = await independentChecker()
    const { checker, publicKey } = reviewer.pin
    const before = await capture(root, branch)
    const { captured, evidence } = await evidenceFor(root, plan)
    const result = await reviewer.inspect({ scratch, plan, initial: before, completed: true, captured, evidence })
    const { tree, workspace, patch } = result
    const { signature } = result.check
    expect(tree).toMatch(/^[0-9a-f]{40}$/)
    const x = Buffer.from(publicKey, "hex").toString("base64url")
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x } })
    for (const pass of [false, true]) {
      const message = ["repository-check-v1", plan.assignment, criteria, checker, tree, workspace, patch, pass, true]
      expect(verify(null, Buffer.from(JSON.stringify(message)), key, Buffer.from(signature, "hex"))).toBe(pass === (scale === 1000))
    }
    expect(result.check).toEqual({ assignment: plan.assignment, criteria, checker, workspace,
      patch: result.patch, tree, signature, completed: true, pass: scale === 1000 })
    expect(result.workspace).toBe(evidence.snapshot.workspace)
    expect(result.patch).toBe(evidence.snapshot.patch)
    expect(result.tree).toBe(evidence.snapshot.tree)
    expect(result.checker).toBe(checker)
    expect(await git(root, "rev-parse", "HEAD")).toBe(pilot.expectedBaseCommit)
  }, scale))

for (const flag of ["--assume-unchanged", "--skip-worktree", "ignored"]) test("rejects a second edit hidden by " + flag, () =>
  fixture(async (_scratch, root, branch) => {
    if (flag === "ignored") {
      await mkdir(join(root, ".git/info"), { recursive: true })
      await writeFile(join(root, ".git/info/exclude"), "ignored.json\n")
      await writeFile(join(root, "ignored.json"), "unreviewed")
    } else {
      await git(root, "update-index", flag, "consumer.json")
      await writeFile(join(root, "consumer.json"), "unreviewed")
    }
    expect(await git(root, "status", "--porcelain", "--untracked-files=all")).toBe("M contract.json")
    expect(await git(root, "diff", "--numstat")).toBe("1\t1\tcontract.json")
    await expect(capture(root, branch)).rejects.toThrow()
  }))

test("declines a fresh assignment outside the independent check's coverage", () =>
  fixture(async (scratch, root, branch) => {
    const changedCriteria = digest(JSON.stringify(["objective-criteria-v1", "One dollar equals 2000 mills."]))
    const receipt = receiptFor(branch)
    const plan = reviewPlan(branch, receipt, { criteria: changedCriteria, assignment: digest("new task") })
    const before = await capture(root, branch)
    const { captured, evidence } = await evidenceFor(root, plan)
    const checker = await freezeChecker()
    await expect(inspectPatch({ scratch, plan, initial: before, captured, evidence, checker })).rejects.toThrow("Unsupported criteria")
    const changed = { ...plan, goal: digest("Replace the consumer") }
    await expect(inspectPatch({ scratch, plan: changed, initial: before, captured, evidence, checker })).rejects.toThrow("Unsupported goal")
  }))

test("refuses a checker pin that differs from the checker on disk", () =>
  fixture(async (scratch, root, branch) => {
    const plan = reviewPlan(branch, receiptFor(branch))
    const initial = await capture(root, branch)
    const { captured, evidence } = await evidenceFor(root, plan)
    await expect(inspectPatch({
      scratch, plan, initial, captured, evidence, checker: digest("previous checker"),
    })).rejects.toThrow("Checker changed")
  }))

test("observes workspace drift between capture and independent review", () =>
  fixture(async (scratch, root, branch) => {
    const plan = reviewPlan(branch, receiptFor(branch))
    const before = await capture(root, branch)
    const { captured, evidence } = await evidenceFor(root, plan)
    await writeFile(join(root, "contract.json"), '{"unit":"mill","scale":999}\n')
    const proof = await inspectPatch({ scratch, plan, initial: before, captured, evidence, checker: await freezeChecker() })
    expect(proof.check.pass).toBe(true)
    expect(proof.workspace).not.toBe(proof.check.workspace)
  }))

test("refuses changed, partial, wrong-assignment and stale retained source", () =>
  fixture(async (scratch, root, branch) => {
    const plan = reviewPlan(branch, receiptFor(branch))
    const before = await capture(root, branch)
    const { captured, evidence } = await evidenceFor(root, plan)
    const checker = await freezeChecker()
    const changed = evidence.patch.slice()
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1
    await expect(inspectPatch({ scratch, plan, initial: before, captured, evidence: { ...evidence, patch: changed }, checker })).rejects.toThrow()
    const partial = evidence.patch.slice(0, -1)
    const partialSHA = await sourceCheckpointSHA256(partial)
    await expect(inspectPatch({
      scratch, plan, initial: before, captured: partial, checker,
      evidence: { ...evidence, patch: partial, snapshot: { ...evidence.snapshot, patch: partialSHA, bytes: partial.byteLength } },
    })).rejects.toThrow("byte count")
    for (const delta of [
      { assignment: "0".repeat(64) }, { criteria: digest("changed") }, { tree: "0".repeat(40) }, { commit: "0".repeat(40) },
      { workspace: "0".repeat(64) }, { patch: "0".repeat(64) }, { bytes: evidence.patch.byteLength - 1 },
      { objectiveID: "00000000-0000-4000-8000-000000000000" }, { objectiveRevision: 2 },
      { turnID: "turn_other" }, { approvalSHA256: "0".repeat(64) }, { bindingSHA256: "0".repeat(64) },
    ]) {
      await expect(inspectPatch({
        scratch, plan, initial: before, captured, checker,
        evidence: { ...evidence, snapshot: { ...evidence.snapshot, ...delta } },
      })).rejects.toThrow()
    }
    await expect(inspectPatch({ scratch, plan, initial: before, captured, evidence: { ...evidence, historical: true }, checker })).rejects.toThrow()
    await expect(inspectPatch({ scratch, plan: { ...plan, assignment: "0".repeat(64) }, initial: before, captured, evidence, checker })).rejects.toThrow()
    const otherCapture = captured.slice()
    otherCapture[otherCapture.length - 1] = (otherCapture.at(-1) ?? 0) ^ 1
    await expect(inspectPatch({ scratch, plan, initial: before, captured: otherCapture, evidence, checker })).rejects.toThrow()
  }))
