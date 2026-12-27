/** Closed contract for the internal, operator-reviewed usage reconciliation path. Validation, canonical JSON and key builders run in blood/backend/operator_reconciliation.blood. */
import { policyBackend as backend } from "./blood/api-policy"

export type OperatorReconciliationKind = "observed_actual" | "acknowledged_unknown"

export interface OperatorQuiescenceProof {
  sessionID: string
  runtimeGeneration: string
  contextDigest: string
  waited: true
  inboxEmpty: true
  permissionsEmpty: true
  formsEmpty: true
}

export interface OperatorReconciliationProposal {
  receiptID: string
  conversationID: string
  sessionID: string
  reservationID: string
  originDate: string
  usageDate: string | null
  expectedLedgerSnapshotID: string
  expectedLocalSnapshotID: string
  quiescence: OperatorQuiescenceProof
  quiescenceDigest: string
  kind: OperatorReconciliationKind
  actualCostUSD: number | null
  input: number | null
  output: number | null
  assistantMessageID?: string
  evidenceReference: string
  evidenceSHA256: string
  operator: string
  approvalReference: string
  acceptUnknownRisk?: true
}

export interface OperatorReconciliationReceipt extends OperatorReconciliationProposal {
  requestDigest: string
  createdAt: number
}

export interface OperatorReconciliationSource {
  sourceID: string
  date: string
  costUSD: number
  input: number
  output: number
  assistantMessageID?: string
  sourceKind?: "native" | "operator_observed"
  operatorReceiptID?: string
}

export type ParseProposalResult =
  | { ok: true; value: OperatorReconciliationProposal }
  | { ok: false; error: string }

export function canonicalOperatorQuiescenceProof(proof: OperatorQuiescenceProof): string {
  return backend.canonicalOperatorQuiescenceProof(proof)
}

export async function hashOperatorQuiescence(proof: OperatorQuiescenceProof): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalOperatorQuiescenceProof(proof))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

export const operatorQuiescenceDigest = hashOperatorQuiescence

export function parseOperatorReconciliationProposal(value: unknown): ParseProposalResult {
  const result = backend.parseOperatorReconciliationProposal(value)
  if (!result.ok) return { ok: false, error: result.error }
  const parsed = result.value
  return {
    ok: true,
    value: {
      receiptID: parsed.receiptID,
      conversationID: parsed.conversationID,
      sessionID: parsed.sessionID,
      reservationID: parsed.reservationID,
      originDate: parsed.originDate,
      usageDate: parsed.usageDate,
      expectedLedgerSnapshotID: parsed.expectedLedgerSnapshotID,
      expectedLocalSnapshotID: parsed.expectedLocalSnapshotID,
      quiescence: {
        sessionID: parsed.quiescence.sessionID,
        runtimeGeneration: parsed.quiescence.runtimeGeneration,
        contextDigest: parsed.quiescence.contextDigest,
        waited: true,
        inboxEmpty: true,
        permissionsEmpty: true,
        formsEmpty: true,
      },
      quiescenceDigest: parsed.quiescenceDigest,
      kind: parsed.kind === "acknowledged_unknown" ? "acknowledged_unknown" : "observed_actual",
      actualCostUSD: parsed.actualCostUSD,
      input: parsed.input,
      output: parsed.output,
      ...(parsed.assistantMessageID !== null ? { assistantMessageID: parsed.assistantMessageID } : {}),
      evidenceReference: parsed.evidenceReference,
      evidenceSHA256: parsed.evidenceSHA256,
      operator: parsed.operator,
      approvalReference: parsed.approvalReference,
      ...(parsed.acceptUnknownRisk === true ? { acceptUnknownRisk: true as const } : {}),
    },
  }
}

/** Fixed field order binds exactly the allowed proposal, independent of JSON key order. */
export function canonicalOperatorReconciliationProposal(proposal: OperatorReconciliationProposal): string {
  return backend.canonicalOperatorReconciliationProposal(proposal)
}

export async function operatorReconciliationDigest(proposal: OperatorReconciliationProposal): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalOperatorReconciliationProposal(proposal))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

export function operatorReceiptKey(receiptID: string): string {
  return backend.operatorReceiptKey(receiptID)
}

export function operatorOwnerKey(conversationID: string, reservationID: string): string {
  return backend.operatorOwnerKey(conversationID, reservationID)
}

export function operatorCoverageKey(conversationID: string, sessionID: string, assistantMessageID: string): string {
  return backend.operatorCoverageKey(conversationID, sessionID, assistantMessageID)
}

export function operatorOverlapWarningKey(conversationID: string, sessionID: string): string {
  return backend.operatorOverlapWarningKey(conversationID, sessionID)
}
