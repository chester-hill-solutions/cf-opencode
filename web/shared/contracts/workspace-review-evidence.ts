import { readReviewEvidenceSummary } from "../../../src/workspace-review-evidence-summary"
import { publicationString } from "./workspace-publication-contract"

export { reviewEvidenceFailureGuidance } from "../../../src/workspace-review-evidence-summary"

export function parseReviewEvidenceSummary(value: unknown) {
  return readReviewEvidenceSummary(value, publicationString)
}
