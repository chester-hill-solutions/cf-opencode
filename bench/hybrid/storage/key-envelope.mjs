// Synthetic #461 key-envelope and key-lineage reference module (PORT-3-KEY-LINEAGE-REFERENCE).
// No production runtime wiring, Cloudflare surface, network call, schema/default/dispatch change
// or independent custody claim. Reuses custody-floor ES256/JWS records, canonical JSON,
// strict validators and existing ABO1 encryption/decryption from src/archive-crypto.ts.
import { decryptBytes, encryptBytes } from "../../../src/archive-crypto.ts"
import {
  CustodyRefusalError, idValue, integerValue, isRecord, KEY_LINEAGE_PURPOSES, keyLineageAlgorithmFor,
  literal, refuse, signCustodyRecord, validateExpected, validateKeyLineage,
  validateTrustAnchors, verifySignature,
} from "./custody-floor-schema.mjs"
import {
  KEY_ENVELOPE_ALGORITHMS, KEY_ENVELOPE_FORMATS, KEY_ENVELOPE_LIMITS, KEY_ENVELOPE_SIGNATURE_TYPES,
  KEY_ENVELOPE_SYNTHETIC_LABEL, KEY_LINEAGE_RECORD_FORMAT, KEY_LINEAGE_SIGNATURE_TYPE,
  bytesDigest, canonicalRecordJson, decodeCanonicalBase64, encodeBase64, recordDigest, validateArchiveRecord,
  validateKeyEnvelope, validateKeyWrap, validateLegacyKeyMapping, validateLineageLog, validateLineageLogShape,
  validateRewrapJournal, validateArchiveStore,
} from "./key-envelope-schema.mjs"
import { canonicalCustodyJson, custodyDigest } from "./custody-floor-schema.mjs"

export {
  CustodyRefusalError as KeyEnvelopeRefusalError, KEY_ENVELOPE_ALGORITHMS, KEY_ENVELOPE_FORMATS,
  KEY_ENVELOPE_LIMITS, KEY_ENVELOPE_SIGNATURE_TYPES, KEY_ENVELOPE_SYNTHETIC_LABEL,
  KEY_LINEAGE_RECORD_FORMAT, KEY_LINEAGE_SIGNATURE_TYPE, KEY_LINEAGE_PURPOSES, keyLineageAlgorithmFor,
  bytesDigest, canonicalCustodyJson, canonicalRecordJson, custodyDigest, decodeCanonicalBase64, encodeBase64,
  recordDigest, validateArchiveRecord, validateKeyEnvelope, validateKeyWrap, validateLegacyKeyMapping,
  validateLineageLog, validateLineageLogShape, validateRewrapJournal, validateArchiveStore,
}

const encoder = new TextEncoder()
const DATA_KEY_LENGTH = 32
const WRAP_IV_LENGTH = 12
const DEFAULT_CHUNK_SIZE = 1024 * 1024

function aadBytes(aad) {
  if (typeof aad === "string") return encoder.encode(aad)
  if (aad instanceof Uint8Array) return aad
  refuse("key wrap AAD is malformed")
}

/** Metadata-only AAD: binds scope, keyID, lineage revision/digest, archive descriptor and expiry. */
export function keyEnvelopeAad(envelope) {
  if (!isRecord(envelope)) refuse("key envelope is malformed")
  const metadata = { ...envelope }
  delete metadata.signature
  delete metadata.wrap
  return canonicalCustodyJson(metadata)
}

export async function wrapArchiveDataKeyWithKey(dataKey, recoveryKey, aad) {
  if (!dataKey || dataKey.type !== "secret" || !recoveryKey || recoveryKey.type !== "secret") {
    refuse("archive data key or recovery key is missing")
  }
  const iv = crypto.getRandomValues(new Uint8Array(WRAP_IV_LENGTH))
  let wrapped
  try {
    wrapped = new Uint8Array(await crypto.subtle.wrapKey(
      "raw", dataKey, recoveryKey, { name: "AES-GCM", iv, additionalData: aadBytes(aad) },
    ))
  } catch {
    refuse("archive data key could not be wrapped")
  }
  const wrap = { algorithm: KEY_ENVELOPE_ALGORITHMS.wrap, iv: encodeBase64(iv), ciphertext: encodeBase64(wrapped) }
  return validateKeyWrap(wrap)
}

export async function unwrapArchiveDataKeyWithKey(wrap, recoveryKey, aad, usages = ["decrypt"]) {
  validateKeyWrap(wrap)
  if (!recoveryKey || recoveryKey.type !== "secret") refuse("recovery key is missing")
  if (!Array.isArray(usages) || usages.length === 0 || usages.some(usage => !["encrypt", "decrypt"].includes(usage))) {
    refuse("archive data key usages are unsupported")
  }
  const iv = decodeCanonicalBase64(wrap.iv, "key wrap iv", WRAP_IV_LENGTH)
  const wrapped = decodeCanonicalBase64(wrap.ciphertext, "key wrap ciphertext", 48)
  try {
    return await crypto.subtle.unwrapKey(
      "raw", wrapped, recoveryKey, { name: "AES-GCM", iv, additionalData: aadBytes(aad) },
      { name: "AES-GCM" }, false, usages,
    )
  } catch {
    refuse("recovery key or wrapped data key failed authentication")
  }
}

export async function generateFreshArchiveDataKey() {
  return importArchiveDataKeyBytes(crypto.getRandomValues(new Uint8Array(DATA_KEY_LENGTH)))
}

async function importArchiveDataKeyBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== DATA_KEY_LENGTH) refuse("archive data key material must be 32 bytes")
  const copy = new Uint8Array(bytes)
  let key
  try {
    key = await crypto.subtle.importKey("raw", copy, { name: "AES-GCM" }, true, ["encrypt", "decrypt"])
  } catch {
    refuse("archive data key could not be imported")
  } finally {
    copy.fill(0)
  }
  return key
}

function lineageIdentity(record) {
  return canonicalCustodyJson({
    tenantID: record.tenantID, workspaceID: record.workspaceID, ledgerScope: record.ledgerScope,
    purpose: record.purpose, algorithm: record.algorithm, supersedes: record.supersedes,
  })
}

const ALLOWED_TRANSITIONS = Object.freeze({
  active: new Set(["rotated", "revoked"]),
  rotated: new Set(["revoked"]),
  revoked: new Set(),
})

function lineageSummary(verified) {
  return {
    status: "verified",
    synthetic: true,
    label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    activeKeyID: verified.activeKeyID,
    logDigest: verified.logDigest,
    chain: verified.chain,
  }
}

/** Verify signed lineage records, ES256 anchor, scope, chain links, state verbs and timestamps. */
export async function verifyKeyLineage(lineage, options = {}) {
  const resolved = await resolveKeyLineage(lineage, options)
  return lineageSummary(resolved)
}

async function resolveKeyLineage(lineage, options = {}) {
  const { trustAnchors, expected, now, purpose = "archive-encryption" } = options
  validateTrustAnchors(trustAnchors)
  validateExpected(expected)
  validateLineageLog(lineage, purpose)
  integerValue(now, "verification time", 0)
  const expectedAlgorithm = keyLineageAlgorithmFor(purpose)
  if (!expectedAlgorithm) refuse("key lineage purpose is unsupported")
  const groups = new Map()
  let previousIssuedAt = -1
  for (const record of lineage.records) {
    validateKeyLineage(record, purpose)
    if (record.tenantID !== expected.tenantID || record.workspaceID !== expected.workspaceID ||
      record.ledgerScope !== expected.ledgerScope) refuse("key lineage scope differs from expected scope")
    literal(record.algorithm, expectedAlgorithm, "key lineage algorithm")
    if (record.issuedAt > now) refuse("key lineage is not yet valid")
    if (record.issuedAt < previousIssuedAt) refuse("key lineage log is not ordered")
    previousIssuedAt = record.issuedAt
    await verifySignature(record, trustAnchors.keyAuthoritySPKI, KEY_LINEAGE_SIGNATURE_TYPE, "key lineage")
    const digest = custodyDigest(record)
    const historyItem = { record, digest, keyID: record.keyID }
    const existing = groups.get(record.keyID)
    if (!existing) {
      if (record.state !== "active") refuse("key lineage must begin with an active registration")
      groups.set(record.keyID, {
        keyID: record.keyID, identity: lineageIdentity(record), revision: 0,
        history: [historyItem], state: record.state, latest: record, latestDigest: digest,
        issuedAt: record.issuedAt, revokedAt: record.revokedAt, supersedes: record.supersedes,
      })
      continue
    }
    if (existing.identity !== lineageIdentity(record)) refuse("key lineage identity changed across records")
    if (record.issuedAt <= existing.issuedAt) refuse("key lineage state record is not ordered after its predecessor")
    if (!ALLOWED_TRANSITIONS[existing.state]?.has(record.state)) refuse("key lineage state transition is unsupported")
    if (record.state === "revoked" && record.revokedAt < record.issuedAt) refuse("key lineage revocation precedes issue")
    existing.history.push(historyItem)
    existing.state = record.state
    existing.latest = record
    existing.latestDigest = digest
    existing.issuedAt = record.issuedAt
    existing.revokedAt = record.revokedAt
  }
  const roots = [...groups.values()].filter(group => group.supersedes === null)
  if (roots.length !== 1) refuse("key lineage chain must have exactly one root")
  const successors = new Map()
  for (const group of groups.values()) {
    if (group.supersedes === null) continue
    const parent = groups.get(group.supersedes)
    if (!parent || parent.keyID === group.keyID) refuse("key lineage supersedes an unknown or self key")
    if (successors.has(parent.keyID)) refuse("key lineage chain branches")
    const rotated = parent.history.find(item => item.record.state === "rotated")
    if (!rotated) refuse("key lineage supersedes a predecessor that was never rotated")
    if (rotated.record.issuedAt > group.history[0].record.issuedAt) {
      refuse("key lineage successor precedes predecessor rotation")
    }
    successors.set(parent.keyID, group)
  }
  const chain = []
  const chainOrder = []
  let current = roots[0]
  const visited = new Set()
  while (current) {
    if (visited.has(current.keyID)) refuse("key lineage chain is cyclic")
    visited.add(current.keyID)
    chainOrder.push(current)
    current = successors.get(current.keyID)
    if (!current) break
  }
  if (visited.size !== groups.size) refuse("key lineage chain is disconnected from its root")
  let activeKeyID = null
  chainOrder.forEach((group, index) => {
    group.revision = index + 1
    const hasSuccessor = successors.has(group.keyID)
    if (hasSuccessor) {
      if (group.state === "active") refuse("key lineage predecessor is still active")
      if (!["rotated", "revoked"].includes(group.state)) refuse("key lineage predecessor state is unsupported")
    } else {
      if (group.state === "rotated") refuse("key lineage tip is rotated without a successor")
      if (group.state === "active") activeKeyID = group.keyID
    }
    chain.push({
      keyID: group.keyID, state: group.state, revision: group.revision, issuedAt: group.latest.issuedAt,
      revokedAt: group.latest.revokedAt, supersedes: group.supersedes, recordDigest: group.latestDigest,
      lineageDigests: group.history.map(item => item.digest),
    })
  })
  const byKeyID = new Map([...groups.values()].map(group => [group.keyID, group]))
  return {
    lineage, logDigest: custodyDigest(lineage), groups: byKeyID, activeKeyID, chain,
  }
}

/** Synthetic key-authority signer/wrapper. Receives only a wrap capability, never a raw recovery key. */
export function createKeyAuthority(options = {}) {
  const { signingPrivatePem, wrapDataKey } = options
  if (typeof signingPrivatePem !== "string" || !signingPrivatePem.includes("PRIVATE KEY")) {
    refuse("key authority signing key is required")
  }
  if (typeof wrapDataKey !== "function") refuse("key authority wrap capability is required")

  async function sign(payload, headerType) {
    try {
      return await signCustodyRecord(payload, signingPrivatePem, headerType)
    } catch {
      refuse("key authority signing failed")
    }
  }

  function lineagePayload({ keyID, scope, purpose, algorithm, state, supersedes, revokedAt, issuedAt }) {
    return {
      format: KEY_LINEAGE_RECORD_FORMAT, version: 1, keyID,
      tenantID: scope.tenantID, workspaceID: scope.workspaceID, ledgerScope: scope.ledgerScope,
      purpose, algorithm, state, supersedes, revokedAt, issuedAt,
    }
  }

  async function registerRootLineage({ scope, keyID, issuedAt, purpose = "archive-encryption" }) {
    validateExpected(scope)
    idValue(keyID, "key lineage keyID")
    const algorithm = keyLineageAlgorithmFor(purpose)
    if (!algorithm) refuse("key lineage purpose is unsupported")
    integerValue(issuedAt, "key lineage issuedAt", 0)
    const record = await sign(lineagePayload({
      keyID, scope, purpose, algorithm, state: "active", supersedes: null, revokedAt: null, issuedAt,
    }), KEY_LINEAGE_SIGNATURE_TYPE)
    validateKeyLineage(record, purpose)
    return record
  }

  async function rotateLineageRecords({ record, newKeyID, issuedAt }) {
    validateKeyLineage(record, record.purpose)
    if (record.state !== "active") refuse("only an active key lineage record can be rotated")
    idValue(newKeyID, "key lineage new keyID")
    if (newKeyID === record.keyID) refuse("rotated key lineage new keyID must differ")
    integerValue(issuedAt, "key lineage rotation issuedAt", 0)
    if (issuedAt <= record.issuedAt) refuse("key lineage rotation is not after the prior record")
    const rotated = await sign(lineagePayload({
      keyID: record.keyID, scope: record, purpose: record.purpose, algorithm: record.algorithm,
      state: "rotated", supersedes: record.supersedes, revokedAt: null, issuedAt,
    }), KEY_LINEAGE_SIGNATURE_TYPE)
    const successor = await sign(lineagePayload({
      keyID: newKeyID, scope: record, purpose: record.purpose, algorithm: record.algorithm,
      state: "active", supersedes: record.keyID, revokedAt: null, issuedAt,
    }), KEY_LINEAGE_SIGNATURE_TYPE)
    validateKeyLineage(rotated, record.purpose)
    validateKeyLineage(successor, record.purpose)
    return { rotatedRecord: rotated, newRecord: successor }
  }

  async function revokeLineageRecord({ record, issuedAt, revokedAt = issuedAt }) {
    validateKeyLineage(record, record.purpose)
    if (record.state === "revoked") refuse("key lineage record is already revoked")
    integerValue(issuedAt, "key lineage revocation issuedAt", 0)
    integerValue(revokedAt, "key lineage revokedAt", 0)
    if (issuedAt <= record.issuedAt) refuse("key lineage revocation is not after the prior record")
    if (revokedAt < issuedAt) refuse("key lineage revocation precedes issue")
    const revoked = await sign(lineagePayload({
      keyID: record.keyID, scope: record, purpose: record.purpose, algorithm: record.algorithm,
      state: "revoked", supersedes: record.supersedes, revokedAt, issuedAt,
    }), KEY_LINEAGE_SIGNATURE_TYPE)
    validateKeyLineage(revoked, record.purpose)
    return revoked
  }

  async function sealNewArchive(options = {}) {
    const {
      plaintext, scope, lineage, trustAnchors, now, expiresAt, dataKeyBytes, chunkSize = DEFAULT_CHUNK_SIZE,
    } = options
    if (!(plaintext instanceof Uint8Array)) refuse("archive plaintext is malformed")
    validateExpected(scope)
    validateTrustAnchors(trustAnchors)
    integerValue(now, "key envelope issuedAt", 0)
    integerValue(expiresAt, "key envelope expiresAt", 1)
    if (expiresAt <= now) refuse("key envelope expiry is not after issue")
    if (dataKeyBytes !== undefined && (!(dataKeyBytes instanceof Uint8Array) || dataKeyBytes.byteLength !== DATA_KEY_LENGTH)) {
      refuse("fixture data key material must be 32 bytes")
    }
    const resolved = await resolveKeyLineage(lineage, { trustAnchors, expected: scope, now, purpose: "archive-encryption" })
    if (!resolved.activeKeyID) refuse("key lineage has no active key for new writes")
    const group = resolved.groups.get(resolved.activeKeyID)
    const dataKey = dataKeyBytes === undefined
      ? await generateFreshArchiveDataKey()
      : await importArchiveDataKeyBytes(dataKeyBytes)
    let ciphertext
    try {
      ciphertext = await encryptBytes(plaintext, dataKey, chunkSize)
    } catch {
      refuse("archive encryption failed")
    }
    const metadata = {
      format: KEY_ENVELOPE_FORMATS.keyEnvelope, version: 1,
      tenantID: scope.tenantID, workspaceID: scope.workspaceID, ledgerScope: scope.ledgerScope,
      archiveNamespace: scope.archiveNamespace, keyID: group.keyID,
      lineageDigest: group.latestDigest, lineageRevision: group.revision,
      purpose: "archive-encryption", algorithm: KEY_ENVELOPE_ALGORITHMS.archiveEncryption,
      archive: {
        format: "ABO1", version: 1, byteLength: ciphertext.byteLength, sha256: bytesDigest(ciphertext),
      },
      issuedAt: now, expiresAt,
    }
    const aad = canonicalCustodyJson(metadata)
    let wrap
    try {
      wrap = await wrapDataKey(dataKey, aad)
    } catch (error) {
      if (error instanceof CustodyRefusalError) throw error
      refuse("archive data key could not be wrapped")
    }
    validateKeyWrap(wrap)
    const unsigned = { ...metadata, wrap }
    const signature = await sign(unsigned, KEY_ENVELOPE_SIGNATURE_TYPES.envelope)
    const envelope = { ...unsigned, signature: signature.signature }
    validateKeyEnvelope(envelope)
    return { archiveCiphertext: ciphertext, envelope }
  }

  async function signEnvelopeRecord(unsignedPayload) {
    if (!isRecord(unsignedPayload)) refuse("key envelope payload is malformed")
    const payload = { ...unsignedPayload }
    delete payload.signature
    return sign(payload, KEY_ENVELOPE_SIGNATURE_TYPES.envelope)
  }

  async function signLegacyMappingRecord(payload) {
    if (!isRecord(payload)) refuse("legacy key mapping payload is malformed")
    const unsigned = { ...payload }
    delete unsigned.signature
    return sign(unsigned, KEY_ENVELOPE_SIGNATURE_TYPES.legacyMapping)
  }

  return Object.freeze({
    registerRootLineage, rotateLineageRecords, revokeLineageRecord, sealNewArchive,
    signEnvelopeRecord, signLegacyMappingRecord,
  })
}

/** Verify a signed key envelope against expected scope and the verified lineage chain. */
export async function verifyKeyEnvelope(options = {}) {
  const { envelope, lineage, trustAnchors, expected, now, mode = "read" } = options
  if (!["read", "write"].includes(mode)) refuse("key envelope mode is unsupported")
  validateTrustAnchors(trustAnchors)
  validateExpected(expected)
  integerValue(now, "verification time", 0)
  validateKeyEnvelope(envelope)
  await verifySignature(envelope, trustAnchors.keyAuthoritySPKI, KEY_ENVELOPE_SIGNATURE_TYPES.envelope, "key envelope")
  for (const field of ["tenantID", "workspaceID", "ledgerScope", "archiveNamespace"]) {
    if (envelope[field] !== expected[field]) refuse("key envelope scope differs from expected scope")
  }
  const resolved = await resolveKeyLineage(lineage, {
    trustAnchors, expected, now, purpose: "archive-encryption",
  })
  const group = resolved.groups.get(envelope.keyID)
  if (!group) refuse("key envelope keyID is not present in key lineage")
  if (group.revision !== envelope.lineageRevision) refuse("key envelope lineage revision differs from key lineage")
  const matched = group.history.find(item => item.digest === envelope.lineageDigest)
  if (!matched) refuse("key envelope lineage digest differs from key lineage")
  if (group.state === "revoked") refuse("key envelope key lineage is revoked")
  if (mode === "write") {
    if (group.state !== "active" || resolved.activeKeyID !== group.keyID || group.latestDigest !== envelope.lineageDigest) {
      refuse("key envelope key lineage is not active for new writes")
    }
  } else if (!["active", "rotated"].includes(group.state)) {
    refuse("key envelope key lineage state is not readable")
  }
  if (envelope.issuedAt > now) refuse("key envelope is not yet valid")
  if (now >= envelope.expiresAt) refuse("key envelope is expired")
  return {
    status: "verified",
    synthetic: true,
    label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    keyID: envelope.keyID,
    lineageRevision: envelope.lineageRevision,
    lineageState: group.state,
    lineageDigest: envelope.lineageDigest,
    envelopeDigest: custodyDigest(envelope),
    archiveDigest: envelope.archive.sha256,
    activeKeyID: resolved.activeKeyID,
    logDigest: resolved.logDigest,
  }
}

/** Verify envelope, archive digest, unwrap with the supplied recovery capability and decrypt ABO1. */
export async function decryptArchiveEnvelope(options = {}) {
  const {
    archiveCiphertext, envelope, lineage, trustAnchors, expected, now, unwrapDataKey,
  } = options
  if (typeof unwrapDataKey !== "function") refuse("recovery key unwrap capability is required")
  if (!(archiveCiphertext instanceof Uint8Array)) refuse("archive ciphertext is malformed")
  const verified = await verifyKeyEnvelope({ envelope, lineage, trustAnchors, expected, now, mode: "read" })
  if (archiveCiphertext.byteLength !== envelope.archive.byteLength) refuse("archive length differs from key envelope")
  if (bytesDigest(archiveCiphertext) !== envelope.archive.sha256) refuse("archive digest differs from key envelope")
  const aad = keyEnvelopeAad(envelope)
  let dataKey
  try {
    dataKey = await unwrapDataKey(envelope.wrap, aad)
  } catch (error) {
    if (error instanceof CustodyRefusalError) throw error
    refuse("recovery key or wrapped data key failed authentication")
  }
  if (!dataKey || dataKey.type !== "secret") refuse("recovery key or wrapped data key failed authentication")
  let plaintext
  try {
    plaintext = await decryptBytes(archiveCiphertext, dataKey)
  } catch {
    refuse("archive ciphertext or key failed authentication")
  }
  return { plaintext, verified }
}

/** Write decrypted bytes and safe head metadata only after verification/decryption succeeded. */
export async function applyArchiveDestination(destination, plaintext, summary) {
  if (!destination || typeof destination.create !== "function" || typeof destination.put !== "function") {
    refuse("archive destination is malformed")
  }
  await destination.create()
  await destination.put("archive.bin", plaintext)
  await destination.put("archive-head.json", JSON.stringify({
    synthetic: true, keyID: summary.keyID, archiveDigest: summary.archiveDigest,
    envelopeDigest: summary.envelopeDigest ?? null, lineageRevision: summary.lineageRevision ?? null,
  }))
  return { objects: 2, archiveDigest: summary.archiveDigest, envelopeDigest: summary.envelopeDigest ?? null }
}

/** Verify and decrypt first; mutate the destination only after full success (zero writes on refusal). */
export async function restoreArchiveEnvelope(options = {}) {
  const { plaintext, verified } = await decryptArchiveEnvelope(options)
  const restored = options.destination === undefined
    ? undefined
    : await applyArchiveDestination(options.destination, plaintext, verified)
  return {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    keyID: verified.keyID, lineageRevision: verified.lineageRevision, lineageState: verified.lineageState,
    archiveDigest: verified.archiveDigest, envelopeDigest: verified.envelopeDigest,
    plaintext, ...(restored ? { restored } : {}),
  }
}

export async function decryptStoredArchiveRecord(options = {}) {
  const { record, envelope: envelopeOverride, archiveCiphertext: ciphertextOverride, ...rest } = options
  validateArchiveRecord(record)
  const archiveCiphertext = ciphertextOverride ??
    decodeCanonicalBase64(record.archiveCiphertext, "stored archive ciphertext")
  const envelope = Object.hasOwn(options, "envelope") ? envelopeOverride : record.envelope
  const result = await decryptArchiveEnvelope({ ...rest, archiveCiphertext, envelope })
  return { ...result, record }
}

export async function restoreStoredArchiveRecord(options = {}) {
  const { record, destination, envelope: envelopeOverride, archiveCiphertext: ciphertextOverride, ...rest } = options
  validateArchiveRecord(record)
  const archiveCiphertext = ciphertextOverride ??
    decodeCanonicalBase64(record.archiveCiphertext, "stored archive ciphertext")
  const envelope = Object.hasOwn(options, "envelope") ? envelopeOverride : record.envelope
  return restoreArchiveEnvelope({ ...rest, archiveCiphertext, envelope, destination })
}

export function memoryArchiveDestination() {
  const objects = new Map()
  let creates = 0
  let writes = 0
  return {
    objects,
    async create() {
      creates++
      if (objects.size) throw new Error("destination is not empty")
    },
    async put(key, data) {
      writes++
      objects.set(key, data instanceof Uint8Array ? new Uint8Array(data) : data)
    },
    createCount: () => creates,
    writeCount: () => writes,
  }
}
