import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkout, digest, seed } from "../../../integrations/harness/objective-git"
import { orders, pilot } from "../../../integrations/harness/objective-spec"
import { capture, independentChecker } from "../../../scripts/repository-runtime/check"
import { branchTargets } from "../../../src/branch-grant"
import { objectiveVersions } from "../../../src/objective-acceptance"
import { describeRepositorySource } from "../../../src/provider-channel/repository-source-snapshot"
import { parseWorkspaceRepositoryReceipt } from "../../../src/workspace-repository"
import { captureWorkspaceSource } from "../../../workspace-source-checkpoint"
import { inspectCoding, witness } from "./reader"

const hash = (value: unknown) => digest(JSON.stringify(value))

function version(revision: number, workOrder = orders.contract) {
  return objectiveVersions({
    schemaVersion: 1, tenantID: pilot.tenantID, agentID: pilot.agentID, objectiveID: pilot.runID, history: [],
    current: { revision, recordedAt: revision, workOrder, spendCeilingUSD: 1, unresolvedDecisions: [] },
  })
}

// Synthetic Settings and seal metadata. Only the independent checker decides
// pass/fail, from the actual patch. Remove the checkout before reading the rows.
async function retained(scale: number) {
  const scratch = await mkdtemp(join(tmpdir(), "reader-"))
  try {
    const { tenantID, agentID, runID: objectiveID, expectedBaseCommit: base } = pilot
    const { workingBranch: branch } = (await branchTargets({ ...pilot, slots: ["contract"] })).branches[0].selection
    const binding = parseWorkspaceRepositoryReceipt({
      schemaVersion: 1, bindingID: crypto.randomUUID(), status: "bound", repository: pilot.repository,
      baseBranch: pilot.baseBranch, baseCommit: base, expectedBaseCommit: base, workingBranch: branch,
    })
    const root = join(scratch, "checkout")
    const source = join(scratch, "source")
    await seed(source)
    await checkout(root, source, branch)
    await writeFile(join(root, "contract.json"), JSON.stringify({ unit: "mill", scale }) + "\n")

    const subject = hash(["objective-owner-v1", tenantID, agentID, "creator"])
    const { objectiveRevision, inputSHA256, criteriaSHA256: criteria } = await version(2)
    const identity = { objectiveID, objectiveRevision, turnID: "turn_fixture" }
    const admission = crypto.randomUUID()
    const approval = { ...identity, approvalID: admission, ownerHash: digest("owner"), inputSHA256, criteriaSHA256: criteria, key: "fixture" }
    const scope = hash([tenantID, agentID, subject, approval.key])
    const head = {
      schemaVersion: 1, objectiveID, revision: identity.objectiveRevision, creatorHash: approval.ownerHash,
      tenantID, agentID, subject, repository: { claimed: true, approval },
    }
    const assignment = digest("fixture assignment")
    const approvalSHA256 = hash(approval)
    const bindingSHA256 = hash(binding)
    const reviewer = await independentChecker()
    const pin = { assignment, criteria, ...reviewer.pin, base, approvalSHA256, bindingSHA256 }
    const captured = await captureWorkspaceSource({ workspace: root, workspaceRepository: binding })
    const snapshot = await describeRepositorySource({
      ...identity, approvalSHA256, bindingSHA256, assignment, criteria, binding,
    }, captured, digest(captured))
    const expected = witness(snapshot, pin.checker, pin.publicKey)
    const plan = {
      ...pilot, ...identity, branch, criteria, assignment, approvalSHA256, repository: binding, goal: digest(orders.contract.goal),
    }
    const result = await reviewer.inspect({
      scratch, plan, initial: await capture(root, branch), captured, completed: true,
      evidence: { snapshot, patch: captured, historical: false },
    })
    const { tree, workspace, patch, checker, completed, pass, signature } = result.check
    const proof = { tree, workspace, patch, checker, completed }
    const check = { ...proof, assignment, criteria, pass, signature }
    const seal = {
      ...identity, assignment, criteria, base, proof, passed: pass, checkSHA256: hash(check), pinSHA256: hash(pin),
      ledgerSHA256: hash([]), knownUSD: 0, costUSD: null, settledCalls: 0, status: "unsettled",
    }
    return { rows: { pin, check, seal, source: { snapshot }, head, admission }, expected, scope }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

test("the signed 999-mill failure survives loss of the checkout; a seal alone cannot establish failure", async () => {
  const { rows, expected, scope } = await retained(999)
  expect(await inspectCoding(rows, expected, scope)).toMatchObject({
    revision: 2, historicalRevision: false, check: "failed", completionClaim: true, reportedUsage: "unknown",
    currentByteAvailability: "unknown", accepted: false, grantsAuthority: false,
  })
  await expect(inspectCoding({ ...rows, check: undefined }, expected, scope)).rejects.toThrow("Missing or malformed")
})

test("the 1000-mill pass belongs only to the approved revision, even if later inputs revert", async () => {
  const { rows, expected, scope } = await retained(1000)
  const at = (revision: number) => inspectCoding({ ...rows, head: { ...rows.head, revision } }, expected, scope)
  const report = await at(2)
  expect(report).toMatchObject({
    revision: 2, headRevision: 2, historicalRevision: false, check: "passed", reportedUsage: "unknown",
    currentByteAvailability: "unknown", accepted: false, grantsAuthority: false,
  })
  // The retained head supplies only the revision, not the later work orders.
  const edited = await version(3, { ...orders.contract, acceptanceCriteria: "One dollar equals 100 cents." })
  const reverted = await version(4)
  expect(edited.criteriaSHA256).not.toBe(rows.pin.criteria)
  expect(reverted.criteriaSHA256).toBe(rows.pin.criteria)
  expect(reverted.inputSHA256).not.toBe(rows.head.repository.approval.inputSHA256)
  for (const { objectiveRevision: headRevision } of [edited, reverted]) {
    expect(await at(headRevision)).toEqual({ ...report, headRevision, historicalRevision: true })
  }
  await expect(at(1)).rejects.toThrow("predates")
  const head = { ...rows.head, creatorHash: digest("other owner") }
  await expect(inspectCoding({ ...rows, head }, expected, scope)).rejects.toThrow("approval or scope")
  const snapshot = { ...rows.source.snapshot, patch: digest("other patch") }
  await expect(inspectCoding({ ...rows, source: { snapshot } }, expected, scope)).rejects.toThrow("Inconsistent")
})

test("replay refuses a substituted verifier even when the evidence commitment is refreshed", async () => {
  const { rows, expected, scope } = await retained(1000)
  expect(await inspectCoding(rows, expected, scope)).toMatchObject({ check: "passed", accepted: false })

  const substituted = structuredClone(rows)
  substituted.check.checker = digest("replacement verifier")
  substituted.seal.checkSHA256 = hash(substituted.check)

  await expect(inspectCoding(substituted, expected, scope)).rejects.toThrow("Inconsistent coding evidence")
})
