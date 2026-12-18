import type { WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRevisionSelection } from "../workspace-revision"
import type { WorkspaceReviewCheck } from "../workspace-review"
import { upsertPullRequestComment, type PublicationReceipt } from "../workspace-publication"
import {
  classifyReviewEvidenceFailure, composeReviewEvidence, formatReviewEvidenceComment, parseReviewEvidenceRecord,
  reviewEvidenceMarker, reviewEvidenceRevisionMarker, summarizeReviewEvidence,
  type ReviewEvidenceCapability, type ReviewEvidenceCheck, type ReviewEvidenceRecord, type ReviewEvidenceSummary,
} from "../workspace-review-evidence"

export const EVIDENCE_KEY = "workspaceReviewEvidence"
export const EVIDENCE_HISTORY_LIMIT = 8

export interface EvidenceStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

export interface WorkspacePublishEvidenceDeps {
  storage: EvidenceStorage
  reviewChecks?(binding: WorkspaceRepositoryReceipt): Promise<WorkspaceReviewCheck[]>
  evidenceCapability?(repository: string): Promise<ReviewEvidenceCapability | undefined>
  evidenceFetcher?: typeof fetch
  token(repository: string): Promise<string | undefined>
  now(): number
}

export interface EvidenceCapabilityState {
  known: boolean
  capability?: ReviewEvidenceCapability
}

export function isRetainedEvidenceHistory(value: unknown): boolean {
  return Array.isArray(value) && value.length <= EVIDENCE_HISTORY_LIMIT &&
    value.every((entry) => {
      try { return Boolean(parseReviewEvidenceRecord(entry)) } catch { return false }
    })
}

function evidenceRecordChanged(stored: unknown, parsed: ReviewEvidenceRecord): boolean {
  try { return JSON.stringify(stored) !== JSON.stringify(parsed) } catch { return true }
}

async function readEvidenceRecords(
  storage: Pick<EvidenceStorage, "get"> & Partial<Pick<EvidenceStorage, "put">>,
): Promise<ReviewEvidenceRecord[]> {
  const saved = await storage.get<unknown>(EVIDENCE_KEY)
  if (!Array.isArray(saved)) return []
  const records: ReviewEvidenceRecord[] = []
  let changed = false
  for (const entry of saved) {
    try {
      const parsed = parseReviewEvidenceRecord(entry)
      records.push(parsed)
      if (evidenceRecordChanged(entry, parsed)) changed = true
    } catch { /* Malformed retained evidence is ignored, never trusted. */ }
  }
  if (changed && typeof storage.put === "function") await storage.put(EVIDENCE_KEY, records).catch(() => {})
  return records
}

async function saveEvidenceRecord(
  storage: EvidenceStorage, records: ReviewEvidenceRecord[], next: ReviewEvidenceRecord,
): Promise<void> {
  const others = records.filter((record) => record.requestID !== next.requestID)
  await storage.put(EVIDENCE_KEY, [next, ...others].slice(0, EVIDENCE_HISTORY_LIMIT))
}

function evidenceCheck(check: WorkspaceReviewCheck): ReviewEvidenceCheck {
  const base = { requestID: check.requestID, argv: [...check.argv], status: check.status }
  if (!check.result) {
    return { ...base, outcome: null, exitCode: null, finishedAt: null, provenance: null, cleanup: null }
  }
  const { outcome, exitCode, finishedAt, provenance, cleanup } = check.result
  return { ...base, outcome, exitCode, finishedAt, provenance, cleanup }
}

async function composeEvidence(
  deps: WorkspacePublishEvidenceDeps, binding: WorkspaceRepositoryReceipt,
  revision: WorkspaceRevisionSelection, receipt: PublicationReceipt,
): Promise<ReviewEvidenceRecord> {
  const base = {
    requestID: receipt.requestID, repository: receipt.repository, branch: receipt.branch,
    baseBranch: receipt.baseBranch, base: revision.base, commit: revision.commit, tree: revision.tree,
    pullRequest: receipt.pullRequest, publishedAt: receipt.publishedAt, now: deps.now(),
  }
  let retained: WorkspaceReviewCheck[] | undefined
  try { retained = await deps.reviewChecks?.(binding) } catch { retained = undefined }
  const checks = (retained ?? [])
    .filter((check) => check.commit === revision.commit && check.tree === revision.tree)
    .map(evidenceCheck)
  const checksState = retained === undefined ? "unavailable" as const : "available" as const
  try {
    return composeReviewEvidence({ ...base, checksState, checks })
  } catch {
    // Retained rows that fail validation degrade to an honest unavailable record.
    return composeReviewEvidence({ ...base, checksState: "unavailable", checks: [] })
  }
}

export async function resolveEvidenceCapability(
  deps: Pick<WorkspacePublishEvidenceDeps, "evidenceCapability">, binding: WorkspaceRepositoryReceipt,
): Promise<ReviewEvidenceCapability | undefined> {
  if (!deps.evidenceCapability) return undefined
  try { return await deps.evidenceCapability(binding.repository) } catch { return undefined }
}

export async function evidenceCapabilityState(
  deps: Pick<WorkspacePublishEvidenceDeps, "evidenceCapability">, repository: string,
): Promise<EvidenceCapabilityState> {
  if (!deps.evidenceCapability) return { known: false }
  try {
    const capability = await deps.evidenceCapability(repository)
    return capability ? { known: true, capability } : { known: true }
  } catch { return { known: true } }
}

export function disabledEvidenceSummary(
  receipt: PublicationReceipt, revision: Pick<WorkspaceRevisionSelection, "commit" | "tree">,
): ReviewEvidenceSummary {
  return { state: "disabled", commit: revision.commit, tree: revision.tree, commentURL: null }
}

function sameRevision(record: ReviewEvidenceRecord, revision: WorkspaceRevisionSelection, receipt: PublicationReceipt): boolean {
  return record.repository === receipt.repository && record.pullRequest.number === receipt.pullRequest.number &&
    record.pullRequest.url === receipt.pullRequest.url && record.base === revision.base &&
    record.commit === revision.commit && record.tree === revision.tree
}

async function deliverEvidence(input: {
  deps: WorkspacePublishEvidenceDeps
  binding: WorkspaceRepositoryReceipt
  revision: WorkspaceRevisionSelection
  receipt: PublicationReceipt
  token: string
  capability: ReviewEvidenceCapability
}): Promise<ReviewEvidenceSummary> {
  const { deps, binding, revision, receipt, token, capability } = input
  const records = await readEvidenceRecords(deps.storage).catch(() => [])
  const existing = records.find((record) => record.requestID === receipt.requestID &&
    record.commit === revision.commit && record.tree === revision.tree)
  const revisionRecords = records.filter((record) => sameRevision(record, revision, receipt))
  let record = existing ?? await composeEvidence(deps, binding, revision, receipt)
  const existingCommentID = existing?.commentID ?? revisionRecords.find((entry) => entry.commentID !== null)?.commentID ?? null
  const aliases = new Set<string>([reviewEvidenceRevisionMarker(record.base, record.commit, record.tree)])
  for (const other of revisionRecords) {
    if (other.requestID !== record.requestID) aliases.add(reviewEvidenceMarker(other.requestID, other.commit))
  }
  aliases.delete(reviewEvidenceMarker(record.requestID, record.commit))
  record = {
    ...record, delivery: "pending", failureReason: null, commentID: existingCommentID,
    attempts: record.attempts + 1, updatedAt: deps.now(),
  }
  await saveEvidenceRecord(deps.storage, records, record).catch(() => {})
  try {
    const comment = await upsertPullRequestComment({
      repository: receipt.repository, pullNumber: receipt.pullRequest.number, token,
      marker: reviewEvidenceMarker(record.requestID, record.commit),
      aliases: [...aliases],
      ...(existingCommentID === null ? {} : { existingID: existingCommentID }),
      author: capability.login,
      body: formatReviewEvidenceComment(record), fetcher: deps.evidenceFetcher,
    })
    record = {
      ...record, delivery: "delivered", failureReason: null,
      commentID: comment.id, commentURL: comment.url, updatedAt: deps.now(),
    }
  } catch (error) {
    record = {
      ...record, delivery: "failed", failureReason: classifyReviewEvidenceFailure(error),
      updatedAt: deps.now(),
    }
  }
  await saveEvidenceRecord(deps.storage, records, record).catch(() => {})
  return summarizeReviewEvidence(record)
}

/** Deliver evidence after a newly completed publication, independently of its receipt. */
export async function startEvidenceDelivery(input: {
  deps: WorkspacePublishEvidenceDeps
  binding: WorkspaceRepositoryReceipt
  revision: WorkspaceRevisionSelection
  receipt: PublicationReceipt
  token: string
}): Promise<ReviewEvidenceSummary> {
  const { deps, binding, revision, receipt, token } = input
  const capability = await resolveEvidenceCapability(deps, binding)
  if (!capability?.enabled) return disabledEvidenceSummary(receipt, revision)
  return deliverEvidence({ deps, binding, revision, receipt, token, capability })
}

/** Resume a completed publication or retry evidence without touching the draft receipt. */
export async function resumeEvidenceDelivery(input: {
  deps: WorkspacePublishEvidenceDeps
  binding: WorkspaceRepositoryReceipt
  revision: WorkspaceRevisionSelection
  receipt: PublicationReceipt
}): Promise<ReviewEvidenceSummary> {
  const { deps, binding, revision, receipt } = input
  const records = await readEvidenceRecords(deps.storage).catch(() => [])
  const existing = records.find((record) => record.requestID === receipt.requestID)
  if (existing?.delivery === "delivered" && existing.commit === revision.commit && existing.tree === revision.tree) {
    return summarizeReviewEvidence(existing)
  }
  const capability = await resolveEvidenceCapability(deps, binding)
  if (!capability?.enabled) return disabledEvidenceSummary(receipt, revision)
  const token = await deps.token(binding.repository).catch(() => undefined)
  if (!token) {
    const pending = existing ?? await composeEvidence(deps, binding, revision, receipt)
    if (!existing) await saveEvidenceRecord(deps.storage, records, pending).catch(() => {})
    return summarizeReviewEvidence(pending)
  }
  return deliverEvidence({ deps, binding, revision, receipt, token, capability })
}

function matchesEvidenceRecord(record: ReviewEvidenceRecord, receipt: PublicationReceipt, tree?: string): boolean {
  return record.commit === receipt.commit && record.repository === receipt.repository &&
    record.branch === receipt.branch && record.baseBranch === receipt.baseBranch &&
    record.pullRequest.number === receipt.pullRequest.number && record.pullRequest.url === receipt.pullRequest.url &&
    (tree === undefined || record.tree === tree)
}

function retainedEvidenceSummary(
  record: ReviewEvidenceRecord, receipt: PublicationReceipt,
  revision: Pick<WorkspaceRevisionSelection, "commit" | "tree"> | undefined, state: EvidenceCapabilityState,
): ReviewEvidenceSummary | null {
  if (!matchesEvidenceRecord(record, receipt, revision?.tree)) return null
  if (record.delivery === "delivered" || !state.known || state.capability?.enabled) return summarizeReviewEvidence(record)
  return revision ? disabledEvidenceSummary(receipt, revision) : summarizeReviewEvidence(record)
}

export async function publicationEvidenceSummary(input: {
  storage: Pick<EvidenceStorage, "get"> & Partial<Pick<EvidenceStorage, "put">>
  binding: WorkspaceRepositoryReceipt
  receipt: PublicationReceipt
  revision: Pick<WorkspaceRevisionSelection, "commit" | "tree"> | undefined
  capability: EvidenceCapabilityState
}): Promise<ReviewEvidenceSummary | null> {
  const { storage, binding, receipt, revision, capability } = input
  if (receipt.repository !== binding.repository || receipt.branch !== binding.workingBranch ||
      receipt.baseBranch !== binding.baseBranch) return null
  const records = await readEvidenceRecords(storage)
  const record = records.find((entry) => entry.requestID === receipt.requestID)
  const summary = record ? retainedEvidenceSummary(record, receipt, revision, capability) : null
  if (summary) return summary
  if (!capability.known || !revision) return null
  if (capability.capability?.enabled) {
    return { state: "pending", commit: revision.commit, tree: revision.tree, commentURL: null }
  }
  return disabledEvidenceSummary(receipt, revision)
}
