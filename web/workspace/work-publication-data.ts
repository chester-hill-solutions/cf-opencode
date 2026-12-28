import type { DraftRejectionStatus, PublicationReceipt } from "../../src/workspace-publication-contract"
import { DRAFT_REJECTION_RESOLVED, isDraftRejectionStatus, parsePublicationReceipt, publicationBlockReason, PUBLICATION_UUID } from "../shared/contracts/workspace-publication-contract"
import type { ReviewEvidenceSummary } from "../../src/workspace-review-evidence"
import { parseReviewEvidenceSummary } from "../shared/contracts/workspace-review-evidence"
import type { WorkspaceRevisionSelection } from "../../src/workspace-revision"
import { parseWorkspaceRevision } from "../shared/contracts/workspace-revision"
import type { WorkspaceReview } from "../../src/workspace-review"
import { api, ApiError } from "../shared/api"
import { conversationPath } from "./work-data"

export interface PublicationAttempt {
  requestID: string
  revision: WorkspaceRevisionSelection
}

interface PublicationStatus {
  missingGithub?: boolean
  blockReason: string | null
  selection: WorkspaceRevisionSelection | null
  pending: (PublicationAttempt & { draftRejection?: DraftRejectionStatus }) | null
  publication: PublicationReceipt | null
  evidence: ReviewEvidenceSummary | null
}

function parseEvidenceSummary(value: unknown): ReviewEvidenceSummary {
  try { return parseReviewEvidenceSummary(value) } catch { throw new Error("Publication evidence could not be read.") }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Publication state could not be read.")
  return value as Record<string, unknown>
}

function parseAttempt(value: unknown): PublicationAttempt {
  const { requestID, revision } = record(value)
  if (typeof requestID !== "string" || !PUBLICATION_UUID.test(requestID)) throw new Error("Publication request ID could not be read.")
  return { requestID, revision: parseWorkspaceRevision(revision) }
}

function parsePending(value: unknown): PublicationStatus["pending"] {
  if (value === null) return null
  const { draftRejection } = record(value)
  const attempt = parseAttempt(value)
  return isDraftRejectionStatus(draftRejection) ? { ...attempt, draftRejection } : attempt
}

function publicationPath(key: string): string {
  return `${conversationPath(key)}/workspace/publish`
}

export async function readPublicationStatus(token: string, key: string, controller: AbortSignal): Promise<PublicationStatus> {
  const signal = AbortSignal.any([controller, AbortSignal.timeout(35_000)])
  const { selection, pending, publication, evidence, blocked } = record(await api<unknown>(token, publicationPath(key), { signal }))
  return {
    ...(blocked === "GITHUB_CREDENTIAL_UNAVAILABLE" ? { missingGithub: true } : {}),
    blockReason: blocked === undefined ? null : publicationBlockReason(blocked),
    selection: selection === null ? null : parseWorkspaceRevision(selection),
    pending: parsePending(pending),
    publication: publication === null ? null : parsePublicationReceipt(publication),
    evidence: evidence === undefined || evidence === null ? null : parseEvidenceSummary(evidence),
  }
}

export async function publishWork(token: string, key: string, attempt: PublicationAttempt, resume: boolean) {
  const body = resume ? { requestID: attempt.requestID } : attempt
  const response = record(await api<unknown>(token, publicationPath(key), { body, signal: AbortSignal.timeout(240_000) }))
  return publicationResult(response, attempt)
}

export async function resolveRejectedDraft(token: string, key: string, attempt: PublicationAttempt) {
  const body = { requestID: attempt.requestID, resolveDraftRejection: true }
  const response = record(await api<unknown>(token, publicationPath(key), { body, signal: AbortSignal.timeout(120_000) }))
  return publicationResult(response, attempt)
}

/** Retry evidence for a retained completed publication without repeating the draft. */
export async function retryPublicationEvidence(
  token: string, key: string, publication: PublicationReceipt, evidence: ReviewEvidenceSummary,
) {
  const response = record(await api<unknown>(token, publicationPath(key), {
    body: { requestID: publication.requestID }, signal: AbortSignal.timeout(240_000),
  }))
  const next = parsePublicationReceipt(response.publication)
  if (next.requestID !== publication.requestID || next.commit !== publication.commit) {
    throw new Error("The publication receipt does not match this request.")
  }
  const summary = response.evidence === undefined || response.evidence === null ? null : parseEvidenceSummary(response.evidence)
  if (summary && (summary.commit !== evidence.commit || summary.tree !== evidence.tree)) {
    throw new Error("The publication evidence does not match this request.")
  }
  return { publication: next, evidence: summary }
}

function publicationResult(response: Record<string, unknown>, attempt: PublicationAttempt) {
  if (response.draftRejectionResolved === true && response.requestID === attempt.requestID) {
    return { resolved: DRAFT_REJECTION_RESOLVED }
  }
  const publication = parsePublicationReceipt(response.publication)
  if (publication.requestID !== attempt.requestID || publication.commit !== attempt.revision.commit) {
    throw new Error("The publication receipt does not match this request.")
  }
  const evidence = response.evidence === undefined || response.evidence === null ? null : parseEvidenceSummary(response.evidence)
  if (evidence && (evidence.commit !== attempt.revision.commit || evidence.tree !== attempt.revision.tree)) {
    throw new Error("The publication evidence does not match this request.")
  }
  return { publication, evidence }
}

export function reviewedPublicationSelection(review: WorkspaceReview, selection: WorkspaceRevisionSelection | null | undefined) {
  const { repository, head } = review
  if (!selection || !head || repository?.status !== "bound") return null
  return selection.bindingID === repository.bindingID && selection.base === repository.baseCommit &&
    selection.commit === head.commit && selection.tree === head.tree && selection.base !== selection.commit ? selection : null
}

export function alreadyPublished(review: WorkspaceReview, selection: WorkspaceRevisionSelection, receipt: PublicationReceipt | null) {
  if (!receipt || selection.remoteHead !== selection.commit) return false
  return receipt.commit === selection.commit && receipt.repository === review.repository?.repository &&
    receipt.branch === review.repository.workingBranch && receipt.baseBranch === review.repository.baseBranch
}

function storageKey(scope: string | null, conversation: string): string {
  if (!scope) throw new Error("This browser could not save publication recovery for this workspace.")
  return `${scope}.publication.${conversation}`
}

export function readPublicationAttempt(scope: string | null, conversation: string): PublicationAttempt | null {
  const stored = sessionStorage.getItem(storageKey(scope, conversation))
  return stored === null ? null : parseAttempt(JSON.parse(stored))
}

export function replacePublicationAttempt(scope: string | null, conversation: string, expected: string | undefined, next: PublicationAttempt | null) {
  const saved = readPublicationAttempt(scope, conversation)
  if (saved?.requestID !== expected) throw new Error("The saved publication changed. Reopen Review to check its status.")
  const key = storageKey(scope, conversation)
  try {
    if (next) sessionStorage.setItem(key, JSON.stringify(next))
    else sessionStorage.removeItem(key)
  } catch {
    throw new Error("This tab could not save publication recovery.")
  }
}

export function definitivePublicationRefusal(cause: unknown): boolean {
  if (!(cause instanceof ApiError) || !cause.details || typeof cause.details !== "object" || !("code" in cause.details)) return false
  return ["WORKSPACE_PUBLICATION_STALE", "WORKSPACE_PUBLICATION_CONFLICT", "WORKSPACE_PUBLICATION_REVIEW_REQUIRED", "INVALID_PUBLICATION"].includes(String(cause.details.code))
}
