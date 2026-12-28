import { callJson, wasm } from "./runtime.js"

type Guard =
  | "request"
  | "config"
  | "coordinator"
  | "row"
  | "collector"
  | "machine"
  | "persist"
  | "active"
  | "cancelJob"
  | "cancelState"
  | "unissued"
  | "proof"
  | "issued"
  | "proofClaim"
  | "observe"

interface Facts {
  guard: { check: Guard; valid: boolean }
  start: { exists: boolean; sameJob: boolean }
  snapshot: { digest: boolean; tree: boolean; commit: boolean }
  profile: { image: boolean; hash: boolean }
  handoff: { cancelled: boolean; matchingBundle: boolean; accepted: boolean }
  prepare: { sameJob: boolean; claimChanged: boolean; bundled: boolean }
  slot: { busy: boolean; conflict: boolean }
  capture: { queued: boolean; hasResult: boolean }
  completion: { hasProof: boolean; sameProof: boolean }
  unverified: { cancelled: boolean; hasResult: boolean; hasProof: boolean; hasOutcome: boolean }
  settle: { sameJob: boolean; hasProof: boolean }
}

interface Action {
  guard: "continue"
  start: "skip" | "enqueue"
  snapshot: "continue"
  profile: "continue"
  handoff: "decline" | "issue" | "check" | "capture"
  prepare: "skip" | "reserve"
  slot: "queued" | "stale" | "owner"
  capture: "capture" | "skip"
  completion: "skip" | "store"
  unverified: "skip" | "continue"
  settle: "continue"
}

export function stowPlan<K extends keyof Facts>(op: K, facts: Facts[K]): Action[K] {
  const result = callJson<{ error: string } | { action: Action[K] }>({ op, ...facts }, wasm.stow_native_writer_plan)
  if ("error" in result) throw new Error(result.error)
  return result.action
}

export function requireStow(check: Guard, condition: unknown): asserts condition {
  stowPlan("guard", { check, valid: !!condition })
}
