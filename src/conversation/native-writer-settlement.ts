import { backend } from "../blood/backend"
import type { NativeExecutionSample } from "./native-execution-usage"
import type { NativeWriterJob, NativeWriterObservation } from "./turn-native-writer"

type RecordValue = Record<string, unknown>
type Post = (operation: string, payload: RecordValue) => Promise<unknown>
type ErrorResult = { ok: false; error: string }
type ValidateResult = { ok: true; outcome: "passed" | "failed" } | ErrorResult
type UsageResult = { ok: true; sample: NativeExecutionSample | null } | ErrorResult
type InspectSetup = { ok: true; passed: boolean; payload: RecordValue; digest: string } | ErrorResult
type SettleSetup =
  | { ok: true; operation: string; payload: RecordValue; digest: string }
  | ErrorResult
type BloodEdit = { path: string; delete?: true; data?: number[]; executable?: boolean }

function materializePayload(operation: string, payload: RecordValue): RecordValue {
  if (operation !== "workspace-publish-native-edits" || !Array.isArray(payload.edits)) return payload
  const edits = payload.edits.map((raw) => {
    const edit = raw as BloodEdit
    return Array.isArray(edit.data) ? { ...edit, data: Uint8Array.from(edit.data) } : edit
  })
  return { ...payload, edits }
}

/** Produce usage only when the trusted collector retained the exact QEMU start and stop times. */
export function nativeWriterUsageSample(job: NativeWriterJob, proof: unknown,
  expectedMachineIdentitySHA256: string): NativeExecutionSample | undefined {
  const result = backend.nativeWriterUsageSample<UsageResult>({
    job, proof, expectedMachineIdentitySHA256,
  })
  if (!result.ok) throw new Error(result.error)
  return result.sample ?? undefined
}

type SettlementInput = { job: NativeWriterJob; decision: "publish" | "discard"; proof: unknown; post: Post }

export function validateNativeWriterProof(job: NativeWriterJob, proof: unknown): "passed" | "failed" {
  const result = backend.nativeWriterValidateProof<ValidateResult>({ job, proof })
  if (!result.ok) throw new Error(result.error)
  return result.outcome
}

export async function inspectNativeWriterSettlement({ job, proof, post, decision }: SettlementInput): Promise<NativeWriterObservation> {
  const setup = backend.nativeWriterInspectSetup<InspectSetup>({ job, proof })
  if (!setup.ok) throw new Error(setup.error)
  const receipt = await post("workspace-inspect-native-writer", setup.payload)
  return backend.nativeWriterInspectResult<NativeWriterObservation>({
    job, passed: setup.passed, decision, receipt, digest: setup.digest,
  })
}

/** The private machine verifier supplies this proof. This function independently checks
 * the public grant and passes only verified, scoped fields to the selected Stow workspace. */
export async function settleNativeWriterProof(input: SettlementInput): Promise<NativeWriterObservation> {
  const { job, decision, post } = input
  const setup = backend.nativeWriterSettleSetup<SettleSetup>({ job, proof: input.proof, decision })
  if (!setup.ok) throw new Error(setup.error)
  const payload = materializePayload(setup.operation, setup.payload)
  const receipt = await post(setup.operation, payload)
  if (decision === "discard") {
    return backend.nativeWriterDiscarded<NativeWriterObservation>({ job, receipt, digest: setup.digest })
  }
  return backend.nativeWriterPublished<NativeWriterObservation>({ job, receipt })
}
