import { policyBackend as backend } from "../blood/api-policy"
import { normalizeNativeWriterEdits } from "../native-writer-edits"
import type { NativeExecutionSample } from "./native-execution-usage"
import type { NativeWriterJob, NativeWriterObservation } from "./turn-native-writer"

type RecordValue = Record<string, unknown>
type Post = (operation: string, payload: RecordValue) => Promise<unknown>
type ErrorResult = { ok: false; error: string }
type UsageResult = { ok: true; sample: NativeExecutionSample | null } | ErrorResult
type InspectSetup = { ok: true; passed: boolean; payload: RecordValue; digest: string } | ErrorResult

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertFailureReason(reason: unknown) {
  if (typeof reason !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(reason)) {
    throw new Error("Native writer failure reason is missing or invalid")
  }
}

// Blood checks the machine, reservation and stop witness. Keep the byte arrays
// out of JSON and certify them with the same exact-change policy as Stow.
function pinnedProof(job: NativeWriterJob, proof: unknown) {
  if (!record(proof)) throw new Error("Native machine proof differs from the pinned input")
  const row = proof.publication
  const publication = record(row) ? row : undefined
  const evidence = publication ? { ...proof, publication: { ...publication, edits: undefined } } : proof
  const setup = backend.nativeWriterInspectSetup<InspectSetup>({ job, proof: evidence })
  if (!setup.ok) throw new Error(setup.error)
  if (!setup.passed) {
    assertFailureReason(proof.reason)
    return { ...setup, evidence, passed: false as const }
  }
  const { edits, editsSHA256 } = normalizeNativeWriterEdits(job.paths, publication?.edits)
  if (publication?.editsSHA256 !== editsSHA256) {
    throw new Error("Native writer exact-change digest does not match its grant")
  }
  return { ...setup, evidence, passed: true as const, edits }
}

export function reviewNativeWriterEdits(job: NativeWriterJob, proof: unknown) {
  const pinned = pinnedProof(job, proof)
  if (!pinned.passed) throw new Error("No verified native changes")
  return pinned.edits
}

/** Produce usage only when the trusted collector retained the exact QEMU start and stop times. */
export function nativeWriterUsageSample(job: NativeWriterJob, proof: unknown,
  expectedMachineIdentitySHA256: string): NativeExecutionSample | undefined {
  const { evidence } = pinnedProof(job, proof)
  const result = backend.nativeWriterUsageSample<UsageResult>({
    job, proof: evidence, expectedMachineIdentitySHA256,
  })
  if (!result.ok) throw new Error(result.error)
  return result.sample ?? undefined
}

type SettlementInput = { job: NativeWriterJob; decision: "publish" | "discard"; proof: unknown; post: Post }

export function validateNativeWriterProof(job: NativeWriterJob, proof: unknown): "passed" | "failed" {
  return pinnedProof(job, proof).passed ? "passed" : "failed"
}

export async function inspectNativeWriterSettlement({ job, proof, post, decision }: SettlementInput): Promise<NativeWriterObservation> {
  const setup = pinnedProof(job, proof)
  const receipt = await post("workspace-inspect-native-writer", setup.payload)
  return backend.nativeWriterInspectResult<NativeWriterObservation>({
    job, passed: setup.passed, decision, receipt, digest: setup.digest,
  })
}

/** The private machine verifier supplies this proof. This function independently checks
 * the public grant and passes only verified, scoped fields to the selected Stow workspace. */
export async function settleNativeWriterProof(input: SettlementInput): Promise<NativeWriterObservation> {
  const { job, decision, post } = input
  const pinned = pinnedProof(job, input.proof)
  if (decision === "discard") {
    const receipt = await post("workspace-abort-native-writer", { ...pinned.payload, outcome: "failed" })
    return backend.nativeWriterDiscarded<NativeWriterObservation>({ job, receipt, digest: pinned.digest })
  }
  if (!pinned.passed) throw new Error("Cannot publish failed native output")
  const receipt = await post("workspace-publish-native-edits", { ...pinned.payload, edits: pinned.edits })
  return backend.nativeWriterPublished<NativeWriterObservation>({ job, receipt })
}
