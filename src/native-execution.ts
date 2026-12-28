/** Machine evidence and its caller-visible projection; the projection runs in blood/backend/native_execution.blood. */
import { policyBackend as backend } from "./blood/api-policy"

export type NativeExecutionSample =
  | { state: "pending" }
  | { state: "not_started" }
  | { state: "measured"; startedAt: number; stoppedAt: number; machineIdentitySHA256: string; receiptSHA256: string }

export interface NativeExecutionSummary {
  state: NativeExecutionSample["state"]
  starts: number | null
  activeMs: number | null
  costUSD: number | null
}

export function summarizeNativeExecution(sample: NativeExecutionSample): NativeExecutionSummary {
  return backend.summarizeNativeExecution(sample)
}
