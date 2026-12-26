// Declarations for synthetic file-backed lineage/archive stores and rewrap resume.
// No production claim.
import type { CryptoKey } from "jose"
import type { CustodyTrustAnchors } from "./custody-floor.mjs"
import type {
  ArchiveDestination, ArchiveKeyEnvelopeV1, ArchiveStoreV1, EnvelopeArchiveRecordV1, KeyAuthority,
  KeyEnvelopeScope, KeyLineageLogV1, KeyLineageVerificationOptions, KeyLineageVerificationResult,
  RewrapJournalV1,
} from "./key-envelope.mjs"

export const KEY_LINEAGE_STORE_FILE: string
export const ARCHIVE_STORE_FILE: string
export const REWRAP_JOURNAL_FILE: string

export class FixtureInterruptionError extends Error {
  readonly code: "FIXTURE_INTERRUPTED"
  readonly window: string
  constructor(window: string)
}

export function simulatedFixtureCrash(window: string): never

export interface KeyLineageCommitOptions {
  expectedDigest: string | null
  update(current: KeyLineageLogV1 | null): KeyLineageLogV1 | Promise<KeyLineageLogV1>
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  crashHook?(window: "before-lineage-commit" | "after-lineage-commit"): Promise<void> | void
  idempotentIf?(log: KeyLineageLogV1): boolean | Promise<boolean>
  purpose?: "archive-encryption" | "vault-credential-encryption"
}

export interface KeyLineageCommitResult {
  log: KeyLineageLogV1
  digest: string
  changed: boolean
  alreadyApplied: boolean
}

export interface KeyLineageLockedView {
  read(): { log: KeyLineageLogV1; digest: string } | null
}

export interface KeyLineageStore {
  readonly root: string
  readonly file: string
  read(): { log: KeyLineageLogV1; digest: string } | null
  readVerified(
    options: KeyLineageVerificationOptions,
  ): Promise<KeyLineageVerificationResult & { log: KeyLineageLogV1; digest: string }>
  commit(options: KeyLineageCommitOptions): Promise<KeyLineageCommitResult>
  withLock<T>(operation: (locked: KeyLineageLockedView) => T | Promise<T>): Promise<T>
}

export interface ArchiveStoreRead {
  store: ArchiveStoreV1
  digest: string
  exists: boolean
}

export interface ArchiveStoreCommitResult {
  store: ArchiveStoreV1
  digest: string
  changed: boolean
}

export interface ArchiveStoreLockedView {
  read(): ArchiveStoreRead
  readJournal(): RewrapJournalV1 | null
  commit(options: {
    expectedDigest?: string
    update(store: ArchiveStoreV1): ArchiveStoreV1 | Promise<ArchiveStoreV1>
  }): Promise<ArchiveStoreCommitResult>
  writeJournal(journal: RewrapJournalV1): Promise<RewrapJournalV1>
  clearJournal(): Promise<null>
}

export interface PutActiveLineageFence {
  lineageStore: KeyLineageStore
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
}

export interface ArchiveStore {
  readonly root: string
  readonly file: string
  readonly journalFile: string
  read(): ArchiveStoreRead
  commit(options: {
    expectedDigest?: string
    update(store: ArchiveStoreV1): ArchiveStoreV1 | Promise<ArchiveStoreV1>
  }): Promise<ArchiveStoreCommitResult>
  getActive(archiveID: string): EnvelopeArchiveRecordV1 | null
  getBackup(archiveID: string, revisionNumber: number): EnvelopeArchiveRecordV1 | null
  listBackups(archiveID: string): EnvelopeArchiveRecordV1[]
  listRetainedRecords(): EnvelopeArchiveRecordV1[]
  putActive(record: EnvelopeArchiveRecordV1, options: PutActiveLineageFence): Promise<ArchiveStoreCommitResult>
  /** Explicit test-only setup write bypassing the protected lineage fence. */
  seedActiveRecordForTest(record: EnvelopeArchiveRecordV1): Promise<ArchiveStoreCommitResult>
  markVerified(input: { archiveID: string; revisionNumber: number }): Promise<ArchiveStoreCommitResult>
  releaseBackup(input: { archiveID: string; revisionNumber: number }): Promise<ArchiveStoreCommitResult>
  readJournal(): RewrapJournalV1 | null
  writeJournal(journal: RewrapJournalV1): Promise<RewrapJournalV1>
  clearJournal(): Promise<null>
  withExclusive<T>(operation: (locked: ArchiveStoreLockedView) => T | Promise<T>): Promise<T>
}

export interface InitializeKeyLineageOptions {
  store: KeyLineageStore
  records: KeyLineageLogV1["records"]
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
}

export interface RotateKeyLineageOptions {
  store: KeyLineageStore
  authority: KeyAuthority
  expectedDigest: string | null
  newKeyID: string
  issuedAt: number
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  crashHook?(window: "before-lineage-commit" | "after-lineage-commit"): Promise<void> | void
  purpose?: "archive-encryption" | "vault-credential-encryption"
}

export interface RevokeKeyLineageOptions {
  store: KeyLineageStore
  authority: KeyAuthority
  expectedDigest: string | null
  keyID: string
  issuedAt: number
  revokedAt?: number
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  crashHook?(window: "before-lineage-commit" | "after-lineage-commit"): Promise<void> | void
  purpose?: "archive-encryption" | "vault-credential-encryption"
}

export interface RetireKeyLineageOptions extends Omit<RevokeKeyLineageOptions, "store"> {
  lineageStore: KeyLineageStore
  archiveStore: ArchiveStore
}

export interface ResumeArchiveRewrapOptions {
  archiveStore: ArchiveStore
  lineageStore: KeyLineageStore
  authority: KeyAuthority
  trustAnchors: CustodyTrustAnchors
  expected: KeyEnvelopeScope
  now: number
  unwrapDataKey(wrap: ArchiveKeyEnvelopeV1["wrap"], aad: string): Promise<CryptoKey>
  archiveID: string
  /** Required for a fresh rewrap; ignored on resume/already-complete paths. */
  envelopeExpiresAt: number
  crashHook?(
    window: "before-stage-write" | "after-stage-write" | "before-publish" | "after-publish",
  ): Promise<void> | void
}

export interface RewrapVerifiedResult {
  status: "verified"
  synthetic: true
  label: string
  archiveID: string
  fromRevision: number
  toRevision: number
  fromKeyID: string | null
  toKeyID: string
  archiveDigest: string
  envelopeDigest: string
  plaintextSHA256: string
  changed: true
  resumed: boolean
}

export interface RewrapAlreadyCompleteResult {
  status: "already-complete"
  synthetic: true
  label: string
  archiveID: string
  revisionNumber: number
  keyID: string
  archiveDigest: string
  envelopeDigest: string
  plaintextSHA256: string
  changed: false
  alreadyComplete: true
  staleJournalDiscarded?: boolean
}

export type RewrapResumeResult = RewrapVerifiedResult | RewrapAlreadyCompleteResult

export function openKeyLineageStore(root: string): Promise<KeyLineageStore>
export function openArchiveStore(root: string): Promise<ArchiveStore>
export function initializeKeyLineageStore(options: InitializeKeyLineageOptions): Promise<KeyLineageCommitResult>
export function rotateKeyLineage(options: RotateKeyLineageOptions): Promise<KeyLineageCommitResult>
export function revokeKeyLineage(options: RevokeKeyLineageOptions): Promise<KeyLineageCommitResult>
export function retireKeyLineage(options: RetireKeyLineageOptions): Promise<KeyLineageCommitResult>
export function resumeArchiveRewrap(options: ResumeArchiveRewrapOptions): Promise<RewrapResumeResult>
export { restoreStoredArchiveRecord } from "./key-envelope.mjs"
