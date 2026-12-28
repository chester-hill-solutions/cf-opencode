import { digest as digestPattern } from "../../../src/workspace-fields"
import type { ObjectiveCandidate, ObjectiveCheck } from "../../../src/objective-integration"
import { z } from "zod"
import type { ObjectiveEvidenceReceipt } from "../../../src/objective-evidence"
import { assessObjectiveEvidence } from "./objective-evidence"
import { validBaseCommit } from "./workspace-repository"

const gitID = z.string().refine(validBaseCommit)
const digest = z.string().regex(digestPattern)
const candidate = z.object({
  commit: gitID, tree: gitID, consumerTree: gitID, contractSHA256: digest, checkerSHA256: digest,
})
const observed = candidate.extend({
  consumerInputSHA256: digest, accepted: z.boolean(), findings: z.array(z.string()).max(16),
})

function dependencies(check: ObjectiveCheck, index: number): ObjectiveEvidenceReceipt[] {
  const source = check.accepted && check.findings.length === 0 ? "verified" : "observed"
  const consumer = { id: "consumer", revision: check.consumerTree }
  return [
    { id: "consumer-" + index, source, output: consumer,
      builtFrom: [{ id: "contract", revision: check.consumerInputSHA256 }] },
    { id: "integration-" + index, source, output: { id: "integration", revision: check.tree },
      builtFrom: [consumer] },
  ]
}

/**
 * Trusted checker observations in receipt order. No caller-supplied result
 * may authorize execution or publication. A newer failed result cannot hide
 * behind an older pass, even on the same commit. Two attempts, each with at
 * most one evidence refresh on unchanged bytes.
 */
export function reviewObjectiveIntegration(current: ObjectiveCandidate, checks: readonly ObjectiveCheck[]) {
  const expected = candidate.safeParse(current)
  const recorded = z.array(observed).min(1).max(4).safeParse(checks)
  if (!expected.success || !recorded.success) return { status: "unknown", reason: "missing_evidence", path: [] } as const
  const { commit, tree, consumerTree, contractSHA256, checkerSHA256 } = expected.data
  const latest = recorded.data.at(-1)
  if (!latest || recorded.data.some(check => check.checkerSHA256 !== checkerSHA256)) {
    return { status: "unknown", reason: "checker_changed", path: [] } as const
  }
  if (latest.commit !== commit || latest.tree !== tree || latest.consumerTree !== consumerTree ||
    latest.contractSHA256 !== contractSHA256) {
    return { status: "stale", reason: "candidate_changed", path: ["integration"] } as const
  }
  const result = assessObjectiveEvidence({
    facts: [
      { kind: "input", id: "contract", revision: contractSHA256 },
      { kind: "output", id: "consumer", revision: consumerTree },
      { kind: "output", id: "integration", revision: tree },
    ],
    history: recorded.data.flatMap(dependencies),
  }).outputs.find(output => output.id === "integration")
  if (!result) throw new Error("objective_missing_integration")
  return { status: result.status, reason: result.reason, path: result.path, cause: result.causeReceiptID }
}
