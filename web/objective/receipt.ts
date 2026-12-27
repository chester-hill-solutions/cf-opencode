import { z } from "zod"
import { objective, origin, slots } from "../../integrations/harness/objective-spec"
import { receiptPlan } from "../shared/contracts/objective-plan"
import type { ObjectiveCheck } from "../../src/objective-integration"
import { reviewObjectiveIntegration } from "../shared/contracts/objective-integration"
import { workTurnURL } from "../shared/contracts/work-turn-link"

import { digest, execution, recovery, sessionID, toolCallID, turn, validateExecution } from "./execution"

export const fileLimit = 64 * 1024
const revision = z.string().regex(/^[a-f0-9]{40}$/)
const text = z.string().min(1).max(400).regex(/^[^\u202a-\u202e\u2066-\u2069]+$/)
const evidence = z.strictObject({
  status: z.enum(["current", "unknown", "stale"]), reason: z.string().regex(/^[a-z_]{1,48}$/),
  path: z.array(z.enum(["consumer", "integration", "contract"])).max(3),
  cause: z.string().regex(/^(integration|consumer)-[0-3]$/).nullable().optional(),
})
const check = z.strictObject({
  commit: revision, tree: revision, checkerSHA256: digest, contractSHA256: digest, consumerInputSHA256: digest,
  consumerTree: revision.optional(), evidence: evidence.optional(), findings: z.array(text).max(16), accepted: z.boolean(),
})
const worker = z.strictObject({
  slot: z.enum(slots), turnID: turn, state: z.literal("queued"), workingBranch: text, workURL: text,
  paths: z.array(text).length(1), commit: revision, tree: revision, observedContractSHA256: digest,
})
const coordination = z.strictObject({
  planSHA256: digest, turns: z.tuple([turn, turn]),
  message: z.strictObject({
    turnID: turn, digest, deliveries: z.literal(1),
    incorporation: z.literal("unknown"), modelConsumption: z.literal("unknown"),
  }),
})
const pilot = z.strictObject({
  kind: z.literal("local-objective-pilot"), runID: z.literal(objective.runID),
  repository: z.literal(objective.repository), baseCommit: z.literal(objective.expectedBaseCommit), goal: z.literal(objective.goal),
  workers: z.tuple([worker, worker]), integration: check, history: z.array(check).max(3),
  recovered: z.strictObject({
    slot: z.literal("contract"), turnID: turn, originalAdmissionCount: z.literal(1), oldGrantRejected: z.literal(true),
  }),
  coordination, usage: z.strictObject({ paidUSD: z.literal(0), providerCalls: z.literal(0), spendCeilingUSD: z.literal(0) }).optional(),
  publication: z.literal("simulated-only"), limitations: z.array(text).max(12),
})

const executedWorker = worker.extend({ sessionID, toolCallID })
const receipt = z.discriminatedUnion("kind", [pilot, pilot.extend({
  kind: z.literal("local-objective-execution"), workers: z.tuple([executedWorker, executedWorker]),
  execution, recoveredSession: recovery,
})])

export type LocalReceipt = z.infer<typeof receipt>
export type Check = LocalReceipt["integration"]
type Prepared = Awaited<ReturnType<typeof receiptPlan>>

function boundWorker(data: LocalReceipt, plan: Prepared, index: 0 | 1) {
  const row = data.workers[index]
  const slot = slots[index]
  const target = plan.targets[index]
  return row.slot === slot && row.paths[0] === slot + ".json" && row.turnID === data.coordination.turns[index] &&
    row.workingBranch === target.workingBranch && row.workURL === workTurnURL(new URL(origin), target.key, row.turnID)
}

function matchesPlan(data: LocalReceipt, plan: Prepared) {
  const [a, b] = data.workers
  return data.coordination.planSHA256 === plan.fingerprint && a.turnID !== b.turnID && a.turnID === data.recovered.turnID &&
    b.turnID === data.coordination.message.turnID && boundWorker(data, plan, 0) && boundWorker(data, plan, 1)
}

function sameEvidence(actual: ReturnType<typeof reviewObjectiveIntegration>, recorded: Check["evidence"]) {
  return recorded?.status === actual.status && recorded.reason === actual.reason &&
    recorded.path.join("/") === actual.path.join("/") && recorded.cause === ("cause" in actual ? actual.cause : undefined)
}

function assess(data: LocalReceipt) {
  const records: ObjectiveCheck[] = []
  return [...data.history, data.integration].map(check => {
    const row = { ...check, consumerTree: check.consumerTree ?? "" }
    records.push(row)
    const recomputed = reviewObjectiveIntegration({ ...row, checkerSHA256: objective.checkerSHA256 }, records)
    const consistent = sameEvidence(recomputed, check.evidence)
    return { check, recomputed, consistent }
  })
}

function historyProblems(data: LocalReceipt, checks: ReturnType<typeof assess>) {
  const problems: string[] = []
  const executed = data.kind === "local-objective-execution"
  if (executed && !validateExecution(data)) problems.push("The execution checker, input or output trees differ from the approved local exercise.")
  const previous = checks.slice(0, -1)
  const last = previous.at(-1)?.check
  if (previous.length !== (executed ? 1 : 3) || previous.some(row => row.recomputed.status !== "stale" || row.check.accepted) ||
      last?.tree !== data.integration.tree || last.commit !== data.integration.commit) {
    problems.push("The earlier dependency checks are missing or inconsistent.")
  }
  return problems
}

function blockers(data: LocalReceipt, checks: ReturnType<typeof assess>) {
  const problems = historyProblems(data, checks)
  const current = checks.at(-1)
  if (!data.usage) problems.push("Provider cost and budget are unknown.")
  if (data.workers.some(row => row.observedContractSHA256 !== data.integration.contractSHA256)) {
    problems.push("A worker observed a different contract. Check the dependency before relying on this result.")
  }
  if (data.workers[1].tree !== data.integration.consumerTree) problems.push("The check does not cover the supplied consumer tree.")
  if (checks.some(row => !row.consistent)) problems.push("Recorded dependency evidence is missing or inconsistent.")
  if (current?.recomputed.status !== "current") problems.push("The combined revision lacks a current dependency check.")
  if (data.integration.accepted !== true || data.integration.findings.length) problems.push("The checker reported a failure.")
  return problems
}

export type ObjectiveReview = Awaited<ReturnType<typeof reviewReceipt>>

/** Local consistency checks only. A JSON file cannot prove origin or authorize a command. */
export async function reviewReceipt(value: unknown) {
  const data = receipt.parse(value)
  if (!matchesPlan(data, await receiptPlan())) throw new Error("Objective identity mismatch")
  const checks = assess(data)
  return { data, checks, problems: blockers(data, checks) }
}

const timestamp = z.number().int().nonnegative().max(8640000000000000)
const snapshot = z.strictObject({
  id: z.uuid(), profile: z.enum(["pilot", "execution"]), planSHA256: digest,
  state: z.enum(["ready", "running", "stopping", "cancelled", "interrupted", "completed", "failed"]),
  goal: z.literal(objective.goal), baseCommit: z.literal(objective.expectedBaseCommit), spendCeilingUSD: z.literal(0),
  attention: text, startedAt: timestamp.optional(), finishedAt: timestamp.optional(), result: receipt.optional(),
})
export type Snapshot = z.infer<typeof snapshot>

export async function openObjective(value: unknown) {
  if (value && typeof value === "object" && "profile" in value) {
    const state = snapshot.parse(value)
    if (state.planSHA256 !== (await receiptPlan()).fingerprint) throw new Error("Plan mismatch")
    if (!state.result) return { snapshot: state }
    if (state.state !== "completed") throw new Error("Premature receipt")
    if (state.result.kind !== "local-objective-" + state.profile) throw new Error("Profile mismatch")
    return { snapshot: state, review: await reviewReceipt(state.result) }
  }
  return { review: await reviewReceipt(value) }
}

export async function readReceipt(file: Blob) {
  if (!file.size || file.size > fileLimit) throw new Error("Invalid size")
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
  return openObjective(JSON.parse(text))
}
