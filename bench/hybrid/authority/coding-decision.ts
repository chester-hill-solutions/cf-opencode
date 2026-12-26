import { createHash } from "node:crypto"
import { inspectCoding, requireVerifier, type TrustedVerifierIdentity } from "./reader"

// Synthetic role assignment, supplied independently of the retained coding rows.
// A coding verdict does not authorize settlement, publication or another turn.
type Selection = {
  witness: string; scope: string; revision: number; criteria: string; reviewer: string; executor: string
}

type Evidence = {
  revision: number; criteria: string; executor: string; patch: string; witness: string
  passed: boolean; reportedUsage: "priced" | "unknown"
}

// Each reader verifies its own signed storage contract. Neither a checkout
// nor an asserted completion is a substitute for the selected patch bytes.
export function reviewCodingEvidence(selection: Selection, currentReviewer: () => string | undefined) {
  const { witness, revision, criteria, reviewer, executor } = selection
  function authorize() {
    if (!reviewer || reviewer === executor || currentReviewer() !== reviewer) throw new Error("Reviewer denied")
  }
  return async (captured: Uint8Array, read: () => Promise<Evidence>) => {
    authorize()
    const patch = createHash("sha256").update(captured).digest("hex")
    const observed = await read()
    if (observed.witness !== witness || observed.revision !== revision || !criteria || observed.criteria !== criteria ||
      observed.executor !== executor || patch !== observed.patch) throw new Error("Evidence changed")
    authorize()
    return Object.freeze({
      revision, criteria, witness, patch, reviewer,
      verdict: observed.passed ? "accept" : "refuse",
      reportedUsage: observed.reportedUsage, grantsAuthority: false,
    })
  }
}

export function codingReview(selection: Selection & { verifier: TrustedVerifierIdentity }, currentReviewer: () => string | undefined) {
  const { witness, scope } = selection
  const verifier = { ...selection.verifier }
  const decide = reviewCodingEvidence(selection, () => {
    const reviewer = currentReviewer()
    requireVerifier(verifier, selection.verifier)
    return reviewer
  })
  return async (input: {
    rows: { pin: { criteria: string }; check: { patch: string }; head: { agentID: string } }
    captured: Uint8Array
  }) => decide(input.captured, async () => {
    const rows = structuredClone(input.rows)
    const observed = await inspectCoding(rows, witness, scope, verifier)
    if (observed.historicalRevision) throw new Error("Evidence changed")
    return {
      witness, revision: observed.revision, criteria: rows.pin.criteria, executor: rows.head.agentID,
      patch: rows.check.patch, passed: observed.check === "passed" && observed.completionClaim,
      reportedUsage: observed.reportedUsage,
    }
  })
}
