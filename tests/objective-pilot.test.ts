import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compose } from "../integrations/harness/objective-composition"
import { freezeChecker, verifyCandidate } from "../integrations/harness/objective-oracle"
import { git, observeContract, seed } from "../integrations/harness/objective-git"
import { prepareObjective } from "../src/objective-plan"
import { objective, origin, pilot } from "../integrations/harness/objective-spec"
import { offlineManifest, verifiedWitness } from "../integrations/harness/objective-witness"
import { branchScope } from "../src/branch-grant"
import { workTurnURL } from "../src/work-turn-link"

async function example() {
  const receipts = await Promise.all(offlineManifest.map(async grant => {
    const target = (await branchScope(grant)).branches[0]
    if (!target) throw new Error("Missing fixture slot")
    const turnID = "turn_" + crypto.randomUUID()
    return { slot: target.slot, turnID, workingBranch: target.selection.workingBranch, state: "queued",
      workURL: workTurnURL(new URL(origin), target.key, turnID) }
  }))
  const coordination = {
    planSHA256: (await prepareObjective(objective)).fingerprint, turns: receipts.map(row => row.turnID),
    message: { turnID: receipts[1]?.turnID, digest: "a".repeat(64), deliveries: 1, incorporation: "unknown", modelConsumption: "unknown" },
  }
  return { ...pilot, receipts, coordination, providerCalls: 0,
    recovered: { slot: "contract", turnID: receipts[0]?.turnID, originalAdmissionCount: 1, oldGrantRejected: true } }
}

test("an assignment needs both exact scoped Work receipts and recovery evidence", async () => {
  const sample = await example()
  const [first, second] = sample.receipts
  const { recovered, coordination } = sample
  for (const change of [
    { runID: crypto.randomUUID() }, { expectedBaseCommit: "a".repeat(40) },
    { receipts: [first] }, { receipts: [second, first] }, { receipts: [first, first] },
    { receipts: [first, { ...second, workURL: first?.workURL }] },
    { receipts: [{ ...first, workingBranch: second?.workingBranch }, second] },
    { receipts: [{ ...first, state: "completed" }, second] },
    { recovered: undefined }, { recovered: { ...recovered, originalAdmissionCount: 2 } },
    { recovered: { ...recovered, oldGrantRejected: false } }, { recovered: { ...recovered, turnID: second?.turnID } },
    { coordination: undefined }, { coordination: { ...coordination, planSHA256: "b".repeat(64) } },
    { coordination: { ...coordination, turns: [...coordination.turns].reverse() } },
    { coordination: { ...coordination, message: { ...coordination.message, turnID: first?.turnID } } },
    { coordination: { ...coordination, message: { ...coordination.message, deliveries: 2 } } },
    { providerCalls: 1 }, { token: "unexpected" },
  ]) await expect(verifiedWitness({ ...sample, ...change })).rejects.toThrow()
})

test("disjoint edits fail independently, a bounded correction passes only after refreshing evidence on the same tree", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "objective-test-"))
  try {
    const source = join(scratch, "seed")
    expect(await seed(source)).toBe(pilot.expectedBaseCommit)
    const checkerSHA256 = await freezeChecker()
    const witness = await verifiedWitness(await example())
    const plan = { scratch, source, checkerSHA256, witness }
    await expect(compose({ ...plan, checkerSHA256: "5".repeat(64) })).rejects.toThrow("Unapproved checker")
    const bad = structuredClone(witness)
    bad.coordination.turns.reverse()
    await expect(compose({ ...plan, witness: bad })).rejects.toThrow("Objective receipt mismatch")
    const { workers, integration, history } = await compose(plan)
    expect(workers.map(worker => worker.paths)).toEqual([["contract.json"], ["consumer.json"]])
    expect(integration).toMatchObject({
      accepted: true, checkerSHA256, findings: [], commit: "40c3285fd0c33c2c2ee3db9aaae4d70ec07a622a",
      tree: "f6b33aa0ad84aabb17a75c7288f27c3e2166405b",
    })
    expect(history).toHaveLength(3)
    expect(history.map(check => check.evidence.status)).toEqual(["stale", "stale", "stale"])
    expect(history[0]?.evidence.path).toEqual(["integration", "consumer", "contract"])
    expect(integration.evidence.status).toBe("current")
    const [stale, incompatible, refreshed] = history
    expect(history.every(check => !check.accepted)).toBe(true)
    if (!stale || !incompatible || !refreshed) throw new Error("Missing historical evidence")
    expect(stale.consumerInputSHA256).not.toBe(stale.contractSHA256)
    expect(incompatible.consumerInputSHA256).toBe(incompatible.contractSHA256)
    expect(incompatible.findings.join(" ")).toContain("1250 mills")
    expect(stale.commit).toBe(incompatible.commit)
    expect(stale.tree).not.toBe(integration.tree)
    expect(refreshed.commit).toBe(integration.commit)
    expect(refreshed.tree).toBe(integration.tree)
    expect(refreshed.consumerInputSHA256).not.toBe(integration.contractSHA256)
    expect(integration.consumerInputSHA256).toBe(integration.contractSHA256)
    expect(workers.every(worker => worker.observedContractSHA256 === integration.contractSHA256)).toBe(true)
    expect(await git(source, "status", "--porcelain")).toBe("")
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 45_000)

test("the independent checker refuses extra files, moved commits, dirty workspaces, wrong trees or checker drift", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "objective-oracle-"))
  const root = join(scratch, "candidate")
  try {
    await seed(root)
    await writeFile(join(root, "contract.json"), '{"unit":"mill","scale":1000}\n')
    await writeFile(join(root, "consumer.json"), '{"prefix":"USD ","divisor":1000,"places":3}\n')
    await writeFile(join(root, "unreviewed"), "extra")
    await git(root, "add", ".")
    await git(root, "commit", "-m", "Correct outputs with an unexpected file")
    const contractInput = await observeContract(root)
    const candidate = { commit: await git(root, "rev-parse", "HEAD"), tree: await git(root, "rev-parse", "HEAD^{tree}"),
      contractInput, consumerInput: contractInput, checkerSHA256: await freezeChecker() }
    const result = await verifyCandidate(root, candidate)
    expect(result.accepted).toBe(false)
    expect(result.findings).toEqual(["The full Git tree differs from the frozen acceptance fixture."])
    await expect(verifyCandidate(root, { ...candidate, commit: pilot.expectedBaseCommit })).rejects.toThrow("head")
    await expect(verifyCandidate(root, { ...candidate, tree: "a".repeat(40) })).rejects.toThrow("tree")
    await expect(verifyCandidate(root, { ...candidate, checkerSHA256: "f".repeat(64) })).rejects.toThrow("Checker")
    await writeFile(join(root, "untracked"), "dirty")
    await expect(verifyCandidate(root, candidate)).rejects.toThrow("Dirty")
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 20_000)
