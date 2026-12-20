import { CHECK_UUID } from "../workspace-check-dispatch"
import { nativeWriterIntentSHA256 } from "../native-writer-intent"
import { normalizeNativeWriterEdits, type NormalizedNativeWriterEdit } from "../native-writer-edits"
import type { NativeExecutionSample } from "./native-execution-usage"
import type { NativeWriterJob, NativeWriterObservation } from "./turn-native-writer"

type RecordValue = Record<string, unknown>
type Post = (operation: string, payload: RecordValue) => Promise<unknown>

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }

function proofFacts(proof: RecordValue): RecordValue | undefined {
  return record(proof.facts) ? proof.facts : proof
}

function machineMatches(job: NativeWriterJob, proof: RecordValue): boolean {
  const facts = proofFacts(proof)
  return Boolean(facts && record(facts.identity) && facts.identity.imageID === job.request.imageID && hash(facts.identity.identityHash) &&
    facts.inputTree === job.treeOID && facts.snapshotSHA256 === job.snapshotSHA256)
}

function correctReservation(job: NativeWriterJob, row: RecordValue, machine: string) {
  return row.jobID === job.requestID && row.expectedRevision === job.inputRevision && row.candidateRevisionID === job.candidateRevision &&
    typeof row.fence === "number" && Number.isSafeInteger(row.fence) && row.fence > 0 &&
    row.intentSHA256 === nativeWriterIntentSHA256({ expectedRevision: job.inputRevision, candidateRevisionID: job.candidateRevision,
      request: job.request, machine, snapshotSHA256: job.snapshotSHA256, allowedPaths: job.paths })
}

function stopMatches(job: NativeWriterJob, row: RecordValue, stop: unknown): stop is RecordValue {
  return record(stop) && stop.verified === true && stop.vmStarted === true && stop.qemuStopped === true && stop.cleanupConfirmed === true &&
    stop.jobID === job.requestID && stop.expectedRevision === job.inputRevision && stop.candidateRevisionID === job.candidateRevision &&
    stop.fence === row.fence && hash(stop.identitySHA256)
}

function proofVariant(proof: RecordValue) {
  const passed = proof.publication !== undefined
  const row = passed ? proof.publication : proof.failure
  if (!record(row) || (passed && proof.failure !== undefined) || (!passed && (row.outcome !== "failed" || row.edits !== undefined))) {
    throw new Error("Invalid native machine settlement proof")
  }
  return { passed, row }
}

function certifiedEdits(job: NativeWriterJob, row: RecordValue, value: unknown): NormalizedNativeWriterEdit[] {
  const { edits, editsSHA256 } = normalizeNativeWriterEdits(job.paths, value)
  if (!hash(row.editsSHA256) || row.editsSHA256 !== editsSHA256) {
    throw new Error("Native writer exact-change digest does not match its grant")
  }
  return edits
}

function proofStopEvidence(job: NativeWriterJob, facts: RecordValue, row: RecordValue): RecordValue {
  if (!record(facts.identity) || !hash(facts.identity.identityHash) || !correctReservation(job, row, facts.identity.identityHash) ||
    !stopMatches(job, row, row.verifiedStopEvidence)) throw new Error("Native writer stop proof does not match its reservation")
  return row.verifiedStopEvidence
}

function validFailureReason(value: unknown) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value)
}

function pinnedProof(job: NativeWriterJob, proof: unknown) {
  if (!record(proof) || !machineMatches(job, proof)) throw new Error("Native machine proof differs from the pinned input")
  const facts = proofFacts(proof)
  if (!facts) throw new Error("Native machine facts are unavailable")
  const { passed, row } = proofVariant(proof)
  const verifiedStopEvidence = proofStopEvidence(job, facts, row)
  if (!passed && !validFailureReason((proof as RecordValue).reason)) {
    throw new Error("Native writer failure reason is missing or invalid")
  }
  const { jobID, expectedRevision, candidateRevisionID, intentSHA256, fence } = row
  const payload = { jobID, expectedRevision, candidateRevisionID, intentSHA256, fence, verifiedStopEvidence }
  if (!passed) return { passed: false as const, facts, payload }
  return { passed: true as const, edits: certifiedEdits(job, row, row.edits), facts, payload }
}

export function reviewNativeWriterEdits(job: NativeWriterJob, proof: unknown) {
  const pinned = pinnedProof(job, proof)
  if (!pinned.passed) throw new Error("No verified native changes")
  return pinned.edits
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string") throw new Error("Native writer timing evidence is invalid")
  const parsed = Date.parse(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || new Date(parsed).toISOString() !== value) {
    throw new Error("Native writer timing evidence is invalid")
  }
  return parsed
}

/** Produce usage only when the trusted collector retained the exact QEMU start and stop times. */
export function nativeWriterUsageSample(job: NativeWriterJob, proof: unknown,
  expectedMachineIdentitySHA256: string): NativeExecutionSample | undefined {
  const { facts, payload } = pinnedProof(job, proof)
  if (!record(facts.identity) || facts.identity.identityHash !== expectedMachineIdentitySHA256) {
    throw new Error("Native writer meter identity differs from its pinned machine")
  }
  const hasStart = Object.hasOwn(facts, "startedAt")
  const hasStop = Object.hasOwn(facts, "stoppedAt")
  if (!hasStart && !hasStop) return undefined
  if (hasStart !== hasStop) throw new Error("Native writer timing evidence is incomplete")
  const startedAt = timestamp(facts.startedAt)
  const stoppedAt = timestamp(facts.stoppedAt)
  if (startedAt === undefined || stoppedAt === undefined) throw new Error("Native writer timing evidence is incomplete")
  if (stoppedAt < startedAt) throw new Error("Native writer stop precedes its start")
  return { state: "measured", startedAt, stoppedAt, machineIdentitySHA256: expectedMachineIdentitySHA256,
    receiptSHA256: payload.verifiedStopEvidence.identitySHA256 as string }
}

function discarded(job: NativeWriterJob, receipt: unknown, digest: unknown): NativeWriterObservation {
  if (record(receipt) && receipt.status === "failed" && receipt.candidateRevision === job.candidateRevision &&
    receipt.parentRevision === job.inputRevision && receipt.identitySHA256 === digest) return { status: "discarded" }
  return { status: "unknown" }
}

function published(job: NativeWriterJob, receipt: unknown): NativeWriterObservation {
  if (!record(receipt) || receipt.parentRevision !== job.inputRevision) return { status: "unknown" }
  if (receipt.status === "committed" && receipt.revisionID === job.candidateRevision) return { status: "published", revisionID: job.candidateRevision }
  if (receipt.status === "conflict" && receipt.candidateRevision === job.candidateRevision &&
    typeof receipt.headRevision === "string" && CHECK_UUID.test(receipt.headRevision)) return { status: "conflict", candidateRevision: job.candidateRevision }
  return { status: "unknown" }
}

type SettlementInput = { job: NativeWriterJob; decision: "publish" | "discard"; proof: unknown; post: Post }

export function validateNativeWriterProof(job: NativeWriterJob, proof: unknown): "passed" | "failed" {
  return pinnedProof(job, proof).passed ? "passed" : "failed"
}

export async function inspectNativeWriterSettlement({ job, proof, post, decision }: SettlementInput): Promise<NativeWriterObservation> {
  const { passed, payload } = pinnedProof(job, proof)
  const receipt = await post("workspace-inspect-native-writer", payload)
  if (!record(receipt)) return { status: "unknown" }
  if (receipt.status === "stopped") return { status: "stopped", outcome: passed ? "passed" : "failed" }
  if (receipt.status === "publishing" && decision === "publish") return { status: "settling", decision }
  if (receipt.status === "discarding" && decision === "discard") return { status: "settling", decision }
  return decision === "publish" ? published(job, receipt) : discarded(job, receipt, payload.verifiedStopEvidence.identitySHA256)
}

/** The private machine verifier supplies this proof. This function independently checks
 * the public grant and passes only verified, scoped fields to the selected Stow workspace. */
export async function settleNativeWriterProof(input: SettlementInput): Promise<NativeWriterObservation> {
  const { job, decision, post } = input
  const pinned = pinnedProof(job, input.proof)
  if (decision === "discard") {
    const receipt = await post("workspace-abort-native-writer", { ...pinned.payload, outcome: "failed" })
    return discarded(job, receipt, pinned.payload.verifiedStopEvidence.identitySHA256)
  }
  if (!pinned.passed) throw new Error("Cannot publish failed native output")
  const receipt = await post("workspace-publish-native-edits", { ...pinned.payload, edits: pinned.edits })
  return published(job, receipt)
}
