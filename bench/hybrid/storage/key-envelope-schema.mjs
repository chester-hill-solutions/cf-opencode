// Strict schemas and canonical encoding for the synthetic #461 key-envelope fixture slice.
// Reuses the custody-floor key-lineage record and refusal/ES256 conventions. No production wiring.
import { createHash } from "node:crypto"
import {
  CUSTODY_FORMATS, CUSTODY_SIGNATURE_TYPES, KEY_LINEAGE_PURPOSES, canonicalCustodyJson, custodyDigest,
  exact, hashValue, idValue, integerValue, literal, refuse, uuidValue, validateKeyLineage,
  validateKeyLineageShape, validateScopeFields,
} from "./custody-floor-schema.mjs"

export const KEY_ENVELOPE_SYNTHETIC_LABEL = "synthetic-fixture-only-not-independent-custody"

export const KEY_ENVELOPE_FORMATS = Object.freeze({
  lineageLog: "aboiteau-custody-key-lineage-log",
  keyEnvelope: "aboiteau-archive-key-envelope",
  legacyMapping: "aboiteau-legacy-key-mapping",
  archiveRecord: "aboiteau-envelope-archive-record",
  archiveStore: "aboiteau-envelope-archive-store",
  rewrapJournal: "aboiteau-envelope-rewrap-journal",
  recoveryKeyFile: "aboiteau-synthetic-recovery-key",
})

export const KEY_ENVELOPE_SIGNATURE_TYPES = Object.freeze({
  envelope: "aboiteau-archive-key-envelope-v1",
  legacyMapping: "aboiteau-legacy-key-mapping-v1",
})

export const KEY_ENVELOPE_ALGORITHMS = Object.freeze({
  archiveEncryption: "ABO1-AES-256-GCM",
  vaultCredentialEncryption: "VAULT-AES-256-GCM",
  wrap: "AES-GCM",
})

export const KEY_ENVELOPE_LIMITS = Object.freeze({
  maxRecords: 64,
  maxArchives: 128,
  maxArchiveBytes: 4 * 1024 * 1024,
  maxText: 1024,
})

export const KEY_LINEAGE_RECORD_FORMAT = CUSTODY_FORMATS.keyLineage
export const KEY_LINEAGE_SIGNATURE_TYPE = CUSTODY_SIGNATURE_TYPES.lineage
export { KEY_LINEAGE_PURPOSES }

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const BASE64URL = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const KEY_REF = /^[a-f0-9]{16}$/
const NAMESPACE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/

function namespaceValue(value, label) {
  if (typeof value !== "string" || !NAMESPACE_TOKEN.test(value)) refuse(`${label} is not a bounded namespace`)
  return value
}

function keyRefValue(value, label) {
  if (typeof value !== "string" || !KEY_REF.test(value)) refuse(`${label} is not a key reference fingerprint`)
  return value
}

function signatureValue(value, label) {
  if (typeof value !== "string" || value.length > 4096 || !BASE64URL.test(value)) {
    refuse(`${label} signature is malformed`)
  }
  return value
}

export function encodeBase64(bytes) {
  return Buffer.from(bytes).toString("base64")
}

export function decodeCanonicalBase64(value, label, maxBytes = KEY_ENVELOPE_LIMITS.maxArchiveBytes) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 ||
    value.length > Math.ceil(maxBytes / 3) * 4 || !BASE64.test(value)) {
    refuse(`${label} is not canonical bounded base64`)
  }
  const binary = atob(value)
  if (btoa(binary) !== value) refuse(`${label} is not canonical base64`)
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  if (bytes.byteLength > maxBytes) refuse(`${label} exceeds the byte limit`)
  return bytes
}

export function bytesDigest(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function validateArchiveDescriptor(value, label = "archive descriptor") {
  exact(value, ["format", "version", "byteLength", "sha256"], label)
  literal(value.format, "ABO1", `${label} format`)
  literal(value.version, 1, `${label} version`)
  integerValue(value.byteLength, `${label} byteLength`, 1)
  hashValue(value.sha256, `${label} sha256`)
  return value
}

export function validateKeyWrap(value) {
  exact(value, ["algorithm", "iv", "ciphertext"], "key wrap")
  literal(value.algorithm, KEY_ENVELOPE_ALGORITHMS.wrap, "key wrap algorithm")
  const iv = decodeCanonicalBase64(value.iv, "key wrap iv", 12)
  if (iv.byteLength !== 12) refuse("key wrap iv has an unsupported length")
  const ciphertext = decodeCanonicalBase64(value.ciphertext, "key wrap ciphertext", 48)
  if (ciphertext.byteLength !== 48) refuse("key wrap ciphertext has an unsupported length")
  return value
}

export function validateKeyEnvelope(value) {
  exact(value, [
    "format", "version", "tenantID", "workspaceID", "ledgerScope", "archiveNamespace", "keyID",
    "lineageDigest", "lineageRevision", "purpose", "algorithm", "archive", "wrap", "issuedAt",
    "expiresAt", "signature",
  ], "key envelope")
  literal(value.format, KEY_ENVELOPE_FORMATS.keyEnvelope, "key envelope format")
  literal(value.version, 1, "key envelope version")
  validateScopeFields(value, "key envelope")
  namespaceValue(value.archiveNamespace, "key envelope archiveNamespace")
  idValue(value.keyID, "key envelope keyID")
  hashValue(value.lineageDigest, "key envelope lineage digest")
  integerValue(value.lineageRevision, "key envelope lineage revision", 1)
  literal(value.purpose, "archive-encryption", "key envelope purpose")
  literal(value.algorithm, KEY_ENVELOPE_ALGORITHMS.archiveEncryption, "key envelope algorithm")
  validateArchiveDescriptor(value.archive, "key envelope archive")
  validateKeyWrap(value.wrap)
  integerValue(value.issuedAt, "key envelope issuedAt", 0)
  integerValue(value.expiresAt, "key envelope expiresAt", 1)
  if (value.expiresAt <= value.issuedAt) refuse("key envelope expiry is not after issue")
  signatureValue(value.signature, "key envelope")
  return value
}

function validateOriginalScope(value) {
  exact(value, ["derivation", "workspaceID", "keyRef"], "legacy mapping original scope")
  literal(value.derivation, "workspace-hkdf-v1", "legacy mapping derivation")
  idValue(value.workspaceID, "legacy mapping original workspaceID")
  keyRefValue(value.keyRef, "legacy mapping original keyRef")
  return value
}

function validateLegacyMappingTarget(kind, value, originalScope) {
  if (kind === "archive-abo1") {
    exact(value, ["kind", "archive"], "legacy mapping target")
    literal(value.kind, "archive-abo1", "legacy mapping target kind")
    validateArchiveDescriptor(value.archive, "legacy mapping archive")
    return value
  }
  if (kind === "vault-secret") {
    exact(value, ["kind", "vaultRecord"], "legacy mapping target")
    literal(value.kind, "vault-secret", "legacy mapping target kind")
    exact(value.vaultRecord, ["workspaceID", "secretKey", "ciphertextDigest"], "legacy vault record target")
    idValue(value.vaultRecord.workspaceID, "legacy vault target workspaceID")
    idValue(value.vaultRecord.secretKey, "legacy vault target secretKey")
    hashValue(value.vaultRecord.ciphertextDigest, "legacy vault target ciphertext digest")
    if (value.vaultRecord.workspaceID !== originalScope.workspaceID) {
      refuse("legacy vault target workspace differs from original scope")
    }
    return value
  }
  refuse("legacy mapping kind is unsupported")
}

export function validateLegacyKeyMapping(value) {
  exact(value, [
    "format", "version", "mappingID", "kind", "tenantID", "workspaceID", "ledgerScope",
    "archiveNamespace", "purpose", "algorithm", "keyID", "lineageDigest", "originalScope",
    "target", "issuedAt", "expiresAt", "signature",
  ], "legacy key mapping")
  literal(value.format, KEY_ENVELOPE_FORMATS.legacyMapping, "legacy key mapping format")
  literal(value.version, 1, "legacy key mapping version")
  uuidValue(value.mappingID, "legacy key mapping ID")
  if (!["archive-abo1", "vault-secret"].includes(value.kind)) refuse("legacy key mapping kind is unsupported")
  validateScopeFields(value, "legacy key mapping")
  namespaceValue(value.archiveNamespace, "legacy key mapping archiveNamespace")
  const expectedPurpose = value.kind === "archive-abo1" ? "archive-encryption" : "vault-credential-encryption"
  literal(value.purpose, expectedPurpose, "legacy key mapping purpose")
  literal(value.algorithm, KEY_LINEAGE_PURPOSES[expectedPurpose], "legacy key mapping algorithm")
  idValue(value.keyID, "legacy key mapping keyID")
  hashValue(value.lineageDigest, "legacy key mapping lineage digest")
  validateOriginalScope(value.originalScope)
  validateLegacyMappingTarget(value.kind, value.target, value.originalScope)
  integerValue(value.issuedAt, "legacy key mapping issuedAt", 0)
  integerValue(value.expiresAt, "legacy key mapping expiresAt", 1)
  if (value.expiresAt <= value.issuedAt) refuse("legacy key mapping expiry is not after issue")
  signatureValue(value.signature, "legacy key mapping")
  return value
}

function validateLineageLogRecords(value, validateRecord) {
  exact(value, ["format", "version", "records"], "key lineage log")
  literal(value.format, KEY_ENVELOPE_FORMATS.lineageLog, "key lineage log format")
  literal(value.version, 1, "key lineage log version")
  if (!Array.isArray(value.records) || value.records.length === 0 ||
    value.records.length > KEY_ENVELOPE_LIMITS.maxRecords) refuse("key lineage log records are invalid")
  for (const record of value.records) validateRecord(record)
  return value
}

/** Purpose-scoped lineage log validation defaulting to archive purpose. */
export function validateLineageLog(value, expectedPurpose = "archive-encryption") {
  if (expectedPurpose !== "archive-encryption" && expectedPurpose !== "vault-credential-encryption") {
    refuse("key lineage required purpose is unsupported")
  }
  return validateLineageLogRecords(value, record => validateKeyLineage(record, expectedPurpose))
}

/** Explicit shape-only lineage log validation for storage reads before purpose verification. */
export function validateLineageLogShape(value) {
  return validateLineageLogRecords(value, validateKeyLineageShape)
}

export function validateArchiveRecord(value) {
  exact(value, [
    "format", "version", "archiveID", "revisionNumber", "tenantID", "workspaceID", "ledgerScope",
    "archiveNamespace", "archiveCiphertext", "envelope", "activatedAt",
  ], "envelope archive record")
  literal(value.format, KEY_ENVELOPE_FORMATS.archiveRecord, "envelope archive record format")
  literal(value.version, 1, "envelope archive record version")
  idValue(value.archiveID, "envelope archive record archiveID")
  integerValue(value.revisionNumber, "envelope archive record revisionNumber", 1)
  validateScopeFields(value, "envelope archive record")
  namespaceValue(value.archiveNamespace, "envelope archive record archiveNamespace")
  const bytes = decodeCanonicalBase64(value.archiveCiphertext, "envelope archive ciphertext")
  validateKeyEnvelope(value.envelope)
  for (const field of ["tenantID", "workspaceID", "ledgerScope", "archiveNamespace"]) {
    if (value.envelope[field] !== value[field]) refuse("envelope archive record scope differs from its key envelope")
  }
  if (bytes.byteLength !== value.envelope.archive.byteLength ||
    bytesDigest(bytes) !== value.envelope.archive.sha256) {
    refuse("envelope archive record ciphertext differs from its key envelope descriptor")
  }
  integerValue(value.activatedAt, "envelope archive record activatedAt", 0)
  return value
}

function archiveKey(record) {
  return `${record.archiveID}/${record.revisionNumber}`
}

export function validateArchiveStore(value) {
  exact(value, ["format", "version", "head", "active", "backups", "verified"], "envelope archive store")
  literal(value.format, KEY_ENVELOPE_FORMATS.archiveStore, "envelope archive store format")
  literal(value.version, 1, "envelope archive store version")
  for (const list of [value.head, value.active, value.backups, value.verified]) {
    if (!Array.isArray(list) || list.length > KEY_ENVELOPE_LIMITS.maxArchives) {
      refuse("envelope archive store collection is invalid")
    }
  }
  if (value.head.length !== value.active.length) refuse("envelope archive head differs from active records")
  const records = new Map()
  for (const record of [...value.active, ...value.backups]) {
    validateArchiveRecord(record)
    const key = archiveKey(record)
    if (records.has(key)) refuse("envelope archive store repeats an archive revision")
    records.set(key, record)
  }
  const activeByID = new Map()
  for (const record of value.active) {
    if (activeByID.has(record.archiveID)) refuse("envelope archive store has duplicate active archive IDs")
    activeByID.set(record.archiveID, record)
  }
  const headIDs = new Set()
  for (const entry of value.head) {
    exact(entry, ["archiveID", "revisionNumber", "archiveDigest", "envelopeDigest"], "envelope archive head entry")
    idValue(entry.archiveID, "envelope archive head archiveID")
    integerValue(entry.revisionNumber, "envelope archive head revisionNumber", 1)
    hashValue(entry.archiveDigest, "envelope archive head archive digest")
    hashValue(entry.envelopeDigest, "envelope archive head envelope digest")
    const record = activeByID.get(entry.archiveID)
    if (!record || headIDs.has(entry.archiveID)) refuse("envelope archive head entry has no unique active record")
    headIDs.add(entry.archiveID)
    if (record.revisionNumber !== entry.revisionNumber ||
      record.envelope.archive.sha256 !== entry.archiveDigest ||
      custodyDigest(record.envelope) !== entry.envelopeDigest) {
      refuse("envelope archive head entry differs from its active record")
    }
  }
  const verified = new Set()
  for (const entry of value.verified) {
    exact(entry, ["archiveID", "revisionNumber", "archiveDigest"], "envelope archive verified entry")
    idValue(entry.archiveID, "envelope archive verified archiveID")
    integerValue(entry.revisionNumber, "envelope archive verified revisionNumber", 1)
    hashValue(entry.archiveDigest, "envelope archive verified archive digest")
    const key = `${entry.archiveID}/${entry.revisionNumber}`
    if (verified.has(key)) refuse("envelope archive store repeats a verified revision")
    const record = records.get(key)
    if (!record || record.envelope.archive.sha256 !== entry.archiveDigest) {
      refuse("envelope archive verified entry has no matching retained record")
    }
    verified.add(key)
  }
  return value
}

export function validateRewrapJournal(value) {
  exact(value, [
    "format", "version", "archiveID", "phase", "fromRevision", "toRevision", "stagedRecord",
    "lineageDigest", "lineageRevision", "plaintextDigest", "updatedAt",
  ], "archive rewrap journal")
  literal(value.format, KEY_ENVELOPE_FORMATS.rewrapJournal, "archive rewrap journal format")
  literal(value.version, 1, "archive rewrap journal version")
  idValue(value.archiveID, "archive rewrap journal archiveID")
  if (!["staged", "published"].includes(value.phase)) refuse("archive rewrap journal phase is unsupported")
  integerValue(value.fromRevision, "archive rewrap journal fromRevision", 1)
  integerValue(value.toRevision, "archive rewrap journal toRevision", 1)
  if (value.toRevision !== value.fromRevision + 1) refuse("archive rewrap journal revision jump is unsupported")
  validateArchiveRecord(value.stagedRecord)
  if (value.stagedRecord.archiveID !== value.archiveID ||
    value.stagedRecord.revisionNumber !== value.toRevision) {
    refuse("archive rewrap journal staged record differs from its target")
  }
  hashValue(value.lineageDigest, "archive rewrap journal lineage digest")
  integerValue(value.lineageRevision, "archive rewrap journal lineage revision", 1)
  hashValue(value.plaintextDigest, "archive rewrap journal plaintext digest")
  if (value.lineageDigest !== value.stagedRecord.envelope.lineageDigest ||
    value.lineageRevision !== value.stagedRecord.envelope.lineageRevision) {
    refuse("archive rewrap journal lineage binding differs from its staged envelope")
  }
  integerValue(value.updatedAt, "archive rewrap journal updatedAt", 0)
  return value
}

export function recordDigest(value) {
  return custodyDigest(value)
}

export function canonicalRecordJson(value) {
  return canonicalCustodyJson(value)
}
