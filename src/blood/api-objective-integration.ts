import { z } from "zod"
import type { ObjectiveEvidenceOutputJson } from "./types.js"
import { callJson, wasm } from "./runtime.js"

export interface ObjectiveIntegrationWasmExports {
  review_objective_integration(input: number, length: number, out: number, outLength: number): number
}

// Keep Zod's ordered get/has operations, including nested arrays and inherited
// fields. Only bounded primitives cross the ABI; never serialize caller objects.
const id = z.string().max(64)
const candidate = z.object({
  commit: id, tree: id, consumerTree: id, contractSHA256: id, checkerSHA256: id,
})
const observed = candidate.extend({
  consumerInputSHA256: id, accepted: z.boolean(), findings: z.array(z.string()),
})
const history = z.array(observed)

export type ObjectiveCandidate = z.infer<typeof candidate>
export type ObjectiveCheck = z.infer<typeof observed>

type Decision =
  | { readonly status: "unknown"; readonly reason: "missing_evidence"; readonly path: readonly [] }
  | { readonly status: "unknown"; readonly reason: "checker_changed"; readonly path: readonly [] }
  | { readonly status: "stale"; readonly reason: "candidate_changed"; readonly path: readonly ["integration"] }
  | {
    status: ObjectiveEvidenceOutputJson["status"]
    reason: ObjectiveEvidenceOutputJson["reason"]
    path: readonly string[]
    cause: string | null
  }

export function reviewObjectiveIntegration(current: ObjectiveCandidate, checks: readonly ObjectiveCheck[]): Decision {
  const expected = candidate.safeParse(current)
  const recorded = history.safeParse(checks)
  // A fifth entry is sufficient to preserve overflow after reading the full input.
  const input = expected.success && recorded.success ? {
    current: expected.data,
    checks: recorded.data.slice(0, 5).map(({ consumerInputSHA256, accepted, findings, ...candidate }) =>
      ({ candidate, consumerInputSHA256, accepted, findings: findings.length })),
  } : null
  const result = callJson<Decision | string>(input, wasm.review_objective_integration)
  if (typeof result === "string") throw new Error(result)
  return result
}
