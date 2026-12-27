import { turnsBackend as backend } from "./blood/api-turns"

/**
 * One already-scoped objective snapshot. No reads, scheduling or publication decisions.
 * Compare built-from revisions, then propagate contradictions to consumers.
 * Reference semantics: https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/src/product/invalidation.mjs
 * Fact IDs name artifacts or contracts, independent of file overlap or task ordering.
 */
export interface ObjectiveRevision {
  readonly id: string
  readonly revision: string
}

/** Omission means unobserved. A null input revision records a confirmed absence. */
export type ObjectiveEvidenceFact =
  | (ObjectiveRevision & { readonly kind: "output" })
  | { readonly id: string; readonly kind: "input"; readonly revision: string | null }

export interface ObjectiveEvidenceReceipt {
  readonly id: string
  readonly output: ObjectiveRevision
  readonly builtFrom: readonly ObjectiveRevision[]
  /** Only the caller's independent successful check can supply verified evidence. */
  readonly source: "declared" | "observed" | "verified" | "unknown"
}

export interface ObjectiveEvidenceSnapshot {
  readonly schemaVersion?: 1
  readonly facts: readonly ObjectiveEvidenceFact[]
  /** Oldest to newest, in the caller's durable receipt order. */
  readonly history: readonly ObjectiveEvidenceReceipt[]
}

type Reason = "matched" | "input_changed" | "input_missing" | "input_uncovered" |
  "output_uncovered" | "output_changed" | "unverified"

export interface ObjectiveEvidenceOutput extends ObjectiveRevision {
  readonly receiptID: string | null
  readonly source: ObjectiveEvidenceReceipt["source"]
  readonly status: "current" | "stale" | "unknown"
  readonly reason: Reason
  /** A shortest path from this output to the cause. Empty when current. */
  readonly path: readonly string[]
  readonly causeReceiptID: string | null
  readonly expectedRevision: string | null
  readonly actualRevision: string | null
}

export interface ObjectiveEvidenceReport extends ObjectiveEvidenceSnapshot {
  readonly schemaVersion: 1
  readonly outputs: readonly ObjectiveEvidenceOutput[]
}

// Representation bounds only. An oversized graph must never yield a partial clearance.
export const objectiveEvidenceLimits = Object.freeze({
  facts: backend.objectiveEvidenceLimitFacts(),
  history: backend.objectiveEvidenceLimitHistory(),
  inputs: backend.objectiveEvidenceLimitInputs(),
}) as Readonly<{ facts: 128; history: 256; inputs: 32 }>

/** Current means evidence matches supplied revisions. Authenticity, scope and release checks remain separate.
 * Assessment runs in blood/backend/objective_evidence.blood. */
export function assessObjectiveEvidence(snapshot: ObjectiveEvidenceSnapshot): ObjectiveEvidenceReport {
  const result = backend.assessObjectiveEvidence(snapshot)
  if (!result.ok || result.report === null) throw new Error("invalid_objective_evidence")
  return result.report
}
