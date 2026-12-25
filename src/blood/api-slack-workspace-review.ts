import type { WorkspaceReviewCheckJson, WorkspaceReviewRepositoryJson } from "./api-workspace-review.js"
import type { EvidenceSummaryJson } from "./api-workspace-publish.js"
import type { PatchRevisionJson, PublicationReceiptJson } from "./types.js"
import { callText, jsonForBlood, wasm } from "./runtime.js"

interface FrozenRequestJson {
  requestID: string
  revision: PatchRevisionJson & { bindingID: string }
}

interface SlackWorkspaceReviewJson {
  review: {
    repository: WorkspaceReviewRepositoryJson | null
    head: Pick<PatchRevisionJson, "commit" | "tree"> | null
    checks: WorkspaceReviewCheckJson[]
    coverage: { baselineChecks: "not_run" | "recorded" }
  }
  publication: {
    pending: FrozenRequestJson | null
    stale: FrozenRequestJson | null
    publication: PublicationReceiptJson | null
    evidence?: EvidenceSummaryJson | null
  } | null
}

export const slackWorkspaceReviewBackend = {
  slackReviewGate(args: string, available: boolean, failed = false): string {
    return callText((p, l, o, ol) => wasm.slack_review_gate(p, l, Number(available), Number(failed), o, ol), args)
  },
  formatSlackWorkspaceReview(input: SlackWorkspaceReviewJson): string {
    return callText(wasm.format_slack_workspace_review, jsonForBlood(input))
  },
}
