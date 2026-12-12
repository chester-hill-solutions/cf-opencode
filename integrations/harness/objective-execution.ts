import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { reviewObjectiveIntegration } from "../../src/objective-integration"
import { observeExecutionContext, prepareExecutionContext, type ExecutionContextReceipt } from "./objective-context"
import { checkout, exportChange, git, observeContract, seed } from "./objective-git"
import { verifyCandidate } from "./objective-oracle"
import { offlineManifest } from "./objective-proof"
import { objective, orders, pilot, type Slot } from "./objective-spec"
import { checkExecution, freezeExecutionChecker } from "./objective-execution-checker"
import { withActiveAssignments, type ExecutionHandoff } from "./objective-execution-bridge"
import { runSession } from "./objective-execution-session"
import { reviewBranches } from "./review"

interface Scope extends ExecutionHandoff {
  scratch: string
  source: string
  signal: AbortSignal
  checkerSHA256: string
  baseContractSHA256: string
}

async function execute(scope: Scope, slot: Slot, contractSHA256?: string) {
  scope.signal.throwIfAborted()
  const { witness, source, scratch, baseContractSHA256 } = scope
  const row = witness.receipts.find(r => r.slot === slot)
  if (!row) throw new Error("Assignment missing")
  const { turnID, workingBranch } = row
  const root = join(scratch, slot)
  const home = join(scratch, slot + "-home")
  const context = await prepareExecutionContext({ witness, slot, turnID, baseContractSHA256, contractSHA256,
    delivery: slot === "consumer" ? scope.delivery : undefined })
  await checkout(root, source, workingBranch)
  const { goal, acceptanceCriteria } = orders[slot]
  const text = [goal, acceptanceCriteria, context.text].join("\n\n")
  const observations: ExecutionContextReceipt[] = []
  const { recovered, attempt, proof } = await runSession({
    home, root, slot, turnID, text, signal: scope.signal,
    onPrompt: prompt => { observations.push(observeExecutionContext(context, prompt)) },
  })
  const observed = observations[0]
  if (observed?.inclusion !== "observed" || observations.length !== attempt.localProviderCalls) throw new Error("Context observation missing")
  const file = slot + ".json"
  if (await git(root, "status", "--porcelain", "--untracked-files=all", "--ignored") !== "M " + file) {
    throw new Error("OpenCode changed unexpected files")
  }
  await git(root, "add", "--", file)
  await git(root, "commit", "-m", slot + " via OpenCode")
  const patch = await exportChange(root, slot, scratch)
  const observedContractSHA256 = contractSHA256 ?? await observeContract(root)
  const worker = { ...row, commit: patch.commit, tree: patch.tree, observedContractSHA256,
    paths: [file], sessionID: recovered.sessionID, toolCallID: recovered.toolCallID }
  return { root, patch, worker, attempt, observed, recovered, proof }
}

type Result = Awaited<ReturnType<typeof execute>>

async function independent(scope: Scope, contract: Result, consumer: Result, review: { root: string; tree: string }) {
  const { root, tree } = review
  const workers = [contract.worker, consumer.worker]
  const commit = await git(root, "rev-parse", "HEAD")
  // First check the original, measured base input. This is a negative
  // control on the real combined revision, never a claim about model use.
  const earlier = await verifyCandidate(root, {
    commit, tree, checkerSHA256: objective.checkerSHA256,
    contractInput: contract.worker.observedContractSHA256, consumerInput: scope.baseContractSHA256,
  })
  const { oracle, ...result } = await checkExecution({
    checkerSHA256: scope.checkerSHA256,
    roots: { contract: contract.root, consumer: consumer.root, integration: root },
    assignments: scope.witness.receipts, workers, integration: { commit, tree },
    attempts: [contract.attempt, consumer.attempt],
  })
  if (!oracle || result.status !== "accepted" || earlier.accepted) throw new Error("Independent acceptance failed")
  const consumerTree = consumer.worker.tree
  const previous = { ...earlier, consumerTree }
  const current = { ...oracle, consumerTree }
  const stale = reviewObjectiveIntegration(current, [previous])
  const evidence = reviewObjectiveIntegration(current, [previous, current])
  if (evidence.status !== "current" || stale.status !== "stale") throw new Error("Dependency recheck failed")
  return {
    workers, history: [{ ...previous, evidence: stale }], integration: { ...current, evidence },
    recoveredSession: contract.recovered,
    execution: { ...result, contexts: [contract.observed, consumer.observed], recoveredSessions: [contract.proof, consumer.proof] },
  }
}

async function combine(scope: Scope) {
  // Validate the entire handoff at the original input before launching either
  // worker. Revalidate it with the actual new contract before the consumer.
  const { witness, delivery, baseContractSHA256 } = scope
  await prepareExecutionContext({
    witness, slot: "consumer", turnID: witness.receipts[1].turnID, delivery,
    baseContractSHA256, contractSHA256: baseContractSHA256,
  })
  const contract = await execute(scope, "contract")
  const consumer = await execute(scope, "consumer", contract.worker.observedContractSHA256)
  if (consumer.observed.deliveryDigest !== witness.coordination.message.digest || consumer.observed.dependency !== "changed") {
    throw new Error("Missing consumer observation")
  }
  const manifest = join(scope.scratch, "manifest.json")
  await writeFile(manifest, JSON.stringify(offlineManifest), { flag: "wx", mode: 0o600 })
  const patches = [contract, consumer].map(({ patch }) => patch.slot + "=" + patch.file)
  const review = await reviewBranches(manifest, scope.source, patches)
  try {
    if (review.base !== pilot.expectedBaseCommit || review.runID !== pilot.runID) throw new Error("Combined scope changed")
    for (const [index, { worker }] of [contract, consumer].entries()) {
      const inspected = review.reviews[index]
      if (!inspected || inspected.slot !== worker.slot || inspected.tree !== worker.tree || inspected.commit !== worker.commit) {
        throw new Error("Patch target changed")
      }
    }
    scope.signal.throwIfAborted()
    await git(review.root, "commit", "-m", "Verify both OpenCode edits")
    return await independent(scope, contract, consumer, review)
  } finally { await rm(review.root, { recursive: true, force: true }) }
}

export async function executeObjective(scratch: string, signal: AbortSignal) {
  const source = join(scratch, "base")
  const checkerSHA256 = await freezeExecutionChecker()
  const baseCommit = await seed(source)
  if (baseCommit !== pilot.expectedBaseCommit) throw new Error("Unexpected base")
  const baseContractSHA256 = await observeContract(source)
  const active = await withActiveAssignments(scratch, signal, async (handoff, activeSignal) => {
    const scope = { ...handoff, scratch, source, signal: activeSignal, checkerSHA256, baseContractSHA256 }
    const result = await combine(scope)
    activeSignal.throwIfAborted()
    return { result, witness: handoff.witness }
  })
  const { result, witness } = active
  return {
    kind: "local-objective-execution" as const, runID: pilot.runID, repository: pilot.repository, baseCommit,
    goal: objective.goal, ...result, recovered: witness.recovered, coordination: witness.coordination,
    execution: { ...result.execution, incorporation: "confirmed" as const },
    usage: { providerCalls: 0, paidUSD: 0, spendCeilingUSD: 0 } as const,
    publication: "simulated-only" as const,
    limitations: [
      "OpenCode read and edited both local checkouts. A scripted loopback provider chose the tools and replacements.",
      "Local Work turns were queued during the handoff and cancelled after it. The harness ran outside the hosted dispatch path.",
      "The earlier check used the measured base input as a negative control on the same combined revision.",
      "The provider call count under usage covers external calls. Local requests are counted in execution metrics.",
      "Recovery time measures same-session rediscovery. Cold replay separately verified both persisted event ID sequences.",
      "No paid model, live repository, publication, hosted recovery or credential isolation was tested.",
    ],
  }
}

export type ObjectiveExecutionReceipt = Awaited<ReturnType<typeof executeObjective>>
