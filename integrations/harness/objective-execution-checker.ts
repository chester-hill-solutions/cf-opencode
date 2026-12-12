import { readFile } from "node:fs/promises"
import { z } from "zod"
import { digest, git } from "./objective-git"
import { freezeChecker, verifyCandidate } from "./objective-oracle"
import type { PilotCheck } from "./objective-pilot-types"
import { objective, pilot, slots, type Slot } from "./objective-spec"

// Independently frozen full trees for exactly one approved edit on the #357 base.
// The consumer's *input* must come from the handoff, not its unchanged local contract.json.
const approved = {
  contract: "5971fa6932c1777aaf3eca7afa100c9f2fc69254",
  consumer: "8282b887d277c69994cebc67c7c9066f648e19c9",
  integration: "f6b33aa0ad84aabb17a75c7288f27c3e2166405b",
  input: "67fcb22eca3395daed33fd2f4e5dfb347a16b0a4e0ca75356df42a65ff19a67e",
}

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/)
const revision = z.string().regex(/^[0-9a-f]{40}$/)
const sha = z.string().regex(/^[0-9a-f]{64}$/)
const time = z.number().nonnegative()
const count = z.int().nonnegative()
const identity = z.object({ slot: z.enum(slots), turnID: id })
const assignment = identity.extend({ workingBranch: z.string().min(1).max(256) })
const candidate = z.object({ commit: revision, tree: revision })
const worker = assignment.extend({
  ...candidate.shape, paths: z.array(z.string()), sessionID: id, toolCallID: id, observedContractSHA256: sha,
})
const attempt = identity.extend({
  sessionID: id.optional(), startedMs: time, finishedMs: time.optional(), interruptedMs: time.optional(),
  resumedMs: time.optional(), localProviderCalls: count, externalProviderCalls: count, paidUSD: time.nullable(),
})
const input = z.object({
  checkerSHA256: sha,
  roots: z.object({ contract: z.string(), consumer: z.string(), integration: z.string() }),
  assignments: z.array(assignment).length(2), workers: z.array(worker).max(2),
  integration: candidate.optional(), attempts: z.array(attempt).max(2),
})

export type ExecutionAttempt = z.infer<typeof attempt>
export type ExecutionWorker = z.infer<typeof worker>
export type ExecutionInput = z.infer<typeof input>
type Status = "accepted" | "rejected" | "unknown"
type Outcome = { status: Status; findings: string[] }
const accepted: Outcome = { status: "accepted", findings: [] }
const rejected = (reason: string): Outcome => ({ status: "rejected", findings: [reason] })
const unknown = (reason: string): Outcome => ({ status: "unknown", findings: [reason] })

/** Record before any launch. Pin the inherited acceptance oracle independently. */
export async function freezeExecutionChecker() {
  const oracle = await freezeChecker()
  if (oracle !== objective.checkerSHA256 || objective.spendCeilingUSD !== 0) throw new Error("Unapproved local execution plan.")
  return digest(JSON.stringify([oracle, pilot.expectedBaseCommit, digest(await readFile(import.meta.path))]))
}

function distinct<T>(items: T[]) {
  return new Set(items).size === items.length
}

function uniqueAssignments(plan: ExecutionInput) {
  const { assignments, attempts, workers } = plan
  return distinct(assignments.map(row => row.slot)) && distinct(assignments.map(row => row.turnID)) &&
    distinct(assignments.map(row => row.workingBranch)) && distinct(attempts.map(row => row.slot)) &&
    distinct(workers.map(row => row.slot)) && distinct(workers.map(row => row.sessionID)) &&
    distinct(workers.map(row => row.toolCallID))
}

function timeline(row: ExecutionAttempt): Outcome {
  const { startedMs, interruptedMs, resumedMs, finishedMs } = row
  const ticks = [startedMs, interruptedMs, resumedMs, finishedMs].filter(tick => tick !== undefined)
  if (ticks.some((tick, i) => tick < (ticks[i - 1] ?? startedMs)) || (resumedMs !== undefined && interruptedMs === undefined)) {
    return rejected("Inconsistent execution timeline.")
  }
  if (finishedMs === undefined || !row.sessionID || (interruptedMs !== undefined && resumedMs === undefined)) {
    return unknown("Completion or same-session recovery unconfirmed.")
  }
  return accepted
}

function attributable(row: ExecutionAttempt): Outcome {
  if (row.externalProviderCalls !== 0 || (row.paidUSD !== null && row.paidUSD !== 0)) {
    return rejected("Local zero-spend boundary violated.")
  }
  if (row.paidUSD === null || row.localProviderCalls === 0) return unknown("Local provider usage unconfirmed.")
  return timeline(row)
}

type Revision = z.infer<typeof candidate>
async function inspect(root: string, revision: Revision, branch?: string): Promise<Outcome> {
  try {
    const [head, parent, tree, dirty, current, tracked] = await Promise.all([
      git(root, "rev-parse", "HEAD"), git(root, "rev-list", "-1", "--parents", "HEAD"), git(root, "rev-parse", "HEAD^{tree}"),
      git(root, "status", "--porcelain", "--untracked-files=all", "--ignored"), git(root, "branch", "--show-current"),
      git(root, "ls-files", "-v"),
    ])
    // A clean status alone can hide assume-unchanged or skip-worktree entries.
    if (tracked !== "H consumer.json\nH contract.json") return rejected("Workspace tracking flags changed.")
    if (head !== revision.commit || parent !== head + " " + pilot.expectedBaseCommit || tree !== revision.tree || dirty ||
      (branch !== undefined && current !== branch)) return rejected("Checkout changed or does not match the assigned revision.")
    return accepted
  } catch {
    return unknown("Checkout evidence unavailable.")
  }
}

function findingsFor(worker: ExecutionWorker) {
  const { slot, paths, tree, observedContractSHA256 } = worker
  if (paths.length !== 1 || paths[0] !== slot + ".json" || tree !== approved[slot]) return rejected("Unexpected edit or tree.")
  if (observedContractSHA256 !== approved.input) return rejected("Stale contract input.")
  return accepted
}

async function task(plan: ExecutionInput, slot: Slot) {
  const order = plan.assignments.find(row => row.slot === slot)
  const row = plan.attempts.find(row => row.slot === slot)
  const work = plan.workers.find(row => row.slot === slot)
  if (!order || !row) return unknown("Attempt unavailable.")
  if (row.turnID !== order.turnID) return rejected("Attempt belongs to another turn.")
  const usage = attributable(row)
  if (usage.status !== "accepted") return usage
  if (!work) return unknown("Worker receipt unavailable.")
  if (order.turnID !== work.turnID || order.workingBranch !== work.workingBranch || work.sessionID !== row.sessionID) {
    return rejected("Worker does not belong to this assignment and session.")
  }
  const changes = findingsFor(work)
  if (changes.status !== "accepted") return changes
  return inspect(plan.roots[slot], work, order.workingBranch)
}

async function combined(plan: ExecutionInput): Promise<Outcome & { oracle?: PilotCheck }> {
  const { integration, roots } = plan
  if (!integration) return unknown("No integration revision.")
  if (integration.tree !== approved.integration) return rejected("Unexpected integration tree.")
  const revision = await inspect(roots.integration, integration)
  if (revision.status !== "accepted") return revision
  const contract = plan.workers.find(row => row.slot === "contract")
  const consumer = plan.workers.find(row => row.slot === "consumer")
  if (!contract || !consumer) return unknown("Missing integration inputs.")
  try {
    const oracle = await verifyCandidate(roots.integration, {
      ...integration, checkerSHA256: objective.checkerSHA256,
      contractInput: contract.observedContractSHA256, consumerInput: consumer.observedContractSHA256,
    })
    return { oracle, status: oracle.accepted ? "accepted" : "rejected", findings: oracle.findings }
  } catch {
    return unknown("Independent acceptance check did not finish.")
  }
}

function interval(start?: number, end?: number) {
  return start !== undefined && end !== undefined && start <= end ? end - start : null
}

// Count observed attempts, never planned slots. Wall time spans the earliest
// start to last completion, including gaps. Recovery measures disconnect to
// observation on reconnect. A successful task alone cannot approve integration.
function metrics(rows: ExecutionAttempt[], outcomes: Record<Slot, Outcome>) {
  const attempts = rows.map(row => ({
    ...row, status: outcomes[row.slot].status, durationMs: interval(row.startedMs, row.finishedMs),
    recoveryMs: interval(row.interruptedMs, row.resumedMs),
  }))
  const counts = (status: Status) => attempts.filter(row => row.status === status).length
  const elapsedMs = attempts.length && attempts.every(row => row.durationMs !== null)
    ? Math.max(...attempts.map(row => row.finishedMs ?? 0)) - Math.min(...attempts.map(row => row.startedMs)) : null
  const paidUSD = attempts.length && attempts.every(row => row.paidUSD !== null)
    ? attempts.reduce((sum, row) => sum + (row.paidUSD ?? 0), 0) : null
  return {
    provider: "scripted-loopback" as const, liveModelSuccess: "unmeasured" as const, taskAttempts: attempts.length,
    successfulTasks: counts("accepted"), rejectedTasks: counts("rejected"), unknownTasks: counts("unknown"), elapsedMs,
    localProviderCalls: attempts.reduce((sum, row) => sum + row.localProviderCalls, 0),
    externalProviderCalls: attempts.reduce((sum, row) => sum + row.externalProviderCalls, 0), paidUSD, attempts,
  }
}

function summarize(plan: ExecutionInput, results: Record<Slot, Outcome>, check: Outcome & { oracle?: PilotCheck }) {
  const statuses = [check.status, ...slots.map(slot => results[slot].status)]
  const status: Status = statuses.includes("rejected") ? "rejected" : statuses.includes("unknown") ? "unknown" : "accepted"
  const findings = slots.flatMap(slot => results[slot].findings.map(text => slot + ": " + text)).concat(check.findings)
  return { status, findings, checkerSHA256: plan.checkerSHA256, oracle: check.oracle, metrics: metrics(plan.attempts, results) }
}

/** Read trusted host observations only. No candidate program, command, provider or remote is invoked. */
export async function checkExecution(value: ExecutionInput) {
  const plan = input.parse(value)
  if (!uniqueAssignments(plan) || await freezeExecutionChecker() !== plan.checkerSHA256) {
    const failed: Outcome = { status: "rejected", findings: [] }
    return summarize(plan, { contract: failed, consumer: failed }, rejected("Duplicate assignment, reused receipt or checker drift."))
  }
  const check = await combined(plan)
  const [contract, consumer] = await Promise.all([task(plan, "contract"), task(plan, "consumer")])
  return summarize(plan, { contract, consumer }, check)
}
