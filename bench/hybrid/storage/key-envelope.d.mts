// Declarations for the synthetic PORT-3-KEY-LINEAGE-REFERENCE key-envelope core.
// No production claim.
import type { CryptoKey } from "jose"
import type {
  CustodyKeyLineageV1, CustodyScopeFields, CustodyTrustAnchors,
} from "./custody-floor.mjs"

export const KEY_ENVELOPE_SYNTHETIC_LABEL: string
export const KEY_ENVELOPE_FORMATS: Readonly<{
  lineageLog: string
  keyEnvelope: string
  legacyMapping: string
  archiveRecord: string
  archiveStore: string
  rewrapJournal: string
  recoveryKeyFile: string
}>
export const KEY_ENVELOPE_SIGNATURE_TYPES: Readonly<{ envelope: string; legacyMapping: string }>
export const KEY_ENVELOPE_ALGORITHMS: Readonly<{
  archiveEncryption: string
  vaultCredentialEncryption: string
  wrap: string
}>
export const KEY_ENVELOPE_LIMITS: Readonly<{
  maxRecords: number
  maxArchives: number
  maxArchiveBytes: number
  maxText: number
}>
export const KEY_LINEAGE_RECORD_FORMAT: string
export const KEY_LINEAGE_SIGNATURE_TYPE: string
export const KEY_LINEAGE_PURPOSES: Readonly<Record<string, string>>
export function keyLineageAlgorithmFor(purpose: string): string | undefined

export class KeyEnvelopeRefusalError extends Error {
  readonly code: "CUSTODY_REFUSED"
}

export type KeyLineageRecordV1 = CustodyKeyLineageV1

export interface KeyEnvelopeScope extends CustodyScopeFields {
  archiveNamespace: string
}

export interface KeyLineageLogV1 {
  format: "aboiteau-custody-key-lineage-log"
  version: 1
  records: KeyLineageRecordV1[]
}

export interface KeyLineageChainEntry {
  keyID: string
  state: "active" | "rotated" | "revoked"
  revision: number
  issuedAt: number
  revokedAt: number | null
  supersedes: string | null
  recordDigest: string
  lineageDigests: string[]
}

export interface KeyLineageVerificationOptions {
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  purpose?: "archive-encryption" | "vault-credential-encryption"
}

export interface KeyLineageVerificationResult {
  status: "verified"
  synthetic: true
  label: string
  activeKeyID: string | null
  logDigest: string
  chain: KeyLineageChainEntry[]
}

export interface KeyWrapV1 {
  algorithm: "AES-GCM"
  iv: string
  ciphertext: string
}

export interface ArchiveDescriptorV1 {
  format: "ABO1"
  version: 1
  byteLength: number
  sha256: string
}

export interface ArchiveKeyEnvelopeV1 extends KeyEnvelopeScope {
  format: "aboiteau-archive-key-envelope"
  version: 1
  keyID: string
  lineageDigest: string
  lineageRevision: number
  purpose: "archive-encryption"
  algorithm: "ABO1-AES-256-GCM"
  archive: ArchiveDescriptorV1
  wrap: KeyWrapV1
  issuedAt: number
  expiresAt: number
  signature: string
}

export interface LegacyMappingOriginalScopeV1 {
  derivation: "workspace-hkdf-v1"
  workspaceID: string
  keyRef: string
}

export interface LegacyVaultRecordTargetV1 {
  workspaceID: string
  secretKey: string
  ciphertextDigest: string
}

export interface LegacyKeyMappingBaseV1 extends KeyEnvelopeScope {
  format: "aboiteau-legacy-key-mapping"
  version: 1
  mappingID: string
  keyID: string
  lineageDigest: string
  originalScope: LegacyMappingOriginalScopeV1
  issuedAt: number
  expiresAt: number
  signature: string
}

export type LegacyKeyMappingV1 = LegacyKeyMappingBaseV1 & (
  | {
    kind: "archive-abo1"
    purpose: "archive-encryption"
    algorithm: "ABO1-AES-256-GCM"
    target: { kind: "archive-abo1"; archive: ArchiveDescriptorV1 }
  }
  | {
    kind: "vault-secret"
    purpose: "vault-credential-encryption"
    algorithm: "VAULT-AES-256-GCM"
    target: { kind: "vault-secret"; vaultRecord: LegacyVaultRecordTargetV1 }
  }
)

export interface EnvelopeArchiveRecordV1 extends KeyEnvelopeScope {
  format: "aboiteau-envelope-archive-record"
  version: 1
  archiveID: string
  revisionNumber: number
  archiveCiphertext: string
  envelope: ArchiveKeyEnvelopeV1
  activatedAt: number
}

export interface ArchiveStoreHeadEntryV1 {
  archiveID: string
  revisionNumber: number
  archiveDigest: string
  envelopeDigest: string
}

export interface ArchiveStoreVerifiedEntryV1 {
  archiveID: string
  revisionNumber: number
  archiveDigest: string
}

export interface ArchiveStoreV1 {
  format: "aboiteau-envelope-archive-store"
  version: 1
  head: ArchiveStoreHeadEntryV1[]
  active: EnvelopeArchiveRecordV1[]
  backups: EnvelopeArchiveRecordV1[]
  verified: ArchiveStoreVerifiedEntryV1[]
}

export interface RewrapJournalV1 {
  format: "aboiteau-envelope-rewrap-journal"
  version: 1
  archiveID: string
  phase: "staged" | "published"
  fromRevision: number
  toRevision: number
  stagedRecord: EnvelopeArchiveRecordV1
  lineageDigest: string
  lineageRevision: number
  plaintextDigest: string
  updatedAt: number
}

export interface RegisterRootLineageInput {
  scope: KeyEnvelopeScope
  keyID: string
  issuedAt: number
  purpose?: "archive-encryption" | "vault-credential-encryption"
}

export interface RotateLineageRecordsInput {
  record: KeyLineageRecordV1
  newKeyID: string
  issuedAt: number
}

export interface RevokeLineageRecordInput {
  record: KeyLineageRecordV1
  issuedAt: number
  revokedAt?: number
}

export interface SealNewArchiveInput {
  plaintext: Uint8Array
  scope: KeyEnvelopeScope
  lineage: KeyLineageLogV1
  trustAnchors: CustodyTrustAnchors
  now: number
  expiresAt: number
  dataKeyBytes?: Uint8Array
  chunkSize?: number
}

export interface SealedArchiveResult {
  archiveCiphertext: Uint8Array
  envelope: ArchiveKeyEnvelopeV1
}

export interface KeyAuthority {
  registerRootLineage(input: RegisterRootLineageInput): Promise<KeyLineageRecordV1>
  rotateLineageRecords(input: RotateLineageRecordsInput): Promise<{
    rotatedRecord: KeyLineageRecordV1
    newRecord: KeyLineageRecordV1
  }>
  revokeLineageRecord(input: RevokeLineageRecordInput): Promise<KeyLineageRecordV1>
  sealNewArchive(input: SealNewArchiveInput): Promise<SealedArchiveResult>
  signEnvelopeRecord(unsignedPayload: Omit<ArchiveKeyEnvelopeV1, "signature"> & { signature?: string }): Promise<ArchiveKeyEnvelopeV1>
  signLegacyMappingRecord(
    unsignedPayload: Omit<LegacyKeyMappingV1, "signature"> & { signature?: string },
  ): Promise<LegacyKeyMappingV1>
}

export interface CreateKeyAuthorityOptions {
  signingPrivatePem: string
  wrapDataKey(dataKey: CryptoKey, aad: string): Promise<KeyWrapV1>
}

export interface KeyEnvelopeVerificationInput {
  envelope: ArchiveKeyEnvelopeV1
  lineage: KeyLineageLogV1
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  mode?: "read" | "write"
}

export interface KeyEnvelopeVerificationResult {
  status: "verified"
  synthetic: true
  label: string
  keyID: string
  lineageRevision: number
  lineageState: "active" | "rotated" | "revoked"
  lineageDigest: string
  envelopeDigest: string
  archiveDigest: string
  activeKeyID: string | null
  logDigest: string
}

export interface ArchiveDestination {
  create(): Promise<void> | void
  put(key: string, data: Uint8Array | string): Promise<void> | void
}

export interface MemoryArchiveDestination extends ArchiveDestination {
  readonly objects: Map<string, Uint8Array | string>
  createCount(): number
  writeCount(): number
}

export interface ArchiveDestinationSummary {
  keyID: string
  archiveDigest: string
  envelopeDigest?: string | null
  lineageRevision?: number | null
}

export interface ArchiveDestinationResult {
  objects: number
  archiveDigest: string
  envelopeDigest: string | null
}

export interface DecryptArchiveEnvelopeInput {
  archiveCiphertext: Uint8Array
  envelope: ArchiveKeyEnvelopeV1
  lineage: KeyLineageLogV1
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  unwrapDataKey(wrap: KeyWrapV1, aad: string, usages?: Array<"encrypt" | "decrypt">): Promise<CryptoKey>
}

export interface DecryptArchiveEnvelopeResult {
  plaintext: Uint8Array
  verified: KeyEnvelopeVerificationResult
}

export interface RestoreArchiveEnvelopeInput extends DecryptArchiveEnvelopeInput {
  destination?: ArchiveDestination
}

export interface RestoreArchiveEnvelopeResult {
  status: "verified"
  synthetic: true
  label: string
  keyID: string
  lineageRevision: number
  lineageState: "active" | "rotated" | "revoked"
  archiveDigest: string
  envelopeDigest: string
  plaintext: Uint8Array
  restored?: ArchiveDestinationResult
}

export interface StoredArchiveDecryptInput extends Omit<DecryptArchiveEnvelopeInput, "archiveCiphertext" | "envelope"> {
  record: EnvelopeArchiveRecordV1
  archiveCiphertext?: Uint8Array
  envelope?: ArchiveKeyEnvelopeV1
}

export interface StoredArchiveRestoreInput extends Omit<RestoreArchiveEnvelopeInput, "archiveCiphertext" | "envelope"> {
  record: EnvelopeArchiveRecordV1
  archiveCiphertext?: Uint8Array
  envelope?: ArchiveKeyEnvelopeV1
}

export function canonicalCustodyJson(value: unknown): string
export function canonicalRecordJson(value: unknown): string
export function custodyDigest(value: unknown): string
export function recordDigest(value: unknown): string
export function bytesDigest(bytes: Uint8Array): string
export function encodeBase64(bytes: Uint8Array): string
export function decodeCanonicalBase64(value: string, label: string, maxBytes?: number): Uint8Array
export function keyEnvelopeAad(envelope: ArchiveKeyEnvelopeV1): string
export function wrapArchiveDataKeyWithKey(
  dataKey: CryptoKey, recoveryKey: CryptoKey, aad: string | Uint8Array,
): Promise<KeyWrapV1>
export function unwrapArchiveDataKeyWithKey(
  wrap: KeyWrapV1, recoveryKey: CryptoKey, aad: string | Uint8Array,
  usages?: Array<"encrypt" | "decrypt">,
): Promise<CryptoKey>
export function generateFreshArchiveDataKey(): Promise<CryptoKey>
export function validateKeyWrap(value: unknown): KeyWrapV1
export function validateKeyEnvelope(value: unknown): ArchiveKeyEnvelopeV1
export function validateLegacyKeyMapping(value: unknown): LegacyKeyMappingV1
export function validateLineageLog(
  value: unknown,
  expectedPurpose?: "archive-encryption" | "vault-credential-encryption",
): KeyLineageLogV1
export function validateLineageLogShape(value: unknown): KeyLineageLogV1
export function validateArchiveRecord(value: unknown): EnvelopeArchiveRecordV1
export function validateArchiveStore(value: unknown): ArchiveStoreV1
export function validateRewrapJournal(value: unknown): RewrapJournalV1
export async function verifyKeyLineage(
  lineage: KeyLineageLogV1, options: KeyLineageVerificationOptions,
): Promise<KeyLineageVerificationResult>
export function createKeyAuthority(options: CreateKeyAuthorityOptions): KeyAuthority
export async function verifyKeyEnvelope(
  options: KeyEnvelopeVerificationInput,
): Promise<KeyEnvelopeVerificationResult>
export async function decryptArchiveEnvelope(
  options: DecryptArchiveEnvelopeInput,
): Promise<DecryptArchiveEnvelopeResult>
export async function restoreArchiveEnvelope(
  options: RestoreArchiveEnvelopeInput,
): Promise<RestoreArchiveEnvelopeResult>
export async function decryptStoredArchiveRecord(
  options: StoredArchiveDecryptInput,
): Promise<DecryptArchiveEnvelopeResult & { record: EnvelopeArchiveRecordV1 }>
export async function restoreStoredArchiveRecord(
  options: StoredArchiveRestoreInput,
): Promise<RestoreArchiveEnvelopeResult>
export function applyArchiveDestination(
  destination: ArchiveDestination, plaintext: Uint8Array, summary: ArchiveDestinationSummary,
): Promise<ArchiveDestinationResult>
export function memoryArchiveDestination(): MemoryArchiveDestination
