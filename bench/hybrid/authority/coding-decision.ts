import { digest } from "../../../integrations/harness/objective-git"
import { inspectCoding } from "./reader"

// Synthetic role assignment, supplied independently of the retained coding rows.
// A coding verdict does not authorize settlement, publication or another turn.
type Selection = {
  witness: string; scope: string; revision: number; criteria: string; reviewer: string; executor: string
}

export function codingReview(selection: Selection, currentReviewer: () => string | undefined) {
  const { witness, scope, revision, criteria, reviewer, executor } = selection
  function authorize() {
    if (!reviewer || reviewer === executor || currentReviewer() !== reviewer) throw new Error("Reviewer denied")
  }
  return async (input: {
    rows: { pin: { criteria: string }; check: { patch: string }; head: { agentID: string } }
    captured: Uint8Array
  }) => {
    authorize()
    const rows = structuredClone(input.rows)
    const patch = digest(input.captured)
    const observed = await inspectCoding(rows, witness, scope)
    if (observed.historicalRevision || observed.revision !== revision || !criteria || rows.pin.criteria !== criteria ||
      rows.head.agentID !== executor || patch !== rows.check.patch) throw new Error("Evidence changed")
    authorize()
    return Object.freeze({
      revision, criteria, witness, patch, reviewer,
      verdict: observed.check === "passed" && observed.completionClaim ? "accept" : "refuse",
      reportedUsage: observed.reportedUsage, grantsAuthority: false,
    })
  }
}
