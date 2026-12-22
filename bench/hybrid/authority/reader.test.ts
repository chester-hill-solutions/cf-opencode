import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
import { codingReview } from "./coding-decision"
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
    return { rows: { pin, check, seal, source: { snapshot }, head, admission }, expected, scope, captured,
      verifier: reviewer.identity }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

function assignment({ expected, scope, rows, verifier }: Awaited<ReturnType<typeof retained>>) {
  return {
    witness: expected, scope, verifier, reviewer: "fixture-reviewer", executor: rows.head.agentID,
    revision: rows.head.revision, criteria: rows.pin.criteria,
  }
}

test("independent coding review pins retained patch bytes and preserves the prior verdict after a revision", async () => {
  const original = await retained(1000)
  const grant = assignment(original)
  let active: string | undefined = grant.reviewer
  const decide = codingReview(grant, () => active)
  const decision = await decide(original)
  expect(decision).toMatchObject({ verdict: "accept", revision: 2, grantsAuthority: false })
  const directory = await mkdtemp(join(tmpdir(), "coding-verdict-"))
  try {
    const path = join(directory, "decision.json")
    const anchor = hash(decision)
    await writeFile(path, JSON.stringify(decision), { flag: "wx", mode: 0o600 })
    const self = codingReview({ ...grant, reviewer: grant.executor }, () => grant.executor)
    await expect(self(original)).rejects.toThrow("Reviewer denied")
    const pending = decide(original)
    active = undefined
    await expect(pending).rejects.toThrow("Reviewer denied")
    active = grant.reviewer
    const missing = codingReview({ ...grant, criteria: "" }, () => active)
    await expect(missing(original)).rejects.toThrow("Evidence changed")
    const changed = original.captured.slice()
    changed[0] ^= 1
    await expect(decide({ ...original, captured: changed })).rejects.toThrow("Evidence changed")
    const later = structuredClone(original)
    later.rows.head.revision++
    await expect(decide(later)).rejects.toThrow("Evidence changed")
    const history = await inspectCoding(later.rows, original.expected, original.scope, original.verifier)
    expect(history.historicalRevision).toBe(true)
    const recorded = JSON.parse(await readFile(path, "utf8"))
    expect(hash(recorded)).toBe(anchor)
    expect(recorded).toMatchObject({ revision: history.revision, verdict: "accept", witness: original.expected })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("the signed 999-mill failure survives loss of the checkout; a seal alone cannot establish failure", async () => {
  const failed = await retained(999)
  const { rows, expected, scope, verifier } = failed
  expect(await codingReview(assignment(failed), () => "fixture-reviewer")(failed)).toMatchObject({ verdict: "refuse", grantsAuthority: false })
  expect(await inspectCoding(rows, expected, scope, verifier)).toMatchObject({
    revision: 2, historicalRevision: false, check: "failed", completionClaim: true, reportedUsage: "unknown",
    currentByteAvailability: "unknown", accepted: false, grantsAuthority: false,
  })
  await expect(inspectCoding({ ...rows, check: undefined }, expected, scope, verifier)).rejects.toThrow("Missing or malformed")
})

test("the 1000-mill pass belongs only to the approved revision, even if later inputs revert", async () => {
  const { rows, expected, scope, verifier } = await retained(1000)
  const at = (revision: number) => inspectCoding({ ...rows, head: { ...rows.head, revision } }, expected, scope, verifier)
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
  // A new independent review cannot reuse the retained pass after the pinned
  // criterion changed, even when a later revision restores the original text.
  const changedCriteria = codingReview({
    ...assignment({ expected, scope, rows, verifier }),
    revision: edited.objectiveRevision,
    criteria: edited.criteriaSHA256,
  }, () => "fixture-reviewer")
  await expect(changedCriteria({ rows, captured: new Uint8Array() })).rejects.toThrow("Evidence changed")
  await expect(at(1)).rejects.toThrow("predates")
  const head = { ...rows.head, creatorHash: digest("other owner") }
  await expect(inspectCoding({ ...rows, head }, expected, scope, verifier)).rejects.toThrow("approval or scope")
  const snapshot = { ...rows.source.snapshot, patch: digest("other patch") }
  await expect(inspectCoding({ ...rows, source: { snapshot } }, expected, scope, verifier)).rejects.toThrow("Inconsistent")
})

test("replay refuses a substituted verifier even when the evidence commitment is refreshed", async () => {
  const { rows, expected, scope, verifier } = await retained(1000)
  expect(await inspectCoding(rows, expected, scope, verifier)).toMatchObject({ check: "passed", accepted: false })

  const substituted = structuredClone(rows)
  substituted.check.checker = digest("replacement verifier")
  substituted.seal.checkSHA256 = hash(substituted.check)

  await expect(inspectCoding(substituted, expected, scope, verifier)).rejects.toThrow("Inconsistent coding evidence")
})

test("cold reader requires an independently supplied active verifier and preserves historical decisions", async () => {
  const selected = await retained(1000)
  const { rows, expected, scope, verifier } = selected
  await expect(inspectCoding(rows, expected, scope,
    { ...verifier, checker: digest("substituted verifier") })).rejects.toThrow("Verifier substitution")
  await expect(inspectCoding(rows, expected, scope, { ...verifier, status: "revoked" })).rejects.toThrow("Verifier revoked")

  expect(Object.keys(verifier).sort()).toEqual(["checker", "publicKey", "status"])
  const other = await independentChecker()
  await expect(inspectCoding(rows, expected, scope, other.identity)).rejects.toThrow("Verifier substitution")
  await expect(inspectCoding(rows, expected, scope, { ...verifier, inspect: other.inspect } as typeof verifier)).rejects.toThrow()
  const decision = await codingReview(assignment(selected), () => "fixture-reviewer")(selected)
  const later = { ...rows, head: { ...rows.head, revision: rows.head.revision + 1 } }
  expect(await inspectCoding(later, expected, scope, verifier)).toMatchObject({
    historicalRevision: true, check: "passed", accepted: false, grantsAuthority: false,
  })
  expect(decision).toMatchObject({ verdict: "accept", revision: rows.head.revision, grantsAuthority: false })
})

test("direct cold reader rechecks verifier revocation and substitution during asynchronous signature verification", async () => {
  const { rows, expected, scope, verifier } = await retained(1000)
  for (const changed of [
    { ...verifier, status: "revoked" as const },
    { ...verifier, checker: digest("replacement verifier") },
    { ...verifier, publicKey: digest("replacement public key") },
  ]) {
    const live = { ...verifier }
    const pending = inspectCoding(rows, expected, scope, live)
    Object.assign(live, changed)
    await expect(pending).rejects.toThrow(changed.status === "revoked" ? "Verifier revoked" : "Verifier substitution")
  }
})

test("coding review rechecks the original verifier pin after asynchronous inspection", async () => {
  const selected = await retained(1000)
  for (const changed of [
    { ...selected.verifier, status: "revoked" as const },
    { ...selected.verifier, checker: digest("replacement verifier") },
    { ...selected.verifier, publicKey: digest("replacement public key") },
  ]) {
    const grant = assignment(selected)
    const pending = codingReview(grant, () => grant.reviewer)(selected)
    grant.verifier = changed
    await expect(pending).rejects.toThrow(changed.status === "revoked" ? "Verifier revoked" : "Verifier substitution")
  }
})
