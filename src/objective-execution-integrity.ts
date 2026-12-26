import { objectiveExecution, type ObjectiveExecution } from "./objective-execution"
import type { ObjectiveRecord } from "./objective-record"

function validReview(value: ObjectiveExecution, supersededAt?: number) {
  const { review, finishedAt } = value
  if (!review) return true
  return value.settlement === "settled" && review.expectedRevision === value.objectiveRevision &&
    review.turnID === value.turnID && review.replySHA256 === value.replySHA256 &&
    finishedAt !== null && review.reviewedAt >= finishedAt &&
    (supersededAt === undefined || review.reviewedAt <= supersededAt)
}

function validOutcome(value: ObjectiveExecution) {
  const { state, costUSD, settlement, finishedAt, authorizedAt } = value
  if (finishedAt !== null && (finishedAt <= 0 || finishedAt < authorizedAt)) return false
  if (state === "completed" || state === "failed") return finishedAt !== null && costUSD !== null
  return costUSD === null && settlement !== "settled" && (state !== "pending" || finishedAt === null)
}

function validResult(value: ObjectiveExecution, supersededAt?: number) {
  if (value.state !== "completed") return value.replySHA256 === null && value.review === null
  return value.replySHA256 !== null && validReview(value, supersededAt)
}

function plausibleOrder(value: ObjectiveExecution, original: ObjectiveRecord["current"], supersededAt?: number) {
  if (original.unresolvedDecisions.length || original.spendCeilingUSD < value.reservationUSD) return false
  return value.authorizedAt >= original.recordedAt && (supersededAt === undefined || value.authorizedAt <= supersededAt)
}

/**
 * Check chronology and consistency for an already scoped record. The server
 * must authenticate the owner and recompute the input, criteria and reply
 * digests from their original bytes. These fields alone never confer authority.
 */
export function validObjectiveExecution(value: ObjectiveExecution, record: ObjectiveRecord): boolean {
  const parsed = objectiveExecution.safeParse(value)
  if (!parsed.success) return false
  const execution = parsed.data
  const { objectiveRevision, current } = execution
  const revisions = [...record.history, record.current]
  const original = revisions[objectiveRevision - 1]
  const supersededAt = revisions[objectiveRevision]?.recordedAt
  if (!original || original.revision !== objectiveRevision || revisions.length !== record.current.revision) return false
  if (current !== (objectiveRevision === record.current.revision)) return false
  return plausibleOrder(execution, original, supersededAt) && validOutcome(execution) && validResult(execution, supersededAt)
}
