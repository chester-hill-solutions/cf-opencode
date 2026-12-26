// Deterministic synthetic fixtures for the #461 key-envelope reference slice (tests only).
// Reuses custody-floor synthetic signing keys/anchors/IDs and production Vault/ABO1 modules.
import { Vault, createKeyValueVaultStore, keyFingerprint } from "@chester-hill-solutions/vault/core"
import { encryptBytes } from "../../../src/archive-crypto.ts"
import { archiveKeyRing } from "../../../src/conversation/archive-keys.ts"
import { CUSTODY_FORMATS, custodyDigest, signCustodyRecord } from "./custody-floor-schema.mjs"
import { FIXTURE_IDS, FIXTURE_SIGNING_KEYS, FIXTURE_TIMES } from "./custody-floor-fixture.mjs"
import {
  KEY_ENVELOPE_FORMATS, bytesDigest, createKeyAuthority, keyLineageAlgorithmFor,
} from "./key-envelope.mjs"

export { FIXTURE_SIGNING_KEYS, FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS } from "./custody-floor-fixture.mjs"
export {
  KEY_ENVELOPE_FORMATS, KEY_ENVELOPE_SIGNATURE_TYPES, KEY_ENVELOPE_SYNTHETIC_LABEL, bytesDigest,
  canonicalCustodyJson, createKeyAuthority, custodyDigest, encodeBase64,
} from "./key-envelope.mjs"

export const KEY_FIXTURE_IDS = Object.freeze({
  keyA: FIXTURE_IDS.keyID,
  keyB: "archive-key-synthetic-b",
  keyC: "archive-key-synthetic-c",
  legacyArchiveKeyID: "legacy-archive-key-synthetic-a",
  legacyVaultKeyID: "legacy-vault-key-synthetic-a",
  archiveID: "archive-synthetic-alpha",
  legacyArchiveMappingID: "a1111111-1111-4111-8111-111111111111",
  legacyVaultMappingID: "a2222222-2222-4222-8222-222222222222",
})

export const KEY_FIXTURE_SCOPE = Object.freeze({
  tenantID: FIXTURE_IDS.tenantID,
  workspaceID: FIXTURE_IDS.workspaceID,
  ledgerScope: FIXTURE_IDS.ledgerScope,
  archiveNamespace: FIXTURE_IDS.archiveNamespace,
})

export const KEY_FIXTURE_TIMES = Object.freeze({
  lineageIssuedAt: 1_764_900_000_000,
  envelopeIssuedAt: 1_764_950_000_000,
  rotationAt: 1_765_000_000_000,
  secondEnvelopeIssuedAt: 1_765_001_000_000,
  secondRotationAt: 1_765_010_000_000,
  now: FIXTURE_TIMES.now,
  expiresAt: FIXTURE_TIMES.expiresAt,
  revokedAt: FIXTURE_TIMES.now,
})

export const KEY_LEGACY_ARCHIVE_WORKSPACE = "default"
export const KEY_LEGACY_VAULT_WORKSPACE = "tenant-synthetic:agent-synthetic"
export const KEY_LEGACY_ARCHIVE_MASTER = "a1".repeat(32)
export const KEY_LEGACY_VAULT_MASTER = "b2".repeat(32)

/** Build a 32-byte synthetic key from an ASCII marker for marker-leak scans. */
export function syntheticMarkerKeyBytes(markerText) {
  if (typeof markerText !== "string" || markerText.length === 0 || markerText.length > 32 ||
    !/^[A-Za-z0-9_.:-]+$/.test(markerText)) {
    throw new Error("synthetic marker text must be 1..32 URL-safe ASCII characters")
  }
  const bytes = new Uint8Array(32)
  bytes.set(new TextEncoder().encode(markerText))
  return bytes
}

export function createFixtureKeyAuthority(wrapDataKey, signingPrivatePem = FIXTURE_SIGNING_KEYS.keyAuthority.privatePem) {
  return createKeyAuthority({ signingPrivatePem, wrapDataKey })
}

export async function buildRootLineageLog(authority, options = {}) {
  const scope = options.scope ?? KEY_FIXTURE_SCOPE
  const purpose = options.purpose ?? "archive-encryption"
  const keyID = options.keyID ?? (purpose === "archive-encryption"
    ? KEY_FIXTURE_IDS.keyA : KEY_FIXTURE_IDS.legacyVaultKeyID)
  const issuedAt = options.issuedAt ?? KEY_FIXTURE_TIMES.lineageIssuedAt
  const record = await authority.registerRootLineage({ scope, keyID, issuedAt, purpose })
  return {
    log: { format: KEY_ENVELOPE_FORMATS.lineageLog, version: 1, records: [record] },
    record,
  }
}

export async function rotateFixtureLineageLog(authority, currentLog, options = {}) {
  const newKeyID = options.newKeyID ?? KEY_FIXTURE_IDS.keyB
  const issuedAt = options.issuedAt ?? KEY_FIXTURE_TIMES.rotationAt
  const activeKeyID = options.fromKeyID ?? currentLog.records.filter(record => record.state === "active")
    .map(record => record.keyID)
    .find(keyID => !currentLog.records.some(record => record.supersedes === keyID))
  const record = [...currentLog.records].reverse().find(item => item.keyID === activeKeyID)
  if (!record) throw new Error("synthetic fixture has no active lineage record to rotate")
  const { rotatedRecord, newRecord } = await authority.rotateLineageRecords({ record, newKeyID, issuedAt })
  return {
    log: { ...currentLog, records: [...currentLog.records, rotatedRecord, newRecord] },
    rotatedRecord, newRecord,
  }
}

export async function revokeFixtureLineageLog(authority, currentLog, options = {}) {
  const keyID = options.keyID ?? [...currentLog.records].reverse().find(record => record.state === "active")?.keyID
  if (!keyID) throw new Error("synthetic fixture has no key lineage record to revoke")
  const issuedAt = options.issuedAt ?? KEY_FIXTURE_TIMES.revokedAt
  const revokedAt = options.revokedAt ?? issuedAt
  const record = [...currentLog.records].reverse().find(item => item.keyID === keyID)
  const revoked = await authority.revokeLineageRecord({ record, issuedAt, revokedAt })
  return {
    log: { ...currentLog, records: [...currentLog.records, revoked] },
    revoked,
  }
}

export async function buildLegacyArchiveFixture(options = {}) {
  const authority = options.authority
  if (!authority) throw new Error("synthetic legacy archive fixture requires an authority")
  const scope = options.scope ?? KEY_FIXTURE_SCOPE
  const workspaceID = options.workspaceID ?? KEY_LEGACY_ARCHIVE_WORKSPACE
  const legacyMaster = options.legacyMaster ?? KEY_LEGACY_ARCHIVE_MASTER
  const keyID = options.keyID ?? KEY_FIXTURE_IDS.legacyArchiveKeyID
  const plaintext = options.plaintext ?? new TextEncoder().encode("legacy archive synthetic payload")
  const issuedAt = options.issuedAt ?? KEY_FIXTURE_TIMES.lineageIssuedAt
  const expiresAt = options.expiresAt ?? KEY_FIXTURE_TIMES.expiresAt
  const ring = await archiveKeyRing({ VAULT_MASTER_KEY: legacyMaster }, workspaceID)
  const archiveCiphertext = await encryptBytes(plaintext, ring.active.key)
  const archive = {
    format: "ABO1", version: 1, byteLength: archiveCiphertext.byteLength,
    sha256: bytesDigest(archiveCiphertext),
  }
  const lineage = await authority.registerRootLineage({
    scope, keyID, issuedAt, purpose: "archive-encryption",
  })
  const lineageLog = { format: KEY_ENVELOPE_FORMATS.lineageLog, version: 1, records: [lineage] }
  const mappingPayload = {
    format: KEY_ENVELOPE_FORMATS.legacyMapping, version: 1,
    mappingID: options.mappingID ?? KEY_FIXTURE_IDS.legacyArchiveMappingID,
    kind: "archive-abo1",
    tenantID: scope.tenantID, workspaceID: scope.workspaceID, ledgerScope: scope.ledgerScope,
    archiveNamespace: scope.archiveNamespace,
    purpose: "archive-encryption", algorithm: keyLineageAlgorithmFor("archive-encryption"),
    keyID, lineageDigest: custodyDigest(lineage),
    originalScope: { derivation: "workspace-hkdf-v1", workspaceID, keyRef: ring.active.id },
    target: { kind: "archive-abo1", archive },
    issuedAt, expiresAt,
  }
  const mapping = await authority.signLegacyMappingRecord(mappingPayload)
  return {
    scope, workspaceID, legacyMaster, keyID, plaintext, archiveCiphertext, archive,
    lineageRecord: lineage, lineageLog, mapping, expiresAt,
  }
}

export function memoryVaultStorage() {
  const entries = new Map()
  return {
    entries,
    async get(key) { return entries.get(key) },
    async put(key, value) { entries.set(key, value) },
    async delete(key) { return entries.delete(key) },
    async list(options) {
      const result = new Map()
      for (const [key, value] of entries) {
        if (key.startsWith(options.prefix)) result.set(key, value)
      }
      return result
    },
  }
}

export async function buildLegacyVaultFixture(options = {}) {
  const authority = options.authority
  if (!authority) throw new Error("synthetic legacy vault fixture requires an authority")
  const scope = options.scope ?? KEY_FIXTURE_SCOPE
  const workspaceID = options.workspaceID ?? KEY_LEGACY_VAULT_WORKSPACE
  const legacyMaster = options.legacyMaster ?? KEY_LEGACY_VAULT_MASTER
  const keyID = options.keyID ?? KEY_FIXTURE_IDS.legacyVaultKeyID
  const secretKey = options.secretKey ?? "provider:resend:apiKey"
  const secret = options.secret ?? "synthetic_legacy_secret_value"
  const issuedAt = options.issuedAt ?? KEY_FIXTURE_TIMES.lineageIssuedAt
  const expiresAt = options.expiresAt ?? KEY_FIXTURE_TIMES.expiresAt
  const storage = options.storage ?? memoryVaultStorage()
  // Model a reader-first rollout: a newly-created legacy fixture stays v2 until
  // every reader has been upgraded. This store is serialized by the fixture.
  const vault = new Vault(createKeyValueVaultStore(storage, undefined, "serialized"), legacyMaster, "reader-first")
  await vault.setSecret(workspaceID, secretKey, secret)
  const tupleKey = JSON.stringify(["vault:", workspaceID, secretKey])
  const stored = storage.entries.get(tupleKey)
  if (!stored || typeof stored.encryptedValue !== "string") {
    throw new Error("synthetic legacy vault fixture did not write a tuple record")
  }
  let layout = options.layout ?? "tuple"
  if (layout === "legacy-colon") {
    storage.entries.delete(tupleKey)
    const legacyKey = `vault:${workspaceID}:${secretKey}`
    storage.entries.set(legacyKey, {
      value: stored.encryptedValue, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
    })
    layout = "legacy-colon"
  }
  const ciphertext = stored.encryptedValue
  if (!ciphertext.startsWith("v2:")) {
    throw new Error("synthetic reader-first Vault fixture did not preserve v2 encoding")
  }
  const ciphertextDigest = bytesDigest(new TextEncoder().encode(ciphertext))
  const keyRef = await keyFingerprint(legacyMaster)
  const lineage = await authority.registerRootLineage({
    scope, keyID, issuedAt, purpose: "vault-credential-encryption",
  })
  const lineageLog = { format: KEY_ENVELOPE_FORMATS.lineageLog, version: 1, records: [lineage] }
  const mappingPayload = {
    format: KEY_ENVELOPE_FORMATS.legacyMapping, version: 1,
    mappingID: options.mappingID ?? KEY_FIXTURE_IDS.legacyVaultMappingID,
    kind: "vault-secret",
    tenantID: scope.tenantID, workspaceID: scope.workspaceID, ledgerScope: scope.ledgerScope,
    archiveNamespace: scope.archiveNamespace,
    purpose: "vault-credential-encryption", algorithm: keyLineageAlgorithmFor("vault-credential-encryption"),
    keyID, lineageDigest: custodyDigest(lineage),
    originalScope: { derivation: "workspace-hkdf-v1", workspaceID, keyRef },
    target: {
      kind: "vault-secret",
      vaultRecord: { workspaceID, secretKey, ciphertextDigest },
    },
    issuedAt, expiresAt,
  }
  const mapping = await authority.signLegacyMappingRecord(mappingPayload)
  return {
    scope, workspaceID, legacyMaster, keyID, secretKey, secret, storage, layout,
    ciphertext, ciphertextDigest, keyRef, lineageRecord: lineage, lineageLog, mapping, expiresAt,
  }
}

export async function signFixtureRecord(payload, headerType, privatePem = FIXTURE_SIGNING_KEYS.keyAuthority.privatePem) {
  return signCustodyRecord(payload, privatePem, headerType)
}

export { CUSTODY_FORMATS }
