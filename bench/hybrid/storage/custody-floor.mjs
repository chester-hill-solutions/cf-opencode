// Synthetic fixture/reference custody-floor verifier for Aboiteau PORT-10-CUSTODY-FLOOR.
// No production runtime wiring, Cloudflare surface, network call or independent custody claim.
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { decryptBytes } from "../../../src/archive-crypto.ts"
import { restoreWorkspaceObjects, restoreWorkspaceObjectsResuming, verifyWorkspaceSnapshot } from "./backup.mjs"
import {
  CUSTODY_FORMATS, CUSTODY_SIGNATURE_TYPES, CUSTODY_SYNTHETIC_LABEL, HEAD_FILE, MAX_HEAD_BYTES, assertBoundsMonotonic,
  assertDeletionInventoryMonotonic, assertReceiptIDsMonotonic, canonicalCustodyJson, custodyDigest, decoder, exact,
  hashValue, idValue, integerValue, isRecord, literal, refuse, scopeOf, validateAuthorization, validateCut,
  validateEnvelope, validateExpected, validateFloor, validateFreezeReceipt, validateHeadEntry, validateHeadState,
  validateKeyLineage, validateParts, validatePayload, validateScopeFields, validateTenantMapping, validateTrustAnchors,
  verifySignature,
} from "./custody-floor-schema.mjs"

export {
  CUSTODY_SYNTHETIC_LABEL, CUSTODY_FORMATS, CUSTODY_SIGNATURE_TYPES, CustodyRefusalError,
  canonicalCustodyJson, custodyDigest,
} from "./custody-floor-schema.mjs"

const HEAD_LOCK_FILE = "floor-head.lock"
const HEAD_RECOVERY_FILE = "floor-head.recovery.lock"
const MAX_LOCK_BYTES = 512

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
  const body = `${JSON.stringify(state)}\n`
  if (Buffer.byteLength(body, "utf8") > MAX_HEAD_BYTES) {
    refuse("verifier floor head would exceed the 256 KiB byte limit")
  }
  const temporary = join(root, `.floor-head-${process.pid}-${randomUUID()}.tmp`)
  writeFileSync(temporary, body, { flag: "wx", mode: 0o600 })
  const descriptor = openSync(temporary, "r")
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
  try {
    renameSync(temporary, file)
    syncDirectory(root)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined
}

function readLockFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 || stat.size > MAX_LOCK_BYTES) refuse("verifier floor head lock is unsafe")
  let parsed
  try { parsed = JSON.parse(decoder.decode(readFileSync(path))) }
  catch { refuse("verifier floor head lock is malformed") }
  exact(parsed, ["format", "version", "pid", "token", "acquiredAt"], "verifier floor head lock")
  literal(parsed.format, CUSTODY_FORMATS.headLock, "verifier floor head lock format")
  literal(parsed.version, 1, "verifier floor head lock version")
  integerValue(parsed.pid, "verifier floor head lock pid", 1)
  idValue(parsed.token, "verifier floor head lock token")
  integerValue(parsed.acquiredAt, "verifier floor head lock acquiredAt", 0)
  return { ...parsed, dev: stat.dev, ino: stat.ino }
}

function processIsAlive(pid) {
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true }
  catch (error) { return errorCode(error) === "EPERM" }
}

function writeLockMetadata(path) {
  const token = randomUUID()
  const body = JSON.stringify({
    format: CUSTODY_FORMATS.headLock, version: 1, pid: process.pid, token, acquiredAt: Date.now(),
  })
  try {
    writeFileSync(path, body, { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (errorCode(error) === "EEXIST") return null
    refuse("verifier floor head lock could not be created")
  }
  try {
    const descriptor = openSync(path, "r")
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
  } catch {
    rmSync(path, { force: true })
    refuse("verifier floor head lock could not be persisted")
  }
  return token
}

function releaseVerifiedLock(root, lockPath, token) {
  const current = readLockFile(lockPath)
  if (!current || current.token !== token || current.pid !== process.pid) {
    refuse("verifier floor head lock ownership was lost")
  }
  try { unlinkSync(lockPath) } catch { refuse("verifier floor head lock could not be released") }
  syncDirectory(root)
}

function withVerifiedLock(root, operation) {
  const lockPath = join(root, HEAD_RECOVERY_FILE)
  const token = writeLockMetadata(lockPath)
  if (!token) refuse("verifier floor head recovery is already in progress; retry later or recover manually")
  let result
  let failure
  try { result = operation() } catch (error) { failure = error }
  try { releaseVerifiedLock(root, lockPath, token) } catch (error) { if (!failure) failure = error }
  if (failure) throw failure
  return result
}

function recoverStaleHeadLock(root, lockPath, existing) {
  withVerifiedLock(root, () => {
    const current = readLockFile(lockPath)
    if (!current) return
    if (current.token !== existing.token || current.pid !== existing.pid ||
      current.dev !== existing.dev || current.ino !== existing.ino) {
      refuse("stale verifier floor head lock changed before recovery")
    }
    const quarantinePath = join(root, `.floor-head-lock-quarantine-${process.pid}-${randomUUID()}`)
    try { renameSync(lockPath, quarantinePath) }
    catch (error) {
      if (errorCode(error) === "ENOENT") return
      refuse("stale verifier floor head lock could not be quarantined")
    }
    let moved
    try { moved = readLockFile(quarantinePath) }
    catch { refuse("quarantined verifier floor head lock is malformed; manual intervention required") }
    if (!moved || moved.token !== existing.token || moved.pid !== existing.pid ||
      moved.dev !== existing.dev || moved.ino !== existing.ino) {
      try {
        linkSync(quarantinePath, lockPath)
        rmSync(quarantinePath, { force: true })
        syncDirectory(root)
      } catch {
        refuse("quarantined verifier floor head lock differed and could not be restored; manual intervention required")
      }
      refuse("stale verifier floor head lock recovery raced with a fresh owner; lock restored")
    }
    try { unlinkSync(quarantinePath) } catch { refuse("quarantined stale verifier floor head lock could not be removed") }
    syncDirectory(root)
  })
}

function acquireHeadLock(root) {
  const lockPath = join(root, HEAD_LOCK_FILE)
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = writeLockMetadata(lockPath)
    if (token) return { lockPath, token }
    const existing = readLockFile(lockPath)
    if (!existing) continue
    if (processIsAlive(existing.pid)) refuse("verifier floor head is locked by another process")
    recoverStaleHeadLock(root, lockPath, existing)
  }
  refuse("verifier floor head is locked")
}

function releaseHeadLock(root, lockPath, token) {
  releaseVerifiedLock(root, lockPath, token)
}

function withHeadLock(root, operation) {
  const lock = acquireHeadLock(root)
  let result
  let failure
  try { result = operation() } catch (error) { failure = error }
  try { releaseHeadLock(root, lock.lockPath, lock.token) } catch (error) { if (!failure) failure = error }
  if (failure) throw failure
  return result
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
        previousFloorDigest: entry.previousFloorDigest, bounds: entry.bounds,
        deletionInventory: entry.deletionInventory, acknowledgedReceiptIDs: entry.acknowledgedReceiptIDs,
        acceptedAt: entry.acceptedAt,
      }
      validateHeadEntry({ ...candidate, previousEntryDigest: null })
      return withHeadLock(root, () => {
        const state = readHeadFile(file)
        const existingLatest = [...state.entries].reverse().find(item => scopeOf(item) === scopeOf(candidate))
        if (existingLatest && existingLatest.floorDigest === candidate.floorDigest &&
          existingLatest.sequence === candidate.sequence &&
          existingLatest.previousFloorDigest === candidate.previousFloorDigest &&
          custodyDigest(existingLatest.bounds) === custodyDigest(candidate.bounds) &&
          custodyDigest(existingLatest.deletionInventory) === custodyDigest(candidate.deletionInventory) &&
          custodyDigest(existingLatest.acknowledgedReceiptIDs) === custodyDigest(candidate.acknowledgedReceiptIDs)) {
          return { entry: existingLatest, appended: false }
        }
        const previousEntryDigest = state.entries.length === 0 ? null : custodyDigest(state.entries[state.entries.length - 1])
        const next = { ...candidate, previousEntryDigest }
        const nextState = { format: CUSTODY_FORMATS.head, version: 1, entries: [...state.entries, next] }
        validateHeadState(nextState)
        writeHeadFile(root, file, nextState)
        return { entry: next, appended: true }
      })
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
      custodyDigest(floor.bounds) !== custodyDigest(found.bounds) ||
      custodyDigest(floor.deletionInventory) !== custodyDigest(found.deletionInventory) ||
      custodyDigest(floor.acknowledgedReceiptIDs) !== custodyDigest(found.acknowledgedReceiptIDs)) {
      refuse("verifier floor head conflicts with replay")
    }
    return { append: false }
  }
  if (floor.sequence <= found.sequence) refuse("stale floor replay or joint rollback against verifier head")
  if (floor.sequence !== found.sequence + 1) refuse("floor sequence is not monotonic against verifier head")
  if (floor.previousFloorDigest !== found.floorDigest) refuse("floor chain does not link to verifier head")
  assertBoundsMonotonic(floor.bounds, found.bounds, "floor record")
  assertDeletionInventoryMonotonic(floor.deletionInventory, found.deletionInventory, "floor record")
  assertReceiptIDsMonotonic(floor.acknowledgedReceiptIDs, found.acknowledgedReceiptIDs, "floor record")
  return { append: true }
}

function validateRecordTimelines({ floor, freezeReceipt, mapping, keyLineage, authorization, now }) {
  if (floor.issuedAt > now) refuse("floor record is not yet valid")
  if (freezeReceipt.issuedAt > now) refuse("freeze receipt is not yet valid")
  if (freezeReceipt.stopEvidence.checkedAt > now) refuse("stop evidence is not yet valid")
  if (keyLineage.issuedAt > now) refuse("key lineage is not yet valid")
  if (mapping.issuedAt > now) refuse("tenant mapping is not yet valid")
  if (authorization.issuedAt > now) refuse("restore authorization is not yet valid")
  if (keyLineage.issuedAt > floor.issuedAt) refuse("key lineage issued after floor record")
  if (mapping.issuedAt > floor.issuedAt) refuse("tenant mapping issued after floor record")
  if (freezeReceipt.stopEvidence.checkedAt > freezeReceipt.issuedAt) refuse("stop evidence checked after freeze receipt")
  if (freezeReceipt.issuedAt > floor.issuedAt) refuse("freeze receipt issued after floor record")
  if (authorization.issuedAt < floor.issuedAt) refuse("restore authorization issued before floor record")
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
  validateRecordTimelines({ floor, freezeReceipt, mapping, keyLineage, authorization, now })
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
    expectedHeadSequence, expectedHeadDigest,
  } = options
  const pinSupplied = expectedHeadSequence !== undefined || expectedHeadDigest !== undefined
  if ((expectedHeadSequence === undefined) !== (expectedHeadDigest === undefined)) {
    refuse("external head pin requires both expectedHeadSequence and expectedHeadDigest")
  }
  let externalPin = null
  if (pinSupplied) {
    integerValue(expectedHeadSequence, "expected head sequence", 1)
    externalPin = { sequence: expectedHeadSequence, digest: hashValue(expectedHeadDigest, "expected head digest") }
  }
  validateTrustAnchors(trustAnchors)
  validateExpected(expected)
  validateFreezeReceipt(freezeReceipt)
  validateTenantMapping(mapping)
  validateKeyLineage(keyLineage, "archive-encryption")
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
  if (externalPin) {
    if (!found) refuse("external head pin requires an existing verifier floor head")
    if (found.sequence !== externalPin.sequence || custodyDigest(found) !== externalPin.digest) {
      refuse("verifier floor head does not match the external pin (truncation or replacement)")
    }
  }
  if (!found && !trustOnFirstUse) refuse("verifier floor head is absent; explicit trust-on-first-use is required")
  if (!found && (floor.sequence !== 1 || floor.previousFloorDigest !== null)) refuse("floor chain does not start at sequence 1")
  validateFloorTimestampAndBounds(floor, now)
  const decision = decideHeadAction(found, floor, floorDigest)
  const { snapshot, ledger, missingAcknowledgedReceipts } = await decryptAndValidatePayload(ciphertext, archiveKey, manifest, floor, mapping)
  let headUpdated = false
  if (decision.append) {
    const appended = headStore.append({
      tenantID: floor.tenantID, workspaceID: floor.workspaceID, ledgerScope: floor.ledgerScope,
      sequence: floor.sequence, floorDigest, previousFloorDigest: floor.previousFloorDigest,
      bounds: floor.bounds, deletionInventory: floor.deletionInventory,
      acknowledgedReceiptIDs: floor.acknowledgedReceiptIDs, acceptedAt: now,
    })
    headUpdated = appended.appended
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
      headUpdated,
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
