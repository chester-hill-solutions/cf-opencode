// Strict schemas, canonical digests and record validators for synthetic custody-floor fixtures.
// No production runtime wiring, Cloudflare surface, network call or independent custody claim.
import { createHash } from "node:crypto"
import { CompactSign, compactVerify, importPKCS8, importSPKI } from "jose"
import { WRITER_HASH, WRITER_UUID } from "./workspace.mjs"

export const CUSTODY_SYNTHETIC_LABEL = "synthetic-fixture-only-not-independent-custody"
export const CUSTODY_FORMATS = Object.freeze({
  cut: "aboiteau-custody-cut",
  freezeReceipt: "aboiteau-custody-freeze-receipt",
  stopEvidence: "aboiteau-custody-stop-evidence",
  floor: "aboiteau-custody-floor",
  tenantMapping: "aboiteau-custody-tenant-mapping",
  keyLineage: "aboiteau-custody-key-lineage",
  envelope: "aboiteau-custody-envelope",
  manifest: "aboiteau-custody-manifest",
  authorization: "aboiteau-custody-restore-authorization",
  payload: "aboiteau-custody-export-payload",
  head: "aboiteau-custody-floor-head",
  headEntry: "aboiteau-custody-floor-head-entry",
  headLock: "aboiteau-custody-floor-head-lock",
})
export const CUSTODY_SIGNATURE_TYPES = Object.freeze({
  floor: "aboiteau-custody-floor-v1",
  mapping: "aboiteau-custody-tenant-mapping-v1",
  lineage: "aboiteau-custody-key-lineage-v1",
  authorization: "aboiteau-custody-restore-authorization-v1",
})
/** Purpose-to-algorithm pairs accepted by the shared signed key-lineage record. */
export const KEY_LINEAGE_PURPOSES = Object.freeze({
  "archive-encryption": "ABO1-AES-256-GCM",
  "vault-credential-encryption": "VAULT-AES-256-GCM",
})

/** Safe purpose lookup (own properties only) used by fixture lineage validation. */
export function keyLineageAlgorithmFor(purpose) {
  if (typeof purpose !== "string" || !Object.hasOwn(KEY_LINEAGE_PURPOSES, purpose)) return undefined
  return KEY_LINEAGE_PURPOSES[purpose]
}

export const HEAD_FILE = "floor-head.json"
export const MAX_HEAD_BYTES = 256 * 1024
// Logical entry cap; the writer also enforces MAX_HEAD_BYTES on the serialized head before replacement.
export const MAX_HEAD_ENTRIES = 256
const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024
const MAX_COLLECTION = 64
const MAX_STOP_WRITERS = 32
const MAX_TEXT = 1024
const encoder = new TextEncoder()
export const decoder = new TextDecoder("utf-8", { fatal: true })
const ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const NAMESPACE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const BASE64URL = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const REQUIRED_PARTS = Object.freeze([
  "checkpoints", "conversationState", "identity", "keyReferences", "ledger", "settings",
])
const TRUST_FIELDS = [
  "floorSignerSPKI", "mappingSignerSPKI", "keyAuthoritySPKI", "operatorAuthorizerSPKI",
]

export class CustodyRefusalError extends Error {
  constructor(reason) {
    super(`Custody refused: ${reason}`)
    this.name = "CustodyRefusalError"
    this.code = "CUSTODY_REFUSED"
  }
}

export function refuse(reason) {
  throw new CustodyRefusalError(reason)
}

export function isRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function exact(value, keys, label) {
  if (!isRecord(value)) refuse(`${label} is malformed`)
  const actual = Object.keys(value)
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    refuse(`${label} has missing or unknown fields`)
  }
  return value
}

export function literal(value, expected, label) {
  if (value !== expected) refuse(`${label} is unsupported`)
}

export function hashValue(value, label) {
  if (typeof value !== "string" || !WRITER_HASH.test(value)) refuse(`${label} is not a SHA-256 digest`)
  return value.toLowerCase()
}

export function uuidValue(value, label) {
  if (typeof value !== "string" || !WRITER_UUID.test(value)) refuse(`${label} is not a UUID`)
  return value
}

export function idValue(value, label) {
  if (typeof value !== "string" || !ID_TOKEN.test(value)) refuse(`${label} is not a bounded identifier`)
  return value
}

function namespaceValue(value, label) {
  if (typeof value !== "string" || !NAMESPACE_TOKEN.test(value)) refuse(`${label} is not a bounded namespace`)
  return value
}

function hasControlCharacters(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function textValue(value, label, max = MAX_TEXT, allowEmpty = false) {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && value.length === 0) ||
    hasControlCharacters(value)) refuse(`${label} is not bounded text`)
  return value
}

export function integerValue(value, label, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) refuse(`${label} is not a bounded integer`)
  return value
}

function signatureValue(value, label) {
  if (typeof value !== "string" || value.length > 4096 || !BASE64URL.test(value)) {
    refuse(`${label} signature is malformed`)
  }
  return value
}

/** Canonical JSON is sorted-key JSON with no whitespace; signatures and digests cover it. */
export function canonicalCustodyJson(value) {
  if (value === null) return "null"
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON cannot encode a non-finite number")
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalCustodyJson).join(",")}]`
  if (isRecord(value)) {
    const entries = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalCustodyJson(value[key])}`)
    return `{${entries.join(",")}}`
  }
  throw new TypeError("Canonical JSON value is unsupported")
}

export function custodyDigest(value) {
  return createHash("sha256").update(encoder.encode(canonicalCustodyJson(value))).digest("hex")
}

function bytesDigest(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function scopeOf(value) {
  return [value.tenantID, value.workspaceID, value.ledgerScope].join("/")
}

export function validateScopeFields(value, label) {
  uuidValue(value.tenantID, `${label} tenantID`)
  uuidValue(value.workspaceID, `${label} workspaceID`)
  idValue(value.ledgerScope, `${label} ledgerScope`)
}

function publicKeyBody(anchor, field) {
  if (typeof anchor !== "string" || anchor.length < 64 || anchor.length > 4096) refuse(`trust anchor ${field} is invalid`)
  const lines = anchor.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length < 3 || lines[0] !== "-----BEGIN PUBLIC KEY-----" ||
    lines[lines.length - 1] !== "-----END PUBLIC KEY-----") refuse(`trust anchor ${field} is invalid`)
  const body = lines.slice(1, -1).join("")
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) refuse(`trust anchor ${field} is invalid`)
  return body
}

export function validateTrustAnchors(value) {
  exact(value, TRUST_FIELDS, "trust anchors")
  const seen = new Map()
  for (const field of TRUST_FIELDS) {
    const body = publicKeyBody(value[field], field)
    if (seen.has(body)) refuse(`trust anchors must be distinct across roles (${seen.get(body)} and ${field})`)
    seen.set(body, field)
  }
  return value
}

export function validateExpected(value) {
  exact(value, ["tenantID", "workspaceID", "ledgerScope", "archiveNamespace"], "expected restore scope")
  validateScopeFields(value, "expected restore scope")
  namespaceValue(value.archiveNamespace, "expected archive namespace")
  return value
}

export async function signCustodyRecord(payload, privatePem, headerType) {
  const key = await importPKCS8(privatePem, "ES256")
  const bytes = encoder.encode(canonicalCustodyJson(payload))
  const signature = await new CompactSign(bytes).setProtectedHeader({ typ: headerType, alg: "ES256" }).sign(key)
  return { ...payload, signature }
}

export async function verifySignature(record, anchor, headerType, label) {
  const { signature, ...payload } = record
  let key
  try { key = await importSPKI(anchor, "ES256") }
  catch { refuse(`${label} trust anchor is not an ES256 public key`) }
  let verified
  try { verified = await compactVerify(signature, key, { algorithms: ["ES256"] }) }
  catch { refuse(`${label} signature is invalid or signed by a different key`) }
  if (JSON.stringify(verified.protectedHeader) !== JSON.stringify({ typ: headerType, alg: "ES256" })) {
    refuse(`${label} signature header is unsupported`)
  }
  let raw
  try { raw = decoder.decode(verified.payload) }
  catch { refuse(`${label} signature payload is not UTF-8`) }
  if (raw !== canonicalCustodyJson(payload)) refuse(`${label} signature does not cover the canonical record`)
}

function validateCheckpoint(value, label) {
  exact(value, ["workspaceID", "revisionID", "sha256"], label)
  uuidValue(value.workspaceID, `${label} workspaceID`)
  uuidValue(value.revisionID, `${label} revisionID`)
  hashValue(value.sha256, `${label} sha256`)
  return value
}

export function validateCut(value) {
  exact(value, ["format", "version", "tenantID", "workspaceID", "ledgerScope", "generation", "revisionID", "checkpointSHA256"], "custody cut")
  literal(value.format, CUSTODY_FORMATS.cut, "custody cut format")
  literal(value.version, 1, "custody cut version")
  validateScopeFields(value, "custody cut")
  integerValue(value.generation, "custody cut generation", 1)
  uuidValue(value.revisionID, "custody cut revisionID")
  hashValue(value.checkpointSHA256, "custody cut checkpointSHA256")
  return value
}

export function validateBounds(value) {
  exact(value, ["ledgerHighWater", "receiptBound", "deletionBound", "retentionExpiresAt"], "custody bounds")
  integerValue(value.ledgerHighWater, "ledger bound", 0)
  integerValue(value.receiptBound, "receipt bound", 0)
  integerValue(value.deletionBound, "deletion bound", 0)
  integerValue(value.retentionExpiresAt, "retention expiry", 1)
  return value
}

function validateStopEvidence(value) {
  exact(value, ["format", "version", "generation", "checkedAt", "stoppedWriters"], "stop evidence")
  literal(value.format, CUSTODY_FORMATS.stopEvidence, "stop evidence format")
  literal(value.version, 1, "stop evidence version")
  integerValue(value.generation, "stop evidence generation", 1)
  integerValue(value.checkedAt, "stop evidence checkedAt", 0)
  if (!Array.isArray(value.stoppedWriters) || value.stoppedWriters.length === 0 || value.stoppedWriters.length > MAX_STOP_WRITERS) {
    refuse("stop evidence must list at least one stopped writer within the bounded limit")
  }
  const seen = new Set()
  for (const writer of value.stoppedWriters) {
    exact(writer, ["writerID", "fence", "evidenceSHA256"], "stopped writer")
    uuidValue(writer.writerID, "stopped writer ID")
    integerValue(writer.fence, "stopped writer fence", 1)
    if (writer.fence < value.generation) refuse("stopped writer fence precedes stop evidence generation")
    hashValue(writer.evidenceSHA256, "stopped writer evidence")
    if (seen.has(writer.writerID)) refuse("stop evidence repeats a writer")
    seen.add(writer.writerID)
  }
  return value
}

export function validateFreezeReceipt(value) {
  exact(value, [
    "format", "version", "receiptID", "tenantID", "workspaceID", "ledgerScope", "cutDigest",
    "generation", "writerStoppedGeneration", "stopEvidence", "stopEvidenceDigest", "issuedAt",
  ], "freeze receipt")
  literal(value.format, CUSTODY_FORMATS.freezeReceipt, "freeze receipt format")
  literal(value.version, 1, "freeze receipt version")
  uuidValue(value.receiptID, "freeze receipt ID")
  validateScopeFields(value, "freeze receipt")
  hashValue(value.cutDigest, "freeze receipt cut digest")
  integerValue(value.generation, "freeze receipt generation", 1)
  integerValue(value.writerStoppedGeneration, "freeze receipt writer-stopped generation", 1)
  validateStopEvidence(value.stopEvidence)
  const digest = hashValue(value.stopEvidenceDigest, "freeze receipt stop evidence digest")
  if (digest !== custodyDigest(value.stopEvidence)) refuse("freeze receipt stop evidence digest differs")
  integerValue(value.issuedAt, "freeze receipt issuedAt", 0)
  return value
}

export function validateTenantMapping(value) {
  exact(value, [
    "format", "version", "mappingID", "tenantID", "workspaceID", "ledgerScope", "accountID",
    "principalID", "agentID", "conversationID", "archiveNamespace", "keyID", "issuedAt", "expiresAt", "signature",
  ], "tenant mapping")
  literal(value.format, CUSTODY_FORMATS.tenantMapping, "tenant mapping format")
  literal(value.version, 1, "tenant mapping version")
  uuidValue(value.mappingID, "tenant mapping ID")
  validateScopeFields(value, "tenant mapping")
  idValue(value.accountID, "tenant mapping accountID")
  idValue(value.principalID, "tenant mapping principalID")
  idValue(value.agentID, "tenant mapping agentID")
  idValue(value.conversationID, "tenant mapping conversationID")
  namespaceValue(value.archiveNamespace, "tenant mapping archive namespace")
  idValue(value.keyID, "tenant mapping keyID")
  integerValue(value.issuedAt, "tenant mapping issuedAt", 0)
  integerValue(value.expiresAt, "tenant mapping expiresAt", 1)
  if (value.expiresAt <= value.issuedAt) refuse("tenant mapping expiry is not after issue")
  signatureValue(value.signature, "tenant mapping")
  return value
}

function validateKeyLineageRecord(value, expectedPurpose) {
  exact(value, [
    "format", "version", "keyID", "tenantID", "workspaceID", "ledgerScope", "purpose", "algorithm",
    "state", "supersedes", "revokedAt", "issuedAt", "signature",
  ], "key lineage")
  literal(value.format, CUSTODY_FORMATS.keyLineage, "key lineage format")
  literal(value.version, 1, "key lineage version")
  idValue(value.keyID, "key lineage keyID")
  validateScopeFields(value, "key lineage")
  const purposeAlgorithm = keyLineageAlgorithmFor(value.purpose)
  if (!purposeAlgorithm) refuse("key lineage purpose is unsupported")
  if (expectedPurpose !== undefined) {
    if (keyLineageAlgorithmFor(expectedPurpose) === undefined) refuse("key lineage required purpose is unsupported")
    if (value.purpose !== expectedPurpose) refuse("key lineage purpose differs from required purpose")
  }
  literal(value.algorithm, purposeAlgorithm, "key lineage algorithm")
  if (!["active", "rotated", "revoked"].includes(value.state)) refuse("key lineage state is unsupported")
  if (value.supersedes !== null) idValue(value.supersedes, "key lineage supersedes")
  if (value.revokedAt !== null) integerValue(value.revokedAt, "key lineage revokedAt", 0)
  if (value.state === "revoked" && value.revokedAt === null) refuse("revoked key lineage lacks revokedAt")
  if (value.state !== "revoked" && value.revokedAt !== null) refuse("active or rotated key lineage carries revokedAt")
  integerValue(value.issuedAt, "key lineage issuedAt", 0)
  signatureValue(value.signature, "key lineage")
  return value
}

/** Archive-purpose validation by default; vault-purpose records are accepted only by the legacy Vault path. */
export function validateKeyLineage(value, expectedPurpose = "archive-encryption") {
  return validateKeyLineageRecord(value, expectedPurpose)
}

/** Shape validation for a stored lineage log before a purpose-scoped verifier resolves it. */
export function validateKeyLineageShape(value) {
  return validateKeyLineageRecord(value, undefined)
}

function validateDeletionEntries(list, label) {
  if (!Array.isArray(list) || list.length > MAX_COLLECTION) refuse(`${label} is invalid`)
  const seen = new Set()
  for (const item of list) {
    exact(item, ["deletionID", "target", "deletedAt"], "deletion entry")
    uuidValue(item.deletionID, "deletion ID")
    idValue(item.target, "deletion target")
    integerValue(item.deletedAt, "deletion timestamp", 0)
    if (seen.has(item.deletionID)) refuse("deletion inventory repeats an entry")
    seen.add(item.deletionID)
  }
  return list
}

export function validateDeletionInventory(list, bound) {
  validateDeletionEntries(list, "deletion inventory")
  if (list.length !== bound) refuse("deletion inventory does not match deletion bound")
  return list
}

export function validateReceiptIDs(list, bound) {
  if (!Array.isArray(list) || list.length > MAX_COLLECTION) refuse("acknowledged receipt inventory is invalid")
  if (list.length !== bound) refuse("acknowledged receipt inventory does not match receipt bound")
  const seen = new Set()
  for (const id of list) {
    uuidValue(id, "acknowledged receipt ID")
    if (seen.has(id)) refuse("acknowledged receipt inventory repeats an ID")
    seen.add(id)
  }
  return list
}

export function assertDeletionInventoryMonotonic(next, previous, label) {
  const nextByID = new Map(next.map(item => [item.deletionID, item]))
  for (const prior of previous) {
    const current = nextByID.get(prior.deletionID)
    if (!current || canonicalCustodyJson(current) !== canonicalCustodyJson(prior)) {
      refuse(`${label} deletion inventory drops or replaces a prior entry`)
    }
  }
}

export function assertReceiptIDsMonotonic(next, previous, label) {
  const nextIDs = new Set(next)
  for (const id of previous) {
    if (!nextIDs.has(id)) refuse(`${label} acknowledged receipt inventory drops or replaces a prior ID`)
  }
}

export function validateFloor(value) {
  exact(value, [
    "format", "version", "sequence", "previousFloorDigest", "tenantID", "workspaceID", "ledgerScope",
    "tenantMappingID", "tenantMappingDigest", "keyID", "keyLineageDigest", "cut", "cutDigest",
    "checkpoint", "archiveDigest", "manifestDigest", "freezeReceiptDigest", "freezeGeneration",
    "stopEvidenceDigest", "bounds", "deletionInventory", "acknowledgedReceiptIDs", "issuedAt", "expiresAt", "signature",
  ], "floor record")
  literal(value.format, CUSTODY_FORMATS.floor, "floor record format")
  literal(value.version, 1, "floor record version")
  integerValue(value.sequence, "floor sequence", 1)
  if (value.sequence === 1 && value.previousFloorDigest !== null) refuse("first floor record has a previous digest")
  if (value.sequence > 1 && value.previousFloorDigest === null) refuse("floor previous digest is missing")
  if (value.previousFloorDigest !== null) hashValue(value.previousFloorDigest, "floor previous digest")
  validateScopeFields(value, "floor record")
  uuidValue(value.tenantMappingID, "floor mapping ID")
  hashValue(value.tenantMappingDigest, "floor mapping digest")
  idValue(value.keyID, "floor keyID")
  hashValue(value.keyLineageDigest, "floor key lineage digest")
  validateCut(value.cut)
  if (value.cut.tenantID !== value.tenantID || value.cut.workspaceID !== value.workspaceID ||
    value.cut.ledgerScope !== value.ledgerScope) refuse("floor cut scope differs")
  if (hashValue(value.cutDigest, "floor cut digest") !== custodyDigest(value.cut)) refuse("floor cut digest differs")
  validateCheckpoint(value.checkpoint, "floor checkpoint")
  if (value.checkpoint.workspaceID !== value.workspaceID || value.checkpoint.revisionID !== value.cut.revisionID ||
    value.checkpoint.sha256 !== value.cut.checkpointSHA256) refuse("floor checkpoint differs from cut")
  hashValue(value.archiveDigest, "floor archive digest")
  hashValue(value.manifestDigest, "floor manifest digest")
  hashValue(value.freezeReceiptDigest, "floor freeze receipt digest")
  integerValue(value.freezeGeneration, "floor freeze generation", 1)
  if (value.freezeGeneration !== value.cut.generation) refuse("floor freeze generation differs from cut generation")
  hashValue(value.stopEvidenceDigest, "floor stop evidence digest")
  validateBounds(value.bounds)
  validateDeletionInventory(value.deletionInventory, value.bounds.deletionBound)
  validateReceiptIDs(value.acknowledgedReceiptIDs, value.bounds.receiptBound)
  integerValue(value.issuedAt, "floor issuedAt", 0)
  integerValue(value.expiresAt, "floor expiresAt", 1)
  if (value.expiresAt <= value.issuedAt) refuse("floor expiry is not after issue")
  if (value.bounds.retentionExpiresAt < value.issuedAt) refuse("retention expiry precedes floor issue")
  signatureValue(value.signature, "floor record")
  return value
}

function validateExpiry(value, label) {
  exact(value, ["issuedAt", "expiresAt", "retentionExpiresAt"], label)
  integerValue(value.issuedAt, `${label} issuedAt`, 0)
  integerValue(value.expiresAt, `${label} expiresAt`, 1)
  integerValue(value.retentionExpiresAt, `${label} retention expiry`, 1)
  if (value.expiresAt <= value.issuedAt) refuse(`${label} expiry is not after issue`)
  if (value.retentionExpiresAt < value.issuedAt) refuse(`${label} retention expiry precedes issue`)
  return value
}

function validateManifest(value) {
  exact(value, [
    "format", "version", "tenantID", "workspaceID", "ledgerScope", "archiveNamespace", "keyID",
    "keyLineageDigest", "cutDigest", "checkpoint", "expiry", "archive", "parts",
  ], "archive manifest")
  literal(value.format, CUSTODY_FORMATS.manifest, "archive manifest format")
  literal(value.version, 1, "archive manifest version")
  validateScopeFields(value, "archive manifest")
  namespaceValue(value.archiveNamespace, "archive manifest namespace")
  idValue(value.keyID, "archive manifest keyID")
  hashValue(value.keyLineageDigest, "archive manifest key lineage digest")
  hashValue(value.cutDigest, "archive manifest cut digest")
  validateCheckpoint(value.checkpoint, "archive manifest checkpoint")
  validateExpiry(value.expiry, "archive manifest expiry")
  exact(value.archive, ["format", "version", "byteLength", "sha256"], "archive descriptor")
  literal(value.archive.format, "ABO1", "archive descriptor format")
  literal(value.archive.version, 1, "archive descriptor version")
  integerValue(value.archive.byteLength, "archive byte length", 1)
  hashValue(value.archive.sha256, "archive digest")
  if (!Array.isArray(value.parts) || value.parts.length !== REQUIRED_PARTS.length) refuse("manifest export parts are incomplete")
  value.parts.forEach((part, index) => {
    exact(part, ["name", "count", "sha256"], "manifest part")
    literal(part.name, REQUIRED_PARTS[index], "manifest part order")
    integerValue(part.count, "manifest part count", 0)
    hashValue(part.sha256, "manifest part digest")
  })
  return value
}

function decodeCiphertext(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 ||
    value.length > Math.ceil(MAX_ARCHIVE_BYTES / 3) * 4 || !BASE64.test(value)) {
    refuse("archive ciphertext is not canonical bounded base64")
  }
  const binary = atob(value)
  if (btoa(binary) !== value) refuse("archive ciphertext is not canonical base64")
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) refuse("archive exceeds the byte limit")
  return bytes
}

export function validateEnvelope(value) {
  exact(value, ["format", "version", "manifest", "ciphertext"], "custody envelope")
  literal(value.format, CUSTODY_FORMATS.envelope, "custody envelope format")
  literal(value.version, 1, "custody envelope version")
  validateManifest(value.manifest)
  const bytes = decodeCiphertext(value.ciphertext)
  if (bytes.byteLength !== value.manifest.archive.byteLength) refuse("archive length differs from manifest")
  if (bytesDigest(bytes) !== value.manifest.archive.sha256.toLowerCase()) refuse("archive digest differs from manifest")
  return bytes
}

export function validateAuthorization(value) {
  exact(value, [
    "format", "version", "authorizationID", "tenantID", "workspaceID", "ledgerScope", "archiveNamespace",
    "principalID", "keyID", "archiveDigest", "manifestDigest", "floorSequence", "floorDigest",
    "issuedAt", "expiresAt", "signature",
  ], "restore authorization")
  literal(value.format, CUSTODY_FORMATS.authorization, "restore authorization format")
  literal(value.version, 1, "restore authorization version")
  uuidValue(value.authorizationID, "restore authorization ID")
  validateScopeFields(value, "restore authorization")
  namespaceValue(value.archiveNamespace, "restore authorization namespace")
  idValue(value.principalID, "restore authorization principalID")
  idValue(value.keyID, "restore authorization keyID")
  hashValue(value.archiveDigest, "restore authorization archive digest")
  hashValue(value.manifestDigest, "restore authorization manifest digest")
  integerValue(value.floorSequence, "restore authorization floor sequence", 1)
  hashValue(value.floorDigest, "restore authorization floor digest")
  integerValue(value.issuedAt, "restore authorization issuedAt", 0)
  integerValue(value.expiresAt, "restore authorization expiresAt", 1)
  if (value.expiresAt <= value.issuedAt) refuse("restore authorization expiry is not after issue")
  signatureValue(value.signature, "restore authorization")
  return value
}

function validateConversationState(value) {
  exact(value, ["conversations"], "conversation state part")
  if (!Array.isArray(value.conversations) || value.conversations.length > MAX_COLLECTION) refuse("conversation state is invalid")
  for (const conversation of value.conversations) {
    exact(conversation, ["conversationID", "title", "messages"], "conversation")
    idValue(conversation.conversationID, "conversation ID")
    textValue(conversation.title, "conversation title", 256)
    if (!Array.isArray(conversation.messages) || conversation.messages.length > MAX_COLLECTION) refuse("conversation messages are invalid")
    for (const message of conversation.messages) {
      exact(message, ["role", "text"], "message")
      if (!["user", "assistant", "tool"].includes(message.role)) refuse("message role is unsupported")
      textValue(message.text, "message text", MAX_TEXT, true)
    }
  }
  return value
}

function validateIdentity(value) {
  exact(value, ["tenantID", "workspaceID", "ledgerScope", "principalID", "accountID", "agentID", "conversationID"], "identity part")
  validateScopeFields(value, "identity part")
  idValue(value.principalID, "identity principalID")
  idValue(value.accountID, "identity accountID")
  idValue(value.agentID, "identity agentID")
  idValue(value.conversationID, "identity conversationID")
  return value
}

function validateKeyReferences(value) {
  exact(value, ["keyID", "archiveNamespace", "keyLineageDigest"], "key references part")
  idValue(value.keyID, "key references keyID")
  namespaceValue(value.archiveNamespace, "key references namespace")
  hashValue(value.keyLineageDigest, "key references lineage digest")
  return value
}

function validateSettings(value) {
  exact(value, ["entries"], "settings part")
  if (!Array.isArray(value.entries) || value.entries.length > 16) refuse("settings entries are invalid")
  for (const entry of value.entries) {
    exact(entry, ["key", "value"], "setting entry")
    idValue(entry.key, "setting key")
    textValue(entry.value, "setting value", 256, true)
  }
  return value
}

function validateReceipt(item) {
  exact(item, ["receiptID", "operationID", "status", "acknowledgedAt"], "acknowledged receipt")
  uuidValue(item.receiptID, "receipt ID")
  idValue(item.operationID, "receipt operationID")
  literal(item.status, "acknowledged", "receipt status")
  integerValue(item.acknowledgedAt, "receipt acknowledgedAt", 0)
}

function validateHold(item) {
  exact(item, ["operationID", "status", "heldAt", "reason"], "hold")
  idValue(item.operationID, "hold operationID")
  literal(item.status, "held", "hold status")
  integerValue(item.heldAt, "hold heldAt", 0)
  textValue(item.reason, "hold reason", 256)
}

function validateUnknown(item) {
  exact(item, ["operationID", "status", "detectedAt", "kind"], "unknown")
  idValue(item.operationID, "unknown operationID")
  literal(item.status, "unknown", "unknown status")
  integerValue(item.detectedAt, "unknown detectedAt", 0)
  idValue(item.kind, "unknown kind")
}

function validateLedger(value) {
  exact(value, [
    "ledgerHighWater", "retentionExpiresAt", "receipts", "deletions", "holds", "unknowns",
  ], "ledger part")
  integerValue(value.ledgerHighWater, "ledger high-water", 0)
  integerValue(value.retentionExpiresAt, "ledger retention expiry", 1)
  const collections = [value.receipts, value.deletions, value.holds, value.unknowns]
  if (collections.some(list => !Array.isArray(list) || list.length > MAX_COLLECTION)) refuse("ledger collections are invalid")
  value.receipts.forEach(validateReceipt)
  validateDeletionEntries(value.deletions, "ledger deletion inventory")
  value.holds.forEach(validateHold)
  value.unknowns.forEach(validateUnknown)
  const operations = new Set()
  for (const item of [...value.receipts, ...value.holds, ...value.unknowns]) {
    if (operations.has(item.operationID)) refuse("ledger repeats an operation ID")
    operations.add(item.operationID)
  }
  return value
}

export function validatePayload(value) {
  exact(value, ["format", "version", "cut", "checkpoint", "parts"], "archive payload")
  literal(value.format, CUSTODY_FORMATS.payload, "archive payload format")
  literal(value.version, 1, "archive payload version")
  validateCut(value.cut)
  validateCheckpoint(value.checkpoint, "archive payload checkpoint")
  exact(value.parts, [...REQUIRED_PARTS], "archive payload parts")
  validateConversationState(value.parts.conversationState)
  validateIdentity(value.parts.identity)
  validateKeyReferences(value.parts.keyReferences)
  validateLedger(value.parts.ledger)
  validateSettings(value.parts.settings)
  exact(value.parts.checkpoints, ["snapshot"], "checkpoints part")
  if (!isRecord(value.parts.checkpoints.snapshot)) refuse("checkpoints snapshot is malformed")
  return value
}

function partSummary(name, part) {
  switch (name) {
    case "checkpoints": return { count: part.snapshot.objects.length, sha256: custodyDigest(part) }
    case "conversationState": return { count: part.conversations.length, sha256: custodyDigest(part) }
    case "ledger": {
      const count = part.receipts.length + part.deletions.length + part.holds.length + part.unknowns.length
      return { count, sha256: custodyDigest(part) }
    }
    case "settings": return { count: part.entries.length, sha256: custodyDigest(part) }
    default: return { count: 1, sha256: custodyDigest(part) }
  }
}

export function validateParts(manifestParts, payloadParts) {
  for (const expected of manifestParts) {
    if (!Object.hasOwn(payloadParts, expected.name)) refuse(`export part ${expected.name} is missing`)
    const summary = partSummary(expected.name, payloadParts[expected.name])
    if (summary.count !== expected.count || summary.sha256 !== expected.sha256) {
      refuse(`export part ${expected.name} differs from the signed manifest`)
    }
  }
}

export function validateHeadEntry(value) {
  exact(value, [
    "format", "version", "tenantID", "workspaceID", "ledgerScope", "sequence", "floorDigest",
    "previousFloorDigest", "bounds", "deletionInventory", "acknowledgedReceiptIDs", "acceptedAt",
    "previousEntryDigest",
  ], "floor head entry")
  literal(value.format, CUSTODY_FORMATS.headEntry, "floor head entry format")
  literal(value.version, 1, "floor head entry version")
  validateScopeFields(value, "floor head entry")
  integerValue(value.sequence, "floor head sequence", 1)
  hashValue(value.floorDigest, "floor head digest")
  if (value.previousFloorDigest !== null) hashValue(value.previousFloorDigest, "floor head previous digest")
  validateBounds(value.bounds)
  validateDeletionInventory(value.deletionInventory, value.bounds.deletionBound)
  validateReceiptIDs(value.acknowledgedReceiptIDs, value.bounds.receiptBound)
  integerValue(value.acceptedAt, "floor head acceptedAt", 0)
  if (value.previousEntryDigest !== null) hashValue(value.previousEntryDigest, "floor head previous entry digest")
  return value
}

export function assertBoundsMonotonic(next, previous, label) {
  for (const field of ["ledgerHighWater", "receiptBound", "deletionBound", "retentionExpiresAt"]) {
    if (next[field] < previous[field]) refuse(`${label} bound regression at ${field}`)
  }
}

export function validateHeadState(value) {
  exact(value, ["format", "version", "entries"], "verifier floor head")
  literal(value.format, CUSTODY_FORMATS.head, "verifier floor head format")
  literal(value.version, 1, "verifier floor head version")
  if (!Array.isArray(value.entries) || value.entries.length > MAX_HEAD_ENTRIES) refuse("verifier floor head entries are invalid")
  const scopes = new Map()
  let previousDigest = null
  for (const entry of value.entries) {
    validateHeadEntry(entry)
    if (entry.previousEntryDigest !== previousDigest) refuse("verifier floor head chain is broken")
    const key = scopeOf(entry)
    const prior = scopes.get(key)
    if (!prior) {
      if (entry.sequence !== 1 || entry.previousFloorDigest !== null) refuse("verifier floor head scope does not start at sequence 1")
    } else {
      if (entry.sequence !== prior.sequence + 1 || entry.previousFloorDigest !== prior.floorDigest) {
        refuse("verifier floor head sequence or floor chain is broken")
      }
      assertBoundsMonotonic(entry.bounds, prior.bounds, "verifier floor head")
      assertDeletionInventoryMonotonic(entry.deletionInventory, prior.deletionInventory, "verifier floor head")
      assertReceiptIDsMonotonic(entry.acknowledgedReceiptIDs, prior.acknowledgedReceiptIDs, "verifier floor head")
    }
    scopes.set(key, entry)
    previousDigest = custodyDigest(entry)
  }
  return value
}

