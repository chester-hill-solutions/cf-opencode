import { CHECK_UUID } from "../workspace-check-dispatch"
import { nativeWriterIntentSHA256 } from "../native-writer-intent"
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

function pinnedProof(job: NativeWriterJob, proof: unknown) {
  if (!record(proof) || !machineMatches(job, proof)) throw new Error("Native machine proof differs from the pinned input")
  const facts = proofFacts(proof)
  if (!facts) throw new Error("Native machine facts are unavailable")
  const { passed, row } = proofVariant(proof)
  if (!record(facts.identity) || !hash(facts.identity.identityHash) || !correctReservation(job, row, facts.identity.identityHash) ||
    !stopMatches(job, row, row.verifiedStopEvidence)) throw new Error("Native writer stop proof does not match its reservation")
  const { jobID, expectedRevision, candidateRevisionID, intentSHA256, fence, verifiedStopEvidence } = row
  return { passed, edits: row.edits, facts, payload: { jobID, expectedRevision, candidateRevisionID, intentSHA256, fence, verifiedStopEvidence } }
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

function byteFile(edit: RecordValue): edit is RecordValue & { data: number[]; executable: boolean } {
  return typeof edit.executable === "boolean" && Object.keys(edit).length === 3 && Array.isArray(edit.data) && edit.data.length <= 256 * 1024 &&
    edit.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
}

function grantedEdits(paths: readonly string[], value: unknown) {
  if (!Array.isArray(value) || value.length > paths.length || value.length > 32) throw new Error("Native change count exceeds the workspace grant")
  const seen = new Set<string>()
  let bytes = 0
  return value.map((edit: unknown) => {
    if (!record(edit) || typeof edit.path !== "string" || !paths.includes(edit.path) || seen.has(edit.path)) throw new Error("Native change is outside the workspace grant")
    seen.add(edit.path)
    if (edit.delete === true && Object.keys(edit).length === 2) return { path: edit.path, delete: true }
    if (!byteFile(edit)) throw new Error("Invalid native file output")
    bytes += edit.data.length
    if (bytes > 1024 * 1024) throw new Error("Native output exceeds the workspace limit")
    return { path: edit.path, data: Uint8Array.from(edit.data), executable: edit.executable }
  })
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
  const { passed, edits } = pinnedProof(job, proof)
  if (passed) grantedEdits(job.paths, edits)
  return passed ? "passed" : "failed"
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
  const { passed, edits, payload } = pinnedProof(job, input.proof)
  if (decision === "discard") {
    const receipt = await post("workspace-abort-native-writer", { ...payload, outcome: "failed" })
    return discarded(job, receipt, payload.verifiedStopEvidence.identitySHA256)
  }
  if (!passed) throw new Error("Cannot publish failed native output")
  const receipt = await post("workspace-publish-native-edits", { ...payload, edits: grantedEdits(job.paths, edits) })
  return published(job, receipt)
}
