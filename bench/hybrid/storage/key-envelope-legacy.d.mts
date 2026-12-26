// Declarations for synthetic legacy-scope archive/Vault readers (#461 fixture).
import type { CustodyTrustAnchors } from "./custody-floor.mjs"
import type {
  ArchiveDestination, ArchiveDestinationResult, KeyEnvelopeScope, KeyLineageLogV1, LegacyKeyMappingV1,
} from "./key-envelope.mjs"

export interface LegacyMappingVerificationInput {
  mapping: LegacyKeyMappingV1
  lineage: KeyLineageLogV1
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
}

export interface LegacyMappingVerificationResult {
  status: "verified"
  synthetic: true
  label: string
  mappingID: string
  kind: "archive-abo1" | "vault-secret"
  keyID: string
  lineageState: "active" | "rotated"
  lineageDigest: string
  originalScope: LegacyKeyMappingV1["originalScope"]
}

export interface RestoreLegacyArchiveInput extends LegacyMappingVerificationInput {
  archiveCiphertext: Uint8Array
  legacyMaster?: string
  destination?: ArchiveDestination
}

export interface RestoreLegacyArchiveResult {
  status: "verified"
  synthetic: true
  label: string
  kind: "legacy-archive"
  keyID: string
  lineageState: "active" | "rotated"
  lineageRevision: number
  archiveDigest: string
  originalScope: LegacyKeyMappingV1["originalScope"]
  plaintext: Uint8Array
  restored?: ArchiveDestinationResult
}

export interface VaultKeyValueStorageLike {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T>(options: { prefix: string }): Promise<Map<string, T>>
}

export interface ReadLegacyVaultSecretInput extends LegacyMappingVerificationInput {
  storage: VaultKeyValueStorageLike
  legacyMaster?: string
}

export interface ReadLegacyVaultSecretResult {
  status: "verified"
  synthetic: true
  label: string
  kind: "legacy-vault"
  keyID: string
  lineageState: "active" | "rotated"
  lineageRevision: number
  keyRef: string
  ciphertextVersion: "v2"
  originalScope: LegacyKeyMappingV1["originalScope"]
  secret: string
}

export function verifyLegacyKeyMapping(
  options: LegacyMappingVerificationInput,
): Promise<LegacyMappingVerificationResult>
export function restoreLegacyArchive(options: RestoreLegacyArchiveInput): Promise<RestoreLegacyArchiveResult>
export function readLegacyVaultSecret(options: ReadLegacyVaultSecretInput): Promise<ReadLegacyVaultSecretResult>
