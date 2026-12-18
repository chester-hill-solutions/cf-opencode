// Synthetic legacy-scope reference readers for the #461 key-envelope fixture slice.
// Reuses production Vault core/derivation, legacy record migration and ABO1 framing without
// changing production code. No production wiring or independent custody claim.
import { Vault, createKeyValueVaultStore, keyFingerprint, parseCiphertext } from "@chester-hill-solutions/vault/core"
import { decryptBytes } from "../../../src/archive-crypto.ts"
import { archiveKeyRing, selectArchiveKey } from "../../../src/conversation/archive-keys.ts"
import {
  integerValue, refuse, validateExpected, validateTrustAnchors, verifySignature,
} from "./custody-floor-schema.mjs"
import {
  KEY_ENVELOPE_SIGNATURE_TYPES, KEY_ENVELOPE_SYNTHETIC_LABEL, applyArchiveDestination, bytesDigest,
  validateLegacyKeyMapping, verifyKeyLineage,
} from "./key-envelope.mjs"

const encoder = new TextEncoder()

async function resolveLegacyMapping(options = {}) {
  const { mapping, lineage, trustAnchors, expected, now } = options
  validateTrustAnchors(trustAnchors)
  validateExpected(expected)
  integerValue(now, "verification time", 0)
  validateLegacyKeyMapping(mapping)
  if (mapping.issuedAt > now) refuse("legacy key mapping is not yet valid")
  if (now >= mapping.expiresAt) refuse("legacy key mapping is expired")
  await verifySignature(mapping, trustAnchors.keyAuthoritySPKI, KEY_ENVELOPE_SIGNATURE_TYPES.legacyMapping, "legacy key mapping")
  for (const field of ["tenantID", "workspaceID", "ledgerScope", "archiveNamespace"]) {
    if (mapping[field] !== expected[field]) refuse("legacy key mapping scope differs from expected scope")
  }
  const summary = await verifyKeyLineage(lineage, {
    trustAnchors, expected, now, purpose: mapping.purpose,
  })
  const entry = summary.chain.find(item => item.keyID === mapping.keyID)
  if (!entry) refuse("legacy key mapping keyID is not present in key lineage")
  if (!entry.lineageDigests.includes(mapping.lineageDigest)) {
    refuse("legacy key mapping lineage digest differs from key lineage")
  }
  if (entry.state === "revoked") refuse("legacy key mapping key lineage is revoked")
  if (!["active", "rotated"].includes(entry.state)) {
    refuse("legacy key mapping key lineage state is not readable")
  }
  return { summary, entry }
}

export async function verifyLegacyKeyMapping(options = {}) {
  const { mapping } = options
  const { entry } = await resolveLegacyMapping(options)
  return {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    mappingID: mapping.mappingID, kind: mapping.kind, keyID: mapping.keyID,
    lineageState: entry.state, lineageDigest: mapping.lineageDigest,
    originalScope: { ...mapping.originalScope },
  }
}

/** Read a legacy ABO1 archive only through its signed mapping, original derivation scope and key. */
export async function restoreLegacyArchive(options = {}) {
  const { archiveCiphertext, mapping, legacyMaster, destination } = options
  if (!(archiveCiphertext instanceof Uint8Array)) refuse("legacy archive ciphertext is malformed")
  const { entry } = await resolveLegacyMapping(options)
  if (mapping.kind !== "archive-abo1") refuse("legacy key mapping kind is not a legacy archive")
  if (archiveCiphertext.byteLength !== mapping.target.archive.byteLength ||
    bytesDigest(archiveCiphertext) !== mapping.target.archive.sha256) {
    refuse("legacy archive digest differs from key mapping")
  }
  if (typeof legacyMaster !== "string" || legacyMaster.length === 0) refuse("legacy archive key is missing")
  let selected
  try {
    const ring = await archiveKeyRing({ VAULT_MASTER_KEY: legacyMaster }, mapping.originalScope.workspaceID)
    selected = selectArchiveKey(ring, mapping.originalScope.keyRef)
  } catch {
    refuse("legacy archive key does not match original scope")
  }
  if (selected.id !== mapping.originalScope.keyRef) refuse("legacy archive key does not match original scope")
  let plaintext
  try {
    plaintext = await decryptBytes(archiveCiphertext, selected.key)
  } catch {
    refuse("legacy archive ciphertext failed authentication")
  }
  const safe = {
    keyID: mapping.keyID, lineageState: entry.state, archiveDigest: mapping.target.archive.sha256,
    lineageRevision: entry.revision, envelopeDigest: null,
  }
  const restored = destination === undefined
    ? undefined
    : await applyArchiveDestination(destination, plaintext, safe)
  return {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    kind: "legacy-archive", keyID: mapping.keyID, lineageState: entry.state,
    lineageRevision: entry.revision, archiveDigest: mapping.target.archive.sha256,
    originalScope: { ...mapping.originalScope }, plaintext,
    ...(restored ? { restored } : {}),
  }
}

/** Read a legacy scoped Vault record only through its signed mapping and original derivation scope. */
export async function readLegacyVaultSecret(options = {}) {
  const { storage, mapping, legacyMaster } = options
  const { entry } = await resolveLegacyMapping(options)
  if (mapping.kind !== "vault-secret") refuse("legacy key mapping kind is not a legacy vault secret")
  if (!storage || typeof storage.get !== "function" || typeof storage.put !== "function" ||
    typeof storage.delete !== "function" || typeof storage.list !== "function") {
    refuse("legacy vault storage is malformed")
  }
  const target = mapping.target.vaultRecord
  let store
  let stored
  try {
    store = createKeyValueVaultStore(storage)
    stored = await store.get(target.workspaceID, target.secretKey)
  } catch {
    refuse("legacy vault record could not be read")
  }
  if (typeof stored !== "string" || stored.length === 0) refuse("legacy vault record is missing")
  if (bytesDigest(encoder.encode(stored)) !== target.ciphertextDigest) {
    refuse("legacy vault ciphertext digest differs from key mapping")
  }
  let parsed
  try {
    parsed = parseCiphertext(stored)
  } catch {
    refuse("legacy vault ciphertext encoding is unsupported")
  }
  if (parsed.version !== "v2") refuse("legacy vault ciphertext encoding is unsupported")
  if (parsed.keyRef !== mapping.originalScope.keyRef) {
    refuse("legacy vault ciphertext key reference differs from original scope")
  }
  if (typeof legacyMaster !== "string" || legacyMaster.length === 0) refuse("legacy vault key is missing")
  let fingerprint
  try {
    fingerprint = await keyFingerprint(legacyMaster)
  } catch {
    refuse("legacy vault key is unavailable or malformed")
  }
  if (fingerprint !== mapping.originalScope.keyRef) refuse("legacy vault key does not match original scope")
  // Decrypt the verified snapshot through the production Vault path, never a second storage read.
  const tupleKey = JSON.stringify(["vault:", target.workspaceID, target.secretKey])
  const snapshot = {
    key: target.secretKey, encryptedValue: stored, createdAt: "", updatedAt: "",
    lastUsedAt: null, expiresAt: null,
  }
  const snapshotStorage = {
    async get(key) { return key === tupleKey ? snapshot : undefined },
    async put() { refuse("legacy vault snapshot is read-only") },
    async delete() { return false },
    async list(options) {
      const result = new Map()
      if (typeof options?.prefix === "string" && tupleKey.startsWith(options.prefix)) result.set(tupleKey, snapshot)
      return result
    },
  }
  let vault
  try {
    vault = new Vault(createKeyValueVaultStore(snapshotStorage), legacyMaster)
  } catch {
    refuse("legacy vault key is unavailable or malformed")
  }
  let secret
  try {
    secret = await vault.getSecret(target.workspaceID, target.secretKey)
  } catch {
    refuse("legacy vault ciphertext failed authentication or was altered")
  }
  if (typeof secret !== "string") refuse("legacy vault record is missing")
  return {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    kind: "legacy-vault", keyID: mapping.keyID, lineageState: entry.state,
    lineageRevision: entry.revision, keyRef: parsed.keyRef, ciphertextVersion: parsed.version,
    originalScope: { ...mapping.originalScope }, secret,
  }
}
