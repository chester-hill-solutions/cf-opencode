import { expect, test } from "bun:test"
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { objectiveCommand } from "../integrations/harness/objective-client"
import { issueObjectiveClient, openObjectiveAccess } from "../integrations/harness/objective-client-access"
import { compose } from "../integrations/harness/objective-composition"
import { git, seed } from "../integrations/harness/objective-git"
import { freezeChecker, verifyCandidate } from "../integrations/harness/objective-oracle"
import type { PilotReceipt } from "../integrations/harness/objective-pilot-types"
import { objective } from "../integrations/harness/objective-spec"
import { offlineManifest, verifiedWitness } from "../integrations/harness/objective-proof"
import { reviewBranches } from "../integrations/harness/review"
import { renderObjectiveReview } from "../scripts/objective-review"
import { objectiveDecisionPacket } from "../src/objective-acceptance"
import { prepareObjective } from "../src/objective-plan"
import type { ObjectiveRecord } from "../src/objective-record"
import { readReceipt, type LocalReceipt } from "../web/objective/receipt"
import { example } from "./objective-fixture"

const idle = async (): Promise<never> => { throw new Error("Unexpected execution during review") }

// Synthetic admissions, real local Git changes and checker, no external provider.
async function fixture(scratch: string): Promise<PilotReceipt> {
  const source = join(scratch, "source")
  const baseCommit = await seed(source)
  const witness = await verifiedWitness(await example())
  const result = await compose({ scratch, source, witness, checkerSHA256: await freezeChecker() })
  return {
    kind: "local-objective-pilot", runID: objective.runID, repository: objective.repository, goal: objective.goal,
    baseCommit, ...result, recovered: witness.recovered, coordination: witness.coordination,
    usage: { paidUSD: 0, providerCalls: 0, spendCeilingUSD: 0 }, publication: "simulated-only",
    limitations: ["Synthetic admissions. Changes were produced locally."],
  }
}

async function deliver(directory: string) {
  const scratch = await mkdtemp(join(tmpdir(), "objective-origin-"))
  try {
    const owner = openObjectiveAccess(await issueObjectiveClient(scratch))
    const input = { id: owner.id }
    await objectiveCommand(owner, "create", {}, idle)
    await objectiveCommand(owner, "run", input, () => fixture(scratch))
    const { result } = await objectiveCommand(owner, "recover", input, idle)
    if (result?.kind !== "local-objective-pilot") throw new Error("Missing local result")
    const encoded = JSON.stringify(result)
    expect(encoded).not.toMatch(/grant\.json|client\.token|state\.sqlite|tokenSHA256|authorization|[?&]token=/i)
    expect(encoded).not.toContain(scratch)
    await writeFile(join(directory, "receipt.json"), encoded)
    await writeFile(join(directory, "review.html"), renderObjectiveReview(result))
    for (const { slot, commit } of result.workers) {
      await copyFile(join(scratch, slot + "-" + commit + ".patch"), join(directory, slot + ".patch"))
    }
    owner.revoke()
    await expect(objectiveCommand(owner, "recover", input, idle)).rejects.toThrow()
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// The reviewer brings the frozen base, policy, plan and checker. No executable
// or grant is taken from the delivery directory.
async function reproduce(directory: string, receipt: LocalReceipt) {
  const base = join(directory, "base")
  expect(await seed(base)).toBe(objective.expectedBaseCommit)
  const manifest = join(directory, "review.json")
  await writeFile(manifest, JSON.stringify(offlineManifest))
  const files = receipt.workers.map(({ slot }) => slot + "=" + join(directory, slot + ".patch"))
  const { root, tree, reviews } = await reviewBranches(manifest, base, files)
  try {
    expect(tree).toBe(receipt.integration.tree)
    expect(reviews).toMatchObject(receipt.workers.map(({ slot, commit, tree, paths }) => ({ slot, commit, tree, paths })))
    await git(root, "commit", "-m", "Check the combined fixture")
    const row = receipt.integration
    const candidate = {
      commit: row.commit, tree, checkerSHA256: row.checkerSHA256,
      contractInput: row.contractSHA256, consumerInput: row.consumerInputSHA256,
    }
    expect(await verifyCandidate(root, candidate)).toMatchObject({ accepted: true, findings: [] })
    await expect(verifyCandidate(root, { ...candidate, commit: "1".repeat(40) })).rejects.toThrow("head")
    await expect(verifyCandidate(root, { ...candidate, checkerSHA256: "2".repeat(64) })).rejects.toThrow("Checker")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  const file = join(directory, "consumer.patch")
  const patch = await readFile(file, "utf8")
  await writeFile(file, patch.replace('"divisor":1000', '"divisor":1001'))
  await expect(reviewBranches(manifest, base, files)).rejects.toThrow("declared Git tree")
}

const open = (value: unknown) => readReceipt(new Blob([JSON.stringify(value)]))

test("an outside reviewer can reproduce a pilot result offline after revocation without inheriting authority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "objective-reviewer-"))
  try {
    await deliver(directory)
    expect((await readdir(directory)).sort()).toEqual(["consumer.patch", "contract.patch", "receipt.json", "review.html"])
    expect(() => openObjectiveAccess(directory)).toThrow()
    const { review } = await readReceipt(Bun.file(join(directory, "receipt.json")))
    if (!review || review.data.kind !== "local-objective-pilot" || !review.data.usage) throw new Error("Missing review")
    const receipt = { ...review.data, usage: review.data.usage }
    expect(review.problems).toEqual([])
    expect(review.checks.map(row => row.recomputed.status)).toEqual(["stale", "stale", "stale", "current"])
    expect(receipt.coordination.planSHA256).toBe((await prepareObjective(objective)).fingerprint)
    expect(receipt.coordination.message).toMatchObject({ incorporation: "unknown", modelConsumption: "unknown" })
    expect(receipt.publication).toBe("simulated-only")
    const page = await readFile(join(directory, "review.html"), "utf8")
    for (const text of [objective.goal, receipt.integration.commit, receipt.integration.tree, objective.checkerSHA256,
      "Previously blocked", "Publishing remains on hold"]) expect(page).toContain(text)
    expect(page).not.toMatch(/objective\.invalid|client\.token|<form|<script|<button/)
    await expect(open({ ...receipt, token: "synthetic" })).rejects.toThrow()
    await expect(open({ ...receipt, coordination: { ...receipt.coordination, planSHA256: "0".repeat(64) } })).rejects.toThrow()
    const stale = { ...receipt.integration, consumerInputSHA256: "0".repeat(64) }
    expect((await open({ ...receipt, integration: stale })).review?.problems.length).toBeGreaterThan(0)
    await reproduce(directory, receipt)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)

test("a private saved plan and its redacted decision cannot stand in for a transferable receipt", async () => {
  const saved: ObjectiveRecord = {
    schemaVersion: 1, objectiveID: crypto.randomUUID(), tenantID: "private-tenant", agentID: "private-agent", history: [],
    current: {
      revision: 1, recordedAt: 1, spendCeilingUSD: 0, unresolvedDecisions: ["private-decision"],
      workOrder: { goal: "private-goal", context: "private-context", constraints: "private-constraints", acceptanceCriteria: "private-criterion" },
    },
  }
  const decision = await objectiveDecisionPacket(saved)
  expect(decision).toMatchObject({ status: "blocked", accepted: false, result: null, check: null, costUSD: null })
  expect(JSON.stringify(decision)).not.toContain("private-")
  expect(JSON.stringify(decision)).not.toContain(saved.objectiveID)
  await expect(open({ ...saved, decision })).rejects.toThrow()
  await expect(open({ ...decision, accepted: true })).rejects.toThrow()
})
