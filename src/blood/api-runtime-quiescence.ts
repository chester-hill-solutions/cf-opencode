import type { ReconciliationQuiescenceJson } from "./types.js"
import { callJson, wasm } from "./runtime.js"

type VerifiedProof = {
  [K in keyof ReconciliationQuiescenceJson]: ReconciliationQuiescenceJson[K] extends boolean ? true : ReconciliationQuiescenceJson[K]
}

type Evidence =
  | { stage: "start" | "timeout" | "generation" | "stable" | "session" | "context" | "permissions" | "forms" | "json"; valid: boolean }
  | { stage: "inbox"; valid: boolean; occupied: boolean }
  | { stage: "permission"; valid: boolean; matches: boolean }
  | { stage: "form"; valid: boolean; stringID: boolean }
  | { stage: "detail"; valid: boolean; sameSession: boolean; hasState: boolean; pending: boolean; answered: boolean; cancelled: boolean }
  | { stage: "failure"; aborted: boolean; known: boolean }

export const runtimeQuiescenceBackend = {
  runtimeQuiescenceTimeout(value?: number): number {
    return wasm.runtime_quiescence_timeout(+(value ?? Infinity))
  },
  runtimeQuiescenceError(evidence: Evidence): string {
    return callJson(evidence, wasm.runtime_quiescence)
  },
  runtimeQuiescenceProof(): VerifiedProof {
    return callJson({ stage: "proof" }, wasm.runtime_quiescence)
  },
}
