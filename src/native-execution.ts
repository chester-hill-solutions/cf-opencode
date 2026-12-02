/** Machine evidence and its caller-visible projection are shared with non-Worker clients. */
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
  if (sample.state === "pending") return { state: "pending", starts: null, activeMs: null, costUSD: null }
  if (sample.state === "not_started") return { state: "not_started", starts: 0, activeMs: 0, costUSD: 0 }
  return { state: "measured", starts: 1, activeMs: sample.stoppedAt - sample.startedAt, costUSD: null }
}
