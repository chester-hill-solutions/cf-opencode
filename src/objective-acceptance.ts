import { sha256Hex } from "./control-auth"
import { assessObjectiveEvidence, type ObjectiveEvidenceOutput } from "./objective-evidence"
import type { ObjectiveRecord } from "./objective-record"
import { parseWorkspaceCheckIntent, workspaceCheckRequestSHA256, type WorkspaceCheckIntent, type WorkspaceCheckLocalReceipt } from "./workspace-check"
import { parseWorkspaceCheckExecution, type WorkspaceCheckExecution } from "./workspace-check-dispatch"
import { isWorkspaceOfflineSetup } from "./workspace-offline-setup"
import { parseWorkspacePatchRevision, type WorkspacePatchRevision } from "./workspace-patch"
import { isWorkspaceProjectSetupArgv } from "./workspace-project-setup-report"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"
import type { WorkspaceReviewHead } from "./workspace-review"

const hash = (fields: unknown[]) => sha256Hex(JSON.stringify(fields))

export async function objectiveVersions(record: ObjectiveRecord) {
  const { revision, recordedAt, workOrder, spendCeilingUSD, unresolvedDecisions } = record.current
  const { goal, constraints, context, acceptanceCriteria } = workOrder
  const [inputSHA256, criteriaSHA256] = await Promise.all([
    hash(["objective-input-v1", record.tenantID, record.agentID, record.objectiveID, revision, recordedAt,
      goal, constraints, context, spendCeilingUSD, unresolvedDecisions]),
    hash(["objective-criteria-v1", acceptanceCriteria]),
  ])
  return { objectiveRevision: revision, inputSHA256, criteriaSHA256 }
}

type Versions = Awaited<ReturnType<typeof objectiveVersions>>
type Pin = Versions & {
  subject: string
  treeOID: string
  createdAt: number
  requestSHA256: string
  sourceSHA256: string
  bindingSHA256: string
}
const digest = /^[0-9a-f]{64}$/

/**
 * Internal only. Freeze one independently selected Work check before dispatch.
 * Its output can verify this command on committed bytes, never the entire order.
 * Never construct this from a request body, a model response or an imported report.
 */
export async function pinObjectiveCheck(record: ObjectiveRecord, subject: string, check: WorkspaceCheckIntent): Promise<Pin> {
  const intent = parseWorkspaceCheckIntent(check)
  if (!digest.test(subject) || !intent.source || intent.target || intent.createdAt < record.current.recordedAt ||
    isWorkspaceOfflineSetup(intent.argv) || isWorkspaceProjectSetupArgv(intent.argv)) {
    throw new Error("objective_ineligible_check")
  }
  return {
    ...await objectiveVersions(record), subject, treeOID: intent.source.treeOID, createdAt: intent.createdAt,
    requestSHA256: await workspaceCheckRequestSHA256(intent), sourceSHA256: intent.source.sourceSHA256,
    bindingSHA256: await hash([intent.binding]),
  }
}

/** One current server selection in the verified creator's scope. A newer
 * queued/claimed check replaces the selection even if an older check passed. */
export interface ObjectiveCheckSelection {
  subject: string
  pin: Pin
  binding: WorkspaceRepositoryReceipt
  head: WorkspaceReviewHead | null
  execution: WorkspaceCheckExecution | null
}

type Result = WorkspacePatchRevision & { bindingID: string }
type Observation = {
  status: "unverified" | "blocked" | "stale" | "verified"
  reason: string
  result: Result | null
  check: { requestID: string; outcome: WorkspaceCheckLocalReceipt["outcome"]; completionSHA256: string } | null
}

function unavailable(reason: string, status: "unverified" | "stale" = "unverified"): Observation {
  return { status, reason, result: null, check: null }
}

function freshness(current: Versions, pin: Pin, actual: Result, receipt: WorkspaceCheckLocalReceipt) {
  const checked = parseWorkspacePatchRevision(actual.base, receipt.request.commitOID, receipt.treeOID)
  const inputs = (version: Versions) => [
    { id: "criteria", revision: version.criteriaSHA256 },
    { id: "input", revision: JSON.stringify([version.objectiveRevision, version.inputSHA256]) },
  ]
  const output = (result: WorkspacePatchRevision) => ({ id: "result", revision: JSON.stringify([result.base, result.commit, result.tree]) })
  const match = assessObjectiveEvidence({
    facts: [...inputs(current).map(input => ({ kind: "input" as const, ...input })), { kind: "output", ...output(actual) }],
    history: [{ id: "check", source: receipt.outcome === "passed" ? "verified" : "observed", output: output(checked), builtFrom: inputs(pin) }],
  }).outputs[0]
  if (!match) throw new Error("objective_check_unobserved")
  return match
}

function staleReason(match: ObjectiveEvidenceOutput) {
  if (match.reason === "output_changed") return "result_changed"
  if (match.path[1] === "criteria") return "criteria_changed"
  return "input_changed"
}

function observedAfterCompletion(row: WorkspaceCheckExecution, created: number, head: WorkspaceReviewHead) {
  return row.status === "completed" && row.attempt && row.completedAt !== null && Number.isSafeInteger(head.observedAt) &&
    created <= row.queuedAt && row.queuedAt <= row.attempt.claimedAt &&
    row.attempt.claimedAt <= row.completedAt && row.completedAt <= head.observedAt && row.cleanupReconciledAt === null
}

function matchesCollector(row: WorkspaceCheckExecution, receipt: WorkspaceCheckLocalReceipt) {
  // The dispatcher validates the collector, timestamps and logs on ingestion.
  // Never upgrade a missing machine attestation when dispatch pinned one.
  return !row.machineIdentitySHA256 || (row.machinePlatform === receipt.platform &&
    row.machineIdentitySHA256 === receipt.machineExecution?.machineIdentitySHA256)
}

async function matchesPin(receipt: WorkspaceCheckLocalReceipt, pin: Pin, binding: WorkspaceRepositoryReceipt) {
  return await workspaceCheckRequestSHA256(receipt.request) === pin.requestSHA256 &&
    receipt.sourceSHA256 === pin.sourceSHA256 && receipt.treeOID === pin.treeOID &&
    JSON.stringify(receipt.binding) === JSON.stringify(binding)
}

function assess(current: Versions, pin: Pin, result: Result,
  { receipt, completionSHA256 }: { receipt: WorkspaceCheckLocalReceipt; completionSHA256: string }): Observation {
  const { outcome, request, freshness: observed } = receipt
  if (observed.before === "stale" || observed.after === "stale") return unavailable("result_changed", "stale")
  if (observed.before !== "matched" || observed.after !== "matched") return unavailable("freshness_unknown")
  const match = freshness(current, pin, result, receipt)
  if (match.status === "stale" || match.reason === "output_changed") return unavailable(staleReason(match), "stale")
  const check = { requestID: request.requestID, outcome, completionSHA256 }
  if (outcome === "failed") return { status: "blocked", reason: "check_failed", result, check }
  if (outcome !== "passed" || match.status !== "current") return { status: "unverified", reason: "check_inconclusive", result, check }
  return { status: "verified", reason: "check_passed", result, check }
}

async function sameOwner({ subject, pin }: ObjectiveCheckSelection, binding: WorkspaceRepositoryReceipt) {
  return digest.test(subject) && pin.subject === subject && pin.bindingSHA256 === await hash([binding])
}

async function inspect(current: Versions, selection: ObjectiveCheckSelection): Promise<Observation> {
  const { pin, head } = selection
  if (!head || !selection.execution) return unavailable("missing_evidence")
  const binding = parseWorkspaceRepositoryReceipt(selection.binding)
  if (!await sameOwner(selection, binding)) return unavailable("scope_mismatch")
  const row = parseWorkspaceCheckExecution(selection.execution)
  const { receipt, completionSHA256 } = row
  if (!receipt || !completionSHA256) return unavailable("check_incomplete")
  if (!observedAfterCompletion(row, pin.createdAt, head)) return unavailable("freshness_unknown")
  if (!matchesCollector(row, receipt)) return unavailable("collector_mismatch")
  if (!await matchesPin(receipt, pin, binding)) return unavailable("check_mismatch")
  const result = { bindingID: binding.bindingID, ...parseWorkspacePatchRevision(binding.baseCommit, head.commit, head.tree) }
  return assess(current, pin, result, { receipt, completionSHA256 })
}

/** Recompute from retained facts on every read. No caller may supply an
 * acceptance bit. A check alone cannot judge natural-language criteria. */
export async function objectiveDecisionPacket(record: ObjectiveRecord, selection?: ObjectiveCheckSelection) {
  const current = await objectiveVersions(record)
  const evidence = selection
    ? await inspect(current, selection).catch(() => unavailable("invalid_evidence"))
    : unavailable("result_unbound")
  const pending = record.current.unresolvedDecisions.length > 0
  const requires: string[] = []
  if (pending) requires.push("Resolve the open planning decisions.")
  if (!evidence.result) requires.push("A verified Work result must be linked to this objective revision.")
  requires.push(evidence.status === "verified"
    ? "Confirm the check covers all acceptance criteria or obtain an authorized review."
    : "Verify the exact result against the criteria with an independent check or authorized review.")
  return {
    schemaVersion: 1 as const, ...current, ...evidence,
    ...(pending ? { status: "blocked" as const, reason: "unresolved_decisions" } : {}),
    accepted: false as const, costUSD: null, requires,
    residualRisks: [
      evidence.result ? "The check covers committed files only. Uncommitted changes and the integrity of the tests remain unverified." : "No verified result is linked.",
      "Actual cost is unknown. The spending limit grants no authority to spend.",
      "Publication requires separate authorization.",
    ],
  }
}

export type ObjectiveDecisionPacket = Awaited<ReturnType<typeof objectiveDecisionPacket>>
