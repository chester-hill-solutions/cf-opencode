import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkExecution, freezeExecutionChecker, type ExecutionInput, type ExecutionWorker,
} from "../integrations/harness/objective-execution-checker"
import { change, checkout, git, observeContract, seed } from "../integrations/harness/objective-git"
import { objective, pilot, slots } from "../integrations/harness/objective-spec"

let scratch: string
let fixture: ExecutionInput

async function revision(root: string) {
  return { commit: await git(root, "rev-parse", "HEAD"), tree: await git(root, "rev-parse", "HEAD^{tree}") }
}

async function prepare() {
  const checkerSHA256 = await freezeExecutionChecker()
  scratch = await mkdtemp(join(tmpdir(), "execution-assurance-"))
  const source = join(scratch, "source")
  expect(await seed(source)).toBe(pilot.expectedBaseCommit)
  const roots = { contract: join(scratch, "contract"), consumer: join(scratch, "consumer"), integration: join(scratch, "combined") }
  await checkout(roots.integration, source, "check")
  const assignments = slots.map(slot => ({ slot, turnID: "turn_" + slot, workingBranch: "worker/" + slot }))
  const workers: ExecutionWorker[] = []
  for (const order of assignments) {
    const { slot, workingBranch } = order
    const root = roots[slot]
    await checkout(root, source, workingBranch)
    await change(root, slot, "repair")
    const file = slot + ".json"
    await writeFile(join(roots.integration, file), await readFile(join(root, file)))
    workers.push({
      ...order, ...await revision(root), paths: [file], observedContractSHA256: await observeContract(roots.contract),
      sessionID: "session_" + slot, toolCallID: "edit_" + slot,
    })
  }
  await git(roots.integration, "commit", "-am", "Assemble independent worker bytes")
  const attempts = workers.map(({ slot, sessionID, turnID }, index) => ({
    slot, turnID, sessionID, startedMs: 10 + 50 * index, finishedMs: 50 + 50 * index,
    ...(!index ? { interruptedMs: 20, resumedMs: 35 } : {}), localProviderCalls: 3, paidUSD: 0, externalProviderCalls: 0,
  }))
  return { checkerSHA256, assignments, attempts, workers, roots, integration: await revision(roots.integration) }
}

beforeAll(async () => { fixture = await prepare() }, 15_000)
afterAll(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }) })

function example() {
  const plan = structuredClone(fixture)
  const [contract, consumer] = plan.workers
  const [first, second] = plan.attempts
  if (!first || !second || !contract || !consumer || !plan.integration) throw new Error("Incomplete test fixture")
  return { plan, first, second, contract, consumer, integration: plan.integration }
}

test("separate exact worker trees and the independent combined tree pass with reproducible cost, timing and recovery", async () => {
  const report = await checkExecution(fixture)
  expect(report).toEqual(await checkExecution(fixture))
  expect(report).toMatchObject({
    status: "accepted", findings: [], checkerSHA256: fixture.checkerSHA256,
    oracle: { accepted: true, checkerSHA256: objective.checkerSHA256, ...fixture.integration },
    metrics: {
      provider: "scripted-loopback", liveModelSuccess: "unmeasured", taskAttempts: 2, successfulTasks: 2,
      rejectedTasks: 0, unknownTasks: 0, elapsedMs: 90, localProviderCalls: 6, paidUSD: 0, externalProviderCalls: 0,
    },
  })
  expect(report.metrics.attempts).toEqual(fixture.attempts.map((row, index) => ({
    ...row, status: "accepted", durationMs: 40, recoveryMs: index ? null : 15,
  })))
})

test("same integrated commit and tree fail with the consumer's old input", async () => {
  const { plan, consumer } = example()
  consumer.observedContractSHA256 = await observeContract(plan.roots.consumer)
  const report = await checkExecution(plan)
  expect(report.status).toBe("rejected")
  expect(report.oracle).toMatchObject({ ...fixture.integration, accepted: false, consumerInputSHA256: consumer.observedContractSHA256 })
  expect(report.metrics).toMatchObject({ successfulTasks: 1, rejectedTasks: 1, unknownTasks: 0 })
  expect(report.findings).toContain("consumer: Stale contract input.")
})

test("a dropped client without confirmed resumption never implies success or free inference", async () => {
  const { plan, first } = example()
  delete first.resumedMs
  delete first.finishedMs
  delete plan.integration
  first.paidUSD = null
  plan.workers = []
  plan.attempts = [first]
  const report = await checkExecution(plan)
  expect(report.status).toBe("unknown")
  expect(report.metrics).toMatchObject({
    taskAttempts: 1, unknownTasks: 1, successfulTasks: 0, elapsedMs: null, paidUSD: null, localProviderCalls: 3,
  })
  expect(report.metrics.attempts[0]).toMatchObject({ durationMs: null, recoveryMs: null, status: "unknown" })
})

test("no attempt means no elapsed-time or spend observation", async () => {
  const { plan } = example()
  delete plan.integration
  plan.workers = []
  plan.attempts = []
  expect(await checkExecution(plan)).toMatchObject({ status: "unknown", metrics: { taskAttempts: 0, elapsedMs: null, paidUSD: null } })
})

test("zero ceiling is enforced per attempt while preserving measured usage on rejection", async () => {
  const { plan, first, second } = example()
  first.externalProviderCalls = 1
  second.paidUSD = 0.01
  const report = await checkExecution(plan)
  expect(report.status).toBe("rejected")
  expect(report.metrics).toMatchObject({ successfulTasks: 0, rejectedTasks: 2, paidUSD: 0.01, externalProviderCalls: 1 })
  expect(report.metrics.attempts[1]?.paidUSD).toBe(0.01)
  first.paidUSD = -0.01
  await expect(checkExecution(plan)).rejects.toThrow()
})

test("missing completion, usage or checkout stays unknown even with an otherwise valid combined result", async () => {
  const { plan, first, second } = example()
  delete first.resumedMs
  second.localProviderCalls = 0
  expect(await checkExecution(plan)).toMatchObject({ status: "unknown", metrics: { unknownTasks: 2 } })
  expect(await checkExecution({ ...fixture, roots: { ...fixture.roots, contract: join(scratch, "gone") } }))
    .toMatchObject({ status: "unknown", metrics: { successfulTasks: 1, unknownTasks: 1 } })
})

test("rejects duplicate receipts and frozen checker drift before evaluating any candidate", async () => {
  const { plan, first, contract, consumer } = example()
  for (const value of [
    { ...plan, checkerSHA256: objective.checkerSHA256 }, { ...plan, attempts: [first, first] },
    { ...plan, workers: [contract, { ...consumer, sessionID: contract.sessionID }] },
    { ...plan, workers: [contract, { ...consumer, toolCallID: contract.toolCallID }] },
    { ...plan, assignments: [contract, { ...consumer, turnID: contract.turnID }] },
  ]) {
    const report = await checkExecution(value)
    expect(report.status).toBe("rejected")
    expect(report.oracle).toBeUndefined()
    expect(report.metrics.rejectedTasks).toBe(2)
  }
})

test("rejects crossed session identity, wrong turn and impossible recovery timing", async () => {
  const { plan, first, second } = example()
  first.sessionID = "another_session"
  second.turnID = "another_turn"
  expect(await checkExecution(plan)).toMatchObject({ status: "rejected", metrics: { rejectedTasks: 2 } })
  const timing = example()
  timing.first.resumedMs = 0
  timing.second.resumedMs = 75
  expect(await checkExecution(timing.plan)).toMatchObject({ status: "rejected", metrics: { rejectedTasks: 2 } })
})

test("a valid integration cannot conceal worker scope violations or claimed hashes from another commit", async () => {
  const { plan, contract, consumer, integration } = example()
  contract.paths.push("undeclared")
  consumer.commit = integration.commit
  expect(await checkExecution(plan)).toMatchObject({ status: "rejected", metrics: { rejectedTasks: 2 } })
  const branch = example()
  branch.consumer.workingBranch = "wrong"
  branch.contract.tree = branch.integration.tree
  expect(await checkExecution(branch.plan)).toMatchObject({ status: "rejected", metrics: { rejectedTasks: 2 } })
})

test("rejects a different committed file mode, wrong branch, untracked bytes or moved integration HEAD", async () => {
  const { plan, contract, integration } = example()
  const root = join(scratch, "changed-mode")
  await checkout(root, join(scratch, "source"), contract.workingBranch)
  await writeFile(join(root, "contract.json"), await readFile(join(plan.roots.contract, "contract.json")))
  await git(root, "add", "--chmod=+x", "contract.json")
  await git(root, "commit", "-m", "Unexpected executable")
  plan.roots.contract = root
  Object.assign(contract, await revision(root))
  expect((await checkExecution(plan)).metrics.rejectedTasks).toBe(1)
  const branch = example()
  branch.contract.workingBranch = "unexpected"
  branch.plan.assignments = branch.plan.workers
  expect((await checkExecution(branch.plan)).metrics.rejectedTasks).toBe(1)
  integration.commit = contract.commit
  expect((await checkExecution(plan)).findings).toContain("Checkout changed or does not match the assigned revision.")
  const extra = join(fixture.roots.integration, "untracked")
  await writeFile(extra, "unexpected")
  try {
    expect((await checkExecution(fixture)).status).toBe("rejected")
  } finally { await rm(extra) }
})

test("an otherwise clean checkout with hidden tracking flags fails closed", async () => {
  const root = fixture.roots.consumer
  await git(root, "update-index", "--assume-unchanged", "consumer.json")
  try {
    expect(await git(root, "status", "--porcelain")).toBe("")
    const report = await checkExecution(fixture)
    expect(report.status).toBe("rejected")
    expect(report.findings).toContain("consumer: Workspace tracking flags changed.")
  } finally { await git(root, "update-index", "--no-assume-unchanged", "consumer.json") }
})
