import { sha256Hex } from "../control-auth"
import { parsePublicationRequest, type PublicationRequest } from "../workspace-publication"
import {
  parsePublicationReceipt, PUBLICATION_COMMIT, PUBLICATION_PULL_URL, PUBLICATION_UUID, type PublicationReceipt,
} from "../workspace-publication-contract"
import type { WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { ReviewEvidenceSummary } from "../workspace-review-evidence"

export const OUTCOME_PREFIX = "workspacePublicationOutcome:"
export type StaleEffect = "possible" | "branch_verified" | "pull_request_verified"

export type TerminalResult =
  | { stage: "completed"; receipt: PublicationReceipt; evidence?: ReviewEvidenceSummary }
  | { stage: "stale"; effect?: StaleEffect }
  | { stage: "rejection-resolved" }

type Outcome = TerminalResult & {
  schemaVersion: 1
  requestID: string
  bindingDigest: string
  requestDigest: string
}

export const bindingDigest = (binding: WorkspaceRepositoryReceipt) => sha256Hex(JSON.stringify(binding))
export const requestDigest = (input: PublicationRequest) => sha256Hex(JSON.stringify(parsePublicationRequest(input)))

// Keep the terminal result and the two identities. Titles, bodies and check logs
// belong to bounded history and must never be copied into the outcome index.
export async function publicationOutcome(binding: WorkspaceRepositoryReceipt, input: PublicationRequest,
  result: TerminalResult): Promise<Outcome> {
  const [scope, digest] = await Promise.all([bindingDigest(binding), requestDigest(input)])
  return { schemaVersion: 1, requestID: input.requestID, bindingDigest: scope, requestDigest: digest, ...result }
}

function onlyKeys(value: object, keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key))
}

function validEvidence(summary: ReviewEvidenceSummary, commit: string) {
  if (!summary || typeof summary !== "object") return false
  if (!onlyKeys(summary, ["state", "commit", "tree", "commentURL"])) return false
  if (summary.commit !== commit || typeof summary.tree !== "string" || !PUBLICATION_COMMIT.test(summary.tree)) return false
  if (summary.state === "delivered") return typeof summary.commentURL === "string" && PUBLICATION_PULL_URL.test(summary.commentURL)
  return ["pending", "failed"].includes(summary.state) && summary.commentURL === null
}

const identity = ["schemaVersion", "requestID", "bindingDigest", "requestDigest"]
const isHash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

function validResult(value: Outcome) {
  if (value.stage === "rejection-resolved") return onlyKeys(value, [...identity, "stage"])
  if (value.stage === "stale") {
    return onlyKeys(value, [...identity, "stage", "effect"]) &&
      [undefined, "possible", "branch_verified", "pull_request_verified"].includes(value.effect)
  }
  if (value.stage !== "completed" || !onlyKeys(value, [...identity, "stage", "receipt", "evidence"])) return false
  const receipt = parsePublicationReceipt(value.receipt)
  if (!onlyKeys(value.receipt, Object.keys(receipt)) || !onlyKeys(value.receipt.pullRequest, Object.keys(receipt.pullRequest))) return false
  return receipt.requestID === value.requestID && (value.evidence === undefined || validEvidence(value.evidence, receipt.commit))
}

export function isPublicationOutcome(key: string, value: unknown): value is Outcome {
  if (!value || typeof value !== "object") return false
  const row = value as Outcome
  if (typeof row.requestID !== "string" || !PUBLICATION_UUID.test(row.requestID)) return false
  return row.schemaVersion === 1 && key === OUTCOME_PREFIX + row.requestID &&
    isHash(row.requestDigest) && isHash(row.bindingDigest) && validResult(row)
}
