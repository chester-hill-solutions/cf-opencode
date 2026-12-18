import type { CryptoKey } from "jose"
import type { WorkspaceCheckpoint, WorkspaceRestoreResult } from "./backup.mjs"

export const CUSTODY_SYNTHETIC_LABEL: string
export const CUSTODY_FORMATS: Readonly<Record<string, string>>
export const CUSTODY_SIGNATURE_TYPES: Readonly<{
  floor: string
  mapping: string
  lineage: string
  authorization: string
}>

export interface CustodyScopeFields {
  tenantID: string
  workspaceID: string
  ledgerScope: string
}

export interface CustodyCutV1 extends CustodyScopeFields {
  format: "aboiteau-custody-cut"
  version: 1
  generation: number
  revisionID: string
  checkpointSHA256: string
}

export interface CustodyExpiryV1 {
  issuedAt: number
  expiresAt: number
  retentionExpiresAt: number
}

export interface CustodyBoundsV1 {
  ledgerHighWater: number
  receiptBound: number
  deletionBound: number
  retentionExpiresAt: number
}

export interface CustodyDeletionV1 {
  deletionID: string
  target: string
  deletedAt: number
}

export interface CustodyStoppedWriterV1 {
  writerID: string
  fence: number
  evidenceSHA256: string
}

export interface CustodyStopEvidenceV1 {
  format: "aboiteau-custody-stop-evidence"
  version: 1
  generation: number
  checkedAt: number
  stoppedWriters: CustodyStoppedWriterV1[]
}

export interface CustodyFreezeReceiptV1 extends CustodyScopeFields {
  format: "aboiteau-custody-freeze-receipt"
  version: 1
  receiptID: string
  cutDigest: string
  generation: number
  writerStoppedGeneration: number
  stopEvidence: CustodyStopEvidenceV1
  stopEvidenceDigest: string
  issuedAt: number
}

export interface CustodyTenantMappingV1 extends CustodyScopeFields {
  format: "aboiteau-custody-tenant-mapping"
  version: 1
  mappingID: string
  accountID: string
  principalID: string
  agentID: string
  conversationID: string
  archiveNamespace: string
  keyID: string
  issuedAt: number
  expiresAt: number
  signature: string
}

export interface CustodyKeyLineageBaseV1 extends CustodyScopeFields {
  format: "aboiteau-custody-key-lineage"
  version: 1
  keyID: string
  state: "active" | "rotated" | "revoked"
  supersedes: string | null
  revokedAt: number | null
  issuedAt: number
  signature: string
}

export type CustodyKeyLineageV1 = CustodyKeyLineageBaseV1 & (
  | { purpose: "archive-encryption"; algorithm: "ABO1-AES-256-GCM" }
  | { purpose: "vault-credential-encryption"; algorithm: "VAULT-AES-256-GCM" }
)

export interface CustodyFloorRecordV1 extends CustodyScopeFields {
  format: "aboiteau-custody-floor"
  version: 1
  sequence: number
  previousFloorDigest: string | null
  tenantMappingID: string
  tenantMappingDigest: string
  keyID: string
  keyLineageDigest: string
  cut: CustodyCutV1
  cutDigest: string
  checkpoint: WorkspaceCheckpoint
  archiveDigest: string
  manifestDigest: string
  freezeReceiptDigest: string
  freezeGeneration: number
  stopEvidenceDigest: string
  bounds: CustodyBoundsV1
  deletionInventory: CustodyDeletionV1[]
  acknowledgedReceiptIDs: string[]
  issuedAt: number
  expiresAt: number
  signature: string
}

export interface CustodyManifestPartV1 {
  name: "checkpoints" | "conversationState" | "identity" | "keyReferences" | "ledger" | "settings"
  count: number
  sha256: string
}

export interface CustodyArchiveManifestV1 extends CustodyScopeFields {
  format: "aboiteau-custody-manifest"
  version: 1
  archiveNamespace: string
  keyID: string
  keyLineageDigest: string
  cutDigest: string
  checkpoint: WorkspaceCheckpoint
  expiry: CustodyExpiryV1
  archive: { format: "ABO1"; version: 1; byteLength: number; sha256: string }
  parts: CustodyManifestPartV1[]
}

export interface CustodyEnvelopeV1 {
  format: "aboiteau-custody-envelope"
  version: 1
  manifest: CustodyArchiveManifestV1
  ciphertext: string
}

export interface CustodyRestoreAuthorizationV1 extends CustodyScopeFields {
  format: "aboiteau-custody-restore-authorization"
  version: 1
  authorizationID: string
  archiveNamespace: string
  principalID: string
  keyID: string
  archiveDigest: string
  manifestDigest: string
  floorSequence: number
  floorDigest: string
  issuedAt: number
  expiresAt: number
  signature: string
}

export interface CustodyTrustAnchors {
  floorSignerSPKI: string
  mappingSignerSPKI: string
  keyAuthoritySPKI: string
  operatorAuthorizerSPKI: string
}

export interface CustodyExpectedScope extends CustodyScopeFields {
  archiveNamespace: string
}

export interface CustodyArchiveKey {
  keyID: string
  key: CryptoKey
}

export interface CustodyFloorHeadEntryV1 extends CustodyScopeFields {
  format: "aboiteau-custody-floor-head-entry"
  version: 1
  sequence: number
  floorDigest: string
  previousFloorDigest: string | null
  bounds: CustodyBoundsV1
  /** Persisted accepted deletion inventory; later floors must supersede it without drops or replacements. */
  deletionInventory: CustodyDeletionV1[]
  /** Persisted accepted acknowledged-receipt IDs; later floors must supersede them without drops or replacements. */
  acknowledgedReceiptIDs: string[]
  acceptedAt: number
  previousEntryDigest: string | null
}

export interface CustodyFloorHeadStore {
  readonly root: string
  read(scope: CustodyScopeFields): CustodyFloorHeadEntryV1 | null
  /** Owner-locked append under a private lock file; same-floor concurrent appends are idempotent.
   * Refuses before replacement when the serialized head would exceed the 256 KiB byte bound. */
  append(
    entry: Omit<CustodyFloorHeadEntryV1, "format" | "version" | "previousEntryDigest">,
  ): { entry: CustodyFloorHeadEntryV1; appended: boolean }
}

export interface CustodyVerificationInput {
  envelope: CustodyEnvelopeV1
  floor: CustodyFloorRecordV1
  freezeReceipt: CustodyFreezeReceiptV1
  mapping: CustodyTenantMappingV1
  keyLineage: CustodyKeyLineageV1
  authorization: CustodyRestoreAuthorizationV1
  trustAnchors: CustodyTrustAnchors
  archiveKey: CustodyArchiveKey
  expected: CustodyExpectedScope
  headStore: CustodyFloorHeadStore
  now?: number
  trustOnFirstUse?: boolean
  /**
   * Optional out-of-band pin of the current verifier head entry: sequence plus
   * SHA-256 of canonical head-entry JSON. Refuses a missing, truncated or
   * replaced verifier head. Without it, a rewritten older valid head remains
   * inside the documented TOFU/no-external-pin negative boundary.
   */
  expectedHeadSequence?: number
  expectedHeadDigest?: string
}

export interface CustodyReconciliation {
  acknowledgedReceipts: string[]
  missingAcknowledgedReceipts: string[]
  holds: Array<{ operationID: string; status: "held"; heldAt: number; reason: string }>
  unknowns: Array<{ operationID: string; status: "unknown"; detectedAt: number; kind: string }>
}

export interface CustodyVerificationResult {
  status: "verified"
  synthetic: true
  label: string
  floorSequence: number
  floorDigest: string
  bounds: CustodyBoundsV1
  checkpoint: WorkspaceCheckpoint
  keyID: string
  headUpdated: boolean
  reconciliation: CustodyReconciliation
}

export class CustodyRefusalError extends Error {
  readonly code: "CUSTODY_REFUSED"
}

export function canonicalCustodyJson(value: unknown): string
export function custodyDigest(value: unknown): string
export function openFloorHeadStore(root: string): CustodyFloorHeadStore
export function verifyCustody(options: CustodyVerificationInput): Promise<CustodyVerificationResult>
export function verifyAndRestoreCustody(options: CustodyVerificationInput & {
  destination: unknown
  resume?: boolean
}): Promise<CustodyVerificationResult & { restored: WorkspaceRestoreResult }>
export function admitCustodyWriterOperation(
  cut: CustodyCutV1,
  freezeReceipt: CustodyFreezeReceiptV1,
  operation: { generation: number; operationID: string; kind: "write" | "receipt" },
): { admitted: boolean; reason?: string; operationID?: string; kind?: string; generation?: number }
