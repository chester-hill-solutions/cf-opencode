// Synthetic fixture/reference custody-floor verifier for Aboiteau PORT-10-CUSTODY-FLOOR.
// No production runtime wiring, Cloudflare surface, network call or independent custody claim.
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { decryptBytes } from "../../../src/archive-crypto.ts"
import { restoreWorkspaceObjects, restoreWorkspaceObjectsResuming, verifyWorkspaceSnapshot } from "./backup.mjs"
import {
  CUSTODY_FORMATS, CUSTODY_SIGNATURE_TYPES, CUSTODY_SYNTHETIC_LABEL, HEAD_FILE, MAX_HEAD_BYTES, assertBoundsMonotonic,
  canonicalCustodyJson, custodyDigest, decoder, exact, hashValue, idValue, integerValue, isRecord, refuse, scopeOf,
  validateAuthorization, validateBounds, validateCut, validateEnvelope, validateExpected, validateFloor,
  validateFreezeReceipt, validateHeadState, validateKeyLineage, validateParts, validatePayload, validateScopeFields,
  validateTenantMapping, validateTrustAnchors, verifySignature,
} from "./custody-floor-schema.mjs"

export {
  CUSTODY_SYNTHETIC_LABEL, CUSTODY_FORMATS, CUSTODY_SIGNATURE_TYPES, CustodyRefusalError,
  canonicalCustodyJson, custodyDigest,
} from "./custody-floor-schema.mjs"

function readHeadFile(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { format: CUSTODY_FORMATS.head, version: 1, entries: [] }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 || stat.size > MAX_HEAD_BYTES) refuse("verifier floor head file is unsafe")
  let parsed
  try { parsed = JSON.parse(decoder.decode(readFileSync(file))) }
  catch { refuse("verifier floor head file is malformed") }
  validateHeadState(parsed)
  return parsed
}

function syncDirectory(path) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

function writeHeadFile(root, file, state) {
  validateHeadState(state)
  const temporary = join(root, `.floor-head-${process.pid}-${randomUUID()}.tmp`)
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { flag: "wx", mode: 0o600 })
  const descriptor = openSync(temporary, "r")
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
  try {
    renameSync(temporary, file)
    syncDirectory(root)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** Open the verifier-owned append-only floor head; the directory must already be private. */
export function openFloorHeadStore(root) {
  if (typeof root !== "string" || root.length === 0) refuse("verifier floor head directory is required")
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0) refuse("verifier floor head directory must be an owned private directory")
  const file = join(root, HEAD_FILE)
  return {
    root,
    read(scope) {
      validateScopeFields(scope, "floor head scope")
      const state = readHeadFile(file)
      const matching = state.entries.filter(entry => scopeOf(entry) === scopeOf(scope))
      return matching.length === 0 ? null : matching[matching.length - 1]
    },
    append(entry) {
      const candidate = {
        format: CUSTODY_FORMATS.headEntry, version: 1, tenantID: entry.tenantID, workspaceID: entry.workspaceID,
        ledgerScope: entry.ledgerScope, sequence: entry.sequence, floorDigest: entry.floorDigest,
        previousFloorDigest: entry.previousFloorDigest, bounds: entry.bounds, acceptedAt: entry.acceptedAt,
      }
      validateScopeFields(candidate, "floor head entry")
      integerValue(candidate.sequence, "floor head sequence", 1)
      hashValue(candidate.floorDigest, "floor head digest")
      if (candidate.previousFloorDigest !== null) hashValue(candidate.previousFloorDigest, "floor head previous digest")
      validateBounds(candidate.bounds)
      integerValue(candidate.acceptedAt, "floor head acceptedAt", 0)
      const state = readHeadFile(file)
      const previousEntryDigest = state.entries.length === 0 ? null : custodyDigest(state.entries[state.entries.length - 1])
      const next = { ...candidate, previousEntryDigest }
      const nextState = { format: CUSTODY_FORMATS.head, version: 1, entries: [...state.entries, next] }
      validateHeadState(nextState)
      writeHeadFile(root, file, nextState)
      return next
    },
  }
}

function validateFloorTimestampAndBounds(floor, now) {
  if (floor.expiresAt <= now) refuse("floor record is expired")
  if (floor.bounds.retentionExpiresAt <= now) refuse("retention or expiry bound has elapsed")
}

function decideHeadAction(found, floor, floorDigest) {
  if (!found) return { append: true }
  if (floorDigest === found.floorDigest) {
    if (floor.sequence !== found.sequence || floor.previousFloorDigest !== found.previousFloorDigest ||
      custodyDigest(floor.bounds) !== custodyDigest(found.bounds)) refuse("verifier floor head conflicts with replay")
    return { append: false }
  }
  if (floor.sequence <= found.sequence) refuse("stale floor replay or joint rollback against verifier head")
  if (floor.sequence !== found.sequence + 1) refuse("floor sequence is not monotonic against verifier head")
  if (floor.previousFloorDigest !== found.floorDigest) refuse("floor chain does not link to verifier head")
  assertBoundsMonotonic(floor.bounds, found.bounds, "floor record")
  return { append: true }
}

function verifyScopesAndBindings({ envelope, floor, freezeReceipt, mapping, keyLineage, authorization, expected, now }) {
  const manifest = envelope.manifest
  for (const record of [floor, mapping, keyLineage, authorization, manifest]) {
    if (record.tenantID !== expected.tenantID || record.workspaceID !== expected.workspaceID ||
      record.ledgerScope !== expected.ledgerScope) refuse("tenant, workspace or ledger scope differs from expected restore scope")
  }
  if (floor.cut.tenantID !== expected.tenantID || floor.cut.workspaceID !== expected.workspaceID ||
    floor.cut.ledgerScope !== expected.ledgerScope) refuse("cut scope differs from expected restore scope")
  if (mapping.archiveNamespace !== expected.archiveNamespace || manifest.archiveNamespace !== expected.archiveNamespace ||
    authorization.archiveNamespace !== expected.archiveNamespace) refuse("archive namespace differs from expected restore scope")
  if (authorization.principalID !== mapping.principalID) refuse("restore authorization principal differs from tenant mapping")
  if (mapping.mappingID !== floor.tenantMappingID || custodyDigest(mapping) !== floor.tenantMappingDigest) {
    refuse("tenant mapping does not match the signed floor record")
  }
  if (keyLineage.keyID !== floor.keyID || custodyDigest(keyLineage) !== floor.keyLineageDigest) {
    refuse("key lineage does not match the signed floor record")
  }
  if (keyLineage.keyID !== mapping.keyID || keyLineage.keyID !== manifest.keyID || keyLineage.keyID !== authorization.keyID) {
    refuse("key ID differs across mapping, lineage, manifest and authorization")
  }
  if (keyLineage.state !== "active") refuse("archive key lineage is not active")
  if (manifest.keyLineageDigest !== floor.keyLineageDigest) refuse("manifest key lineage digest differs")
  if (freezeReceipt.tenantID !== floor.tenantID || freezeReceipt.workspaceID !== floor.workspaceID ||
    freezeReceipt.ledgerScope !== floor.ledgerScope || freezeReceipt.cutDigest !== floor.cutDigest) {
    refuse("freeze receipt scope or cut differs")
  }
  if (freezeReceipt.generation !== floor.cut.generation || freezeReceipt.writerStoppedGeneration !== floor.cut.generation ||
    freezeReceipt.stopEvidence.generation !== floor.cut.generation || floor.freezeGeneration !== floor.cut.generation) {
    refuse("freeze or writer-stopped generation is stale or mismatched")
  }
  if (custodyDigest(freezeReceipt) !== floor.freezeReceiptDigest) refuse("freeze receipt digest differs from floor")
  if (freezeReceipt.stopEvidenceDigest !== floor.stopEvidenceDigest) refuse("stop evidence digest differs from floor")
  if (manifest.cutDigest !== floor.cutDigest) refuse("archive manifest cut differs from floor")
  if (custodyDigest(manifest) !== floor.manifestDigest) refuse("archive manifest digest differs from floor")
  if (manifest.archive.sha256.toLowerCase() !== floor.archiveDigest.toLowerCase()) refuse("archive digest differs from floor")
  if (manifest.checkpoint.workspaceID !== floor.checkpoint.workspaceID ||
    manifest.checkpoint.revisionID !== floor.checkpoint.revisionID ||
    manifest.checkpoint.sha256 !== floor.checkpoint.sha256) refuse("archive manifest checkpoint differs from floor")
  if (manifest.expiry.issuedAt !== floor.issuedAt || manifest.expiry.expiresAt !== floor.expiresAt ||
    manifest.expiry.retentionExpiresAt !== floor.bounds.retentionExpiresAt) refuse("archive manifest expiry or retention differs from floor")
  if (authorization.archiveDigest !== floor.archiveDigest || authorization.manifestDigest !== floor.manifestDigest ||
    authorization.floorSequence !== floor.sequence || authorization.floorDigest !== custodyDigest(floor)) {
    refuse("restore authorization does not match the signed floor and archive")
  }
  validateFloorTimestampAndBounds(floor, now)
  if (now >= authorization.expiresAt || now >= mapping.expiresAt) refuse("restore authorization or tenant mapping is expired")
  if (authorization.issuedAt > now) refuse("restore authorization is not yet valid")
  if (mapping.issuedAt > now) refuse("tenant mapping is not yet valid")
  return manifest
}

function verifyPayloadAgainstFloorAndMapping(payload, manifest, floor, mapping) {
  if (canonicalCustodyJson(payload.cut) !== canonicalCustodyJson(floor.cut)) refuse("archive payload cut differs from floor")
  if (canonicalCustodyJson(payload.checkpoint) !== canonicalCustodyJson(floor.checkpoint)) {
    refuse("archive payload checkpoint differs from floor")
  }
  validateParts(manifest.parts, payload.parts)
  const identity = payload.parts.identity
  for (const field of ["tenantID", "workspaceID", "ledgerScope", "principalID", "accountID", "agentID", "conversationID"]) {
    if (identity[field] !== mapping[field]) refuse(`archive identity ${field} differs from tenant mapping`)
  }
  const keyRefs = payload.parts.keyReferences
  if (keyRefs.keyID !== floor.keyID || keyRefs.archiveNamespace !== mapping.archiveNamespace ||
    keyRefs.keyLineageDigest !== floor.keyLineageDigest) refuse("archive key references differ from floor or mapping")
  const ledger = payload.parts.ledger
  if (ledger.ledgerHighWater < floor.bounds.ledgerHighWater) refuse("archive ledger bound regression against floor")
  if (ledger.ledgerHighWater > floor.bounds.ledgerHighWater) refuse("archive ledger exceeds floor bound")
  if (ledger.retentionExpiresAt !== floor.bounds.retentionExpiresAt) refuse("archive retention or expiry bound is omitted or differs")
  if (custodyDigest(ledger.deletions) !== custodyDigest(floor.deletionInventory)) {
    refuse("archive deletion inventory does not cover the signed floor (deleted-resurrection refusal)")
  }
  const floorReceipts = new Set(floor.acknowledgedReceiptIDs)
  const archivedReceipts = new Set()
  for (const receipt of ledger.receipts) {
    if (archivedReceipts.has(receipt.receiptID)) refuse("archive repeats an acknowledged receipt")
    if (!floorReceipts.has(receipt.receiptID)) refuse("archive acknowledges a receipt not covered by floor bound")
    archivedReceipts.add(receipt.receiptID)
  }
  return {
    ledger,
    missingAcknowledgedReceipts: floor.acknowledgedReceiptIDs.filter(id => !archivedReceipts.has(id)),
  }
}

async function decryptAndValidatePayload(ciphertext, archiveKey, manifest, floor, mapping) {
  let plaintext
  try { plaintext = await decryptBytes(ciphertext, archiveKey.key) }
  catch { refuse("archive key or ciphertext failed authentication") }
  let raw
  try { raw = decoder.decode(plaintext) }
  catch { refuse("archive payload is not UTF-8") }
  let payload
  try { payload = JSON.parse(raw) }
  catch { refuse("archive payload is not JSON") }
  validatePayload(payload)
  if (canonicalCustodyJson(payload) !== raw) refuse("archive payload is not canonical JSON")
  const checked = verifyPayloadAgainstFloorAndMapping(payload, manifest, floor, mapping)
  try { await verifyWorkspaceSnapshot(payload.parts.checkpoints.snapshot, floor.checkpoint) }
  catch (error) {
    const message = error instanceof Error ? error.message : "invalid workspace snapshot"
    refuse(`workspace snapshot verification failed: ${message}`)
  }
  return { snapshot: payload.parts.checkpoints.snapshot, ...checked }
}

async function prepareCustody(options) {
  if (!isRecord(options)) refuse("custody verification input is malformed")
  const {
    envelope, floor, freezeReceipt, mapping, keyLineage, authorization, trustAnchors, archiveKey,
    expected, headStore, now = Date.now(), trustOnFirstUse = false,
  } = options
  validateTrustAnchors(trustAnchors)
  validateExpected(expected)
  validateFreezeReceipt(freezeReceipt)
  validateTenantMapping(mapping)
  validateKeyLineage(keyLineage)
  validateFloor(floor)
  validateAuthorization(authorization)
  const ciphertext = validateEnvelope(envelope)
  if (!headStore || typeof headStore.read !== "function" || typeof headStore.append !== "function") {
    refuse("verifier-owned floor head store is required")
  }
  if (!isRecord(archiveKey) || !archiveKey.key || typeof archiveKey.key !== "object") refuse("separately delivered archive key is required")
  idValue(archiveKey.keyID, "archive key ID")
  integerValue(now, "verification time", 0)
  if (archiveKey.keyID !== floor.keyID) refuse("archive key ID differs from floor key ID")
  await verifySignature(mapping, trustAnchors.mappingSignerSPKI, CUSTODY_SIGNATURE_TYPES.mapping, "tenant mapping")
  await verifySignature(keyLineage, trustAnchors.keyAuthoritySPKI, CUSTODY_SIGNATURE_TYPES.lineage, "key lineage")
  await verifySignature(floor, trustAnchors.floorSignerSPKI, CUSTODY_SIGNATURE_TYPES.floor, "floor record")
  await verifySignature(authorization, trustAnchors.operatorAuthorizerSPKI, CUSTODY_SIGNATURE_TYPES.authorization, "restore authorization")
  const manifest = verifyScopesAndBindings({ envelope, floor, freezeReceipt, mapping, keyLineage, authorization, expected, now })
  const floorDigest = custodyDigest(floor)
  const found = headStore.read(expected)
  if (!found && !trustOnFirstUse) refuse("verifier floor head is absent; explicit trust-on-first-use is required")
  if (!found && (floor.sequence !== 1 || floor.previousFloorDigest !== null)) refuse("floor chain does not start at sequence 1")
  validateFloorTimestampAndBounds(floor, now)
  const decision = decideHeadAction(found, floor, floorDigest)
  const { snapshot, ledger, missingAcknowledgedReceipts } = await decryptAndValidatePayload(ciphertext, archiveKey, manifest, floor, mapping)
  if (decision.append) {
    headStore.append({
      tenantID: floor.tenantID, workspaceID: floor.workspaceID, ledgerScope: floor.ledgerScope,
      sequence: floor.sequence, floorDigest, previousFloorDigest: floor.previousFloorDigest,
      bounds: floor.bounds, acceptedAt: now,
    })
  }
  return {
    snapshot,
    checkpoint: { ...floor.checkpoint },
    result: {
      status: "verified",
      synthetic: true,
      label: CUSTODY_SYNTHETIC_LABEL,
      floorSequence: floor.sequence,
      floorDigest,
      bounds: { ...floor.bounds },
      checkpoint: { ...floor.checkpoint },
      keyID: floor.keyID,
      headUpdated: decision.append,
      reconciliation: {
        acknowledgedReceipts: ledger.receipts.map(receipt => receipt.receiptID),
        missingAcknowledgedReceipts,
        holds: ledger.holds.map(hold => ({ ...hold })),
        unknowns: ledger.unknowns.map(unknown => ({ ...unknown })),
      },
    },
  }
}

/** Verify signatures, scope, digests, freeze, bounds, head monotonicity and archive without writing a destination. */
export async function verifyCustody(options) {
  return (await prepareCustody(options)).result
}

/** Verify with zero destination writes on refusal, then restore into a fresh or resumable destination. */
export async function verifyAndRestoreCustody(options) {
  if (!isRecord(options)) refuse("custody restore input is malformed")
  const { destination, resume = false, ...verifyOptions } = options
  const prepared = await prepareCustody(verifyOptions)
  const restored = resume
    ? await restoreWorkspaceObjectsResuming(destination, prepared.snapshot, prepared.checkpoint)
    : await restoreWorkspaceObjects(destination, prepared.snapshot, prepared.checkpoint)
  return { ...prepared.result, restored }
}

/** Reference fence seam: late writes or receipts carrying an old writer generation are refused. */
export function admitCustodyWriterOperation(cut, freezeReceipt, operation) {
  validateCut(cut)
  validateFreezeReceipt(freezeReceipt)
  exact(operation, ["generation", "operationID", "kind"], "writer operation")
  integerValue(operation.generation, "writer operation generation", 1)
  idValue(operation.operationID, "writer operation ID")
  if (!["write", "receipt"].includes(operation.kind)) refuse("writer operation kind is unsupported")
  if (freezeReceipt.tenantID !== cut.tenantID || freezeReceipt.workspaceID !== cut.workspaceID ||
    freezeReceipt.ledgerScope !== cut.ledgerScope || freezeReceipt.cutDigest !== custodyDigest(cut)) {
    return { admitted: false, reason: "freeze cut mismatch" }
  }
  if (freezeReceipt.generation !== cut.generation || freezeReceipt.writerStoppedGeneration !== cut.generation ||
    freezeReceipt.stopEvidence.generation !== cut.generation) {
    return { admitted: false, reason: "freeze generation mismatch" }
  }
  if (operation.generation !== cut.generation) return { admitted: false, reason: "old writer generation refused" }
  return { admitted: true, operationID: operation.operationID, kind: operation.kind, generation: operation.generation }
}
