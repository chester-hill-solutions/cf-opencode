// Synthetic file-backed lineage/archive stores, serialized revision CAS and crash-resumable
// rewrap workflow for the #461 key-envelope reference fixture. No production wiring or custody claim.
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { CustodyRefusalError, idValue, integerValue, refuse } from "./custody-floor-schema.mjs"
import {
  KEY_ENVELOPE_FORMATS, KEY_ENVELOPE_SYNTHETIC_LABEL, bytesDigest, custodyDigest,
  decryptStoredArchiveRecord, encodeBase64, restoreStoredArchiveRecord, validateArchiveRecord,
  validateArchiveStore, validateLineageLog, validateRewrapJournal, verifyKeyLineage,
} from "./key-envelope.mjs"

export const KEY_LINEAGE_STORE_FILE = "key-lineage.json"
export const ARCHIVE_STORE_FILE = "archive-store.json"
export const REWRAP_JOURNAL_FILE = "archive-rewrap.json"

export class FixtureInterruptionError extends Error {
  constructor(window) {
    super(`Synthetic fixture interrupted at ${window}`)
    this.name = "FixtureInterruptionError"
    this.code = "FIXTURE_INTERRUPTED"
    this.window = window
  }
}

function fixtureCrash(window) {
  throw new FixtureInterruptionError(window)
}

function assertPrivateDirectory(root, label) {
  if (typeof root !== "string" || root.length === 0) refuse(`${label} directory is required`)
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0) refuse(`${label} directory must be an owned private directory`)
}

function syncDirectory(path) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

function readJsonFile(root, file, label) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 || stat.size > 8 * 1024 * 1024) refuse(`${label} file is unsafe`)
  let parsed
  try { parsed = JSON.parse(readFileSync(file, "utf8")) }
  catch { refuse(`${label} file is malformed`) }
  return parsed
}

function writeJsonAtomic(root, file, value, label) {
  const body = `${JSON.stringify(value)}\n`
  const temporary = join(root, `.${label}-${process.pid}-${randomUUID()}.tmp`)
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

async function withFileLock(root, lockName, label, operation) {
  const lockPath = join(root, lockName)
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      mkdirSync(lockPath, { mode: 0o700 })
      break
    } catch (error) {
      if (error?.code !== "EEXIST") refuse(`${label} lock could not be created`)
      if (Date.now() > deadline) refuse(`${label} is locked by another operation`)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  try {
    return await operation()
  } finally {
    rmSync(lockPath, { recursive: true, force: true })
    syncDirectory(root)
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function bytesEqual(left, right) {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/** Open the file-backed signed key-lineage log with optimistic CAS on commit. */
export async function openKeyLineageStore(root) {
  assertPrivateDirectory(root, "key lineage store")
  const file = join(root, KEY_LINEAGE_STORE_FILE)

  function read() {
    const parsed = readJsonFile(root, file, "key lineage store")
    if (!parsed) return null
    validateLineageLog(parsed)
    return { log: parsed, digest: custodyDigest(parsed) }
  }

  async function readVerified(options = {}) {
    const snapshot = read()
    if (!snapshot) refuse("key lineage store is empty")
    const purpose = options.purpose ?? snapshot.log.records[0]?.purpose
    const summary = await verifyKeyLineage(snapshot.log, { ...options, ...(purpose ? { purpose } : {}) })
    return { ...summary, log: snapshot.log, digest: snapshot.digest }
  }

  async function commit(options = {}) {
    const {
      expectedDigest, update, trustAnchors, expected, now, crashHook, idempotentIf, purpose,
    } = options
    if (typeof update !== "function") refuse("key lineage update is required")
    return withFileLock(root, ".key-lineage.lock", "key lineage store", async () => {
      const current = read()
      const currentDigest = current?.digest ?? null
      if (expectedDigest !== currentDigest) {
        if (current && typeof idempotentIf === "function") {
          const applied = await idempotentIf(current.log)
          if (applied) {
            return { log: current.log, digest: current.digest, changed: false, alreadyApplied: true }
          }
        }
        refuse("stale key lineage revision")
      }
      const nextLog = await update(current?.log ?? null)
      validateLineageLog(nextLog)
      const resolvedPurpose = purpose ?? nextLog.records[0]?.purpose
      await verifyKeyLineage(nextLog, {
        trustAnchors, expected, now, ...(resolvedPurpose ? { purpose: resolvedPurpose } : {}),
      })
      if (crashHook) await crashHook("before-lineage-commit")
      writeJsonAtomic(root, file, nextLog, "key-lineage")
      if (crashHook) await crashHook("after-lineage-commit")
      return { log: nextLog, digest: custodyDigest(nextLog), changed: true, alreadyApplied: false }
    })
  }

  return { root, file, read, readVerified, commit }
}

export async function initializeKeyLineageStore(options = {}) {
  const { store, records, trustAnchors, expected, now } = options
  if (!store || typeof store.commit !== "function") refuse("key lineage store is required")
  if (!Array.isArray(records) || records.length === 0) refuse("key lineage initial records are required")
  return store.commit({
    expectedDigest: null, trustAnchors, expected, now,
    update: () => ({ format: KEY_ENVELOPE_FORMATS.lineageLog, version: 1, records: cloneJson(records) }),
  })
}

export async function rotateKeyLineage(options = {}) {
  const {
    store, authority, expectedDigest, newKeyID, issuedAt, trustAnchors, expected, now, crashHook, purpose,
  } = options
  if (!store || typeof store.commit !== "function") refuse("key lineage store is required")
  if (!authority || typeof authority.rotateLineageRecords !== "function") refuse("key authority is required")
  idValue(newKeyID, "key lineage new keyID")
  integerValue(issuedAt, "key lineage rotation issuedAt", 0)
  return store.commit({
    expectedDigest, trustAnchors, expected, now, crashHook, purpose,
    idempotentIf: async log => {
      const resolved = purpose ?? log.records[0]?.purpose
      const summary = await verifyKeyLineage(log, { trustAnchors, expected, now, ...(resolved ? { purpose: resolved } : {}) })
      const entry = summary.chain.find(item => item.keyID === newKeyID)
      return Boolean(entry && entry.state === "active" && summary.activeKeyID === newKeyID)
    },
    update: async currentLog => {
      if (!currentLog) refuse("key lineage store is empty")
      const resolved = purpose ?? currentLog.records[0]?.purpose
      const summary = await verifyKeyLineage(currentLog, { trustAnchors, expected, now, ...(resolved ? { purpose: resolved } : {}) })
      if (!summary.activeKeyID) refuse("key lineage has no active key to rotate")
      if (currentLog.records.some(record => record.keyID === newKeyID)) refuse("key lineage new keyID already exists")
      const record = [...currentLog.records].reverse().find(item => item.keyID === summary.activeKeyID)
      const { rotatedRecord, newRecord } = await authority.rotateLineageRecords({ record, newKeyID, issuedAt })
      return { ...currentLog, records: [...currentLog.records, rotatedRecord, newRecord] }
    },
  })
}

export async function revokeKeyLineage(options = {}) {
  const {
    store, authority, expectedDigest, keyID, issuedAt, revokedAt = issuedAt,
    trustAnchors, expected, now, crashHook, purpose,
  } = options
  if (!store || typeof store.commit !== "function") refuse("key lineage store is required")
  if (!authority || typeof authority.revokeLineageRecord !== "function") refuse("key authority is required")
  idValue(keyID, "key lineage keyID")
  integerValue(issuedAt, "key lineage revocation issuedAt", 0)
  integerValue(revokedAt, "key lineage revokedAt", 0)
  return store.commit({
    expectedDigest, trustAnchors, expected, now, crashHook, purpose,
    idempotentIf: async log => {
      const resolved = purpose ?? log.records[0]?.purpose
      const summary = await verifyKeyLineage(log, { trustAnchors, expected, now, ...(resolved ? { purpose: resolved } : {}) })
      const entry = summary.chain.find(item => item.keyID === keyID)
      return Boolean(entry && entry.state === "revoked" && entry.revokedAt === revokedAt && entry.issuedAt === issuedAt)
    },
    update: async currentLog => {
      if (!currentLog) refuse("key lineage store is empty")
      const resolved = purpose ?? currentLog.records[0]?.purpose
      const summary = await verifyKeyLineage(currentLog, { trustAnchors, expected, now, ...(resolved ? { purpose: resolved } : {}) })
      if (!summary.chain.some(item => item.keyID === keyID)) refuse("key lineage keyID is absent")
      const record = [...currentLog.records].reverse().find(item => item.keyID === keyID)
      if (record.state === "revoked") refuse("key lineage record is already revoked")
      const revoked = await authority.revokeLineageRecord({ record, issuedAt, revokedAt })
      return { ...currentLog, records: [...currentLog.records, revoked] }
    },
  })
}

function emptyArchiveStore() {
  return { format: KEY_ENVELOPE_FORMATS.archiveStore, version: 1, head: [], active: [], backups: [], verified: [] }
}

function headEntryOf(record) {
  return {
    archiveID: record.archiveID, revisionNumber: record.revisionNumber,
    archiveDigest: record.envelope.archive.sha256, envelopeDigest: custodyDigest(record.envelope),
  }
}

function byArchiveOrder(left, right) {
  return left.archiveID.localeCompare(right.archiveID) || left.revisionNumber - right.revisionNumber
}

function normalizeArchiveStore(value) {
  return {
    format: KEY_ENVELOPE_FORMATS.archiveStore, version: 1,
    head: [...value.head].sort((left, right) => left.archiveID.localeCompare(right.archiveID)),
    active: [...value.active].sort(byArchiveOrder),
    backups: [...value.backups].sort(byArchiveOrder),
    verified: [...value.verified].sort(byArchiveOrder),
  }
}

/** Open the file-backed archive store (active records, head, retained backups, verified marks). */
export async function openArchiveStore(root) {
  assertPrivateDirectory(root, "archive store")
  const file = join(root, ARCHIVE_STORE_FILE)
  const journalFile = join(root, REWRAP_JOURNAL_FILE)

  function read() {
    const parsed = readJsonFile(root, file, "archive store")
    if (!parsed) {
      const empty = emptyArchiveStore()
      return { store: empty, digest: custodyDigest(empty), exists: false }
    }
    validateArchiveStore(parsed)
    return { store: parsed, digest: custodyDigest(parsed), exists: true }
  }

  async function commit(options = {}) {
    const { expectedDigest, update } = options
    if (typeof update !== "function") refuse("archive store update is required")
    return withFileLock(root, ".archive-store.lock", "archive store", async () => {
      const current = read()
      if (expectedDigest !== undefined && expectedDigest !== current.digest) refuse("stale archive store revision")
      const candidate = normalizeArchiveStore(await update(cloneJson(current.store)))
      validateArchiveStore(candidate)
      const nextDigest = custodyDigest(candidate)
      if (nextDigest === current.digest) {
        return { store: current.store, digest: current.digest, changed: false }
      }
      writeJsonAtomic(root, file, candidate, "archive-store")
      return { store: candidate, digest: nextDigest, changed: true }
    })
  }

  function getActive(archiveID) {
    idValue(archiveID, "archiveID")
    const { store } = read()
    return store.active.find(record => record.archiveID === archiveID) ?? null
  }

  function getBackup(archiveID, revisionNumber) {
    idValue(archiveID, "archiveID")
    integerValue(revisionNumber, "backup revisionNumber", 1)
    const { store } = read()
    return store.backups.find(record =>
      record.archiveID === archiveID && record.revisionNumber === revisionNumber) ?? null
  }

  function listBackups(archiveID) {
    idValue(archiveID, "archiveID")
    return read().store.backups.filter(record => record.archiveID === archiveID)
  }

  function listRetainedRecords() {
    const { store } = read()
    return [...store.active, ...store.backups]
  }

  async function putActive(record) {
    validateArchiveRecord(record)
    const current = read()
    return commit({
      expectedDigest: current.digest,
      update: store => {
        const existing = store.active.find(item => item.archiveID === record.archiveID)
        if (existing) {
          if (custodyDigest(existing) === custodyDigest(record)) return store
          refuse("active archive already exists with different contents")
        }
        store.active.push(cloneJson(record))
        store.head.push(headEntryOf(record))
        return store
      },
    })
  }

  async function markVerified({ archiveID, revisionNumber }) {
    idValue(archiveID, "archiveID")
    integerValue(revisionNumber, "verified revisionNumber", 1)
    const current = read()
    return commit({
      expectedDigest: current.digest,
      update: store => {
        const record = [...store.active, ...store.backups].find(item =>
          item.archiveID === archiveID && item.revisionNumber === revisionNumber)
        if (!record) refuse("archive record to verify is absent")
        if (!store.verified.some(item =>
          item.archiveID === archiveID && item.revisionNumber === revisionNumber)) {
          store.verified.push({
            archiveID, revisionNumber, archiveDigest: record.envelope.archive.sha256,
          })
        }
        return store
      },
    })
  }

  async function releaseBackup({ archiveID, revisionNumber }) {
    idValue(archiveID, "archiveID")
    integerValue(revisionNumber, "release revisionNumber", 1)
    const current = read()
    return commit({
      expectedDigest: current.digest,
      update: store => {
        const backup = store.backups.find(item =>
          item.archiveID === archiveID && item.revisionNumber === revisionNumber)
        if (!backup) return store
        const active = store.active.find(item => item.archiveID === archiveID)
        if (!active || active.revisionNumber <= revisionNumber) {
          refuse("backup cannot be released before a newer active archive exists")
        }
        if (!store.verified.some(item =>
          item.archiveID === archiveID && item.revisionNumber === active.revisionNumber &&
          item.archiveDigest === active.envelope.archive.sha256)) {
          refuse("backup cannot be released before the active archive is verified")
        }
        store.backups = store.backups.filter(item =>
          !(item.archiveID === archiveID && item.revisionNumber === revisionNumber))
        store.verified = store.verified.filter(item =>
          !(item.archiveID === archiveID && item.revisionNumber === revisionNumber))
        return store
      },
    })
  }

  function readJournal() {
    const parsed = readJsonFile(root, journalFile, "archive rewrap journal")
    if (!parsed) return null
    validateRewrapJournal(parsed)
    return parsed
  }

  async function writeJournal(journal) {
    validateRewrapJournal(journal)
    return withFileLock(root, ".journal.lock", "archive rewrap journal", async () => {
      writeJsonAtomic(root, journalFile, journal, "archive-rewrap-journal")
      return journal
    })
  }

  async function clearJournal() {
    return withFileLock(root, ".journal.lock", "archive rewrap journal", async () => {
      rmSync(journalFile, { force: true })
      syncDirectory(root)
      return null
    })
  }

  return Object.freeze({
    root, file, journalFile, read, commit, getActive, getBackup, listBackups, listRetainedRecords,
    putActive, markVerified, releaseBackup, readJournal, writeJournal, clearJournal,
  })
}

export async function retireKeyLineage(options = {}) {
  const { archiveStore, keyID } = options
  if (!archiveStore || typeof archiveStore.listRetainedRecords !== "function") refuse("archive store is required")
  idValue(keyID, "key lineage keyID")
  if (archiveStore.listRetainedRecords().some(record => record.envelope.keyID === keyID)) {
    refuse("key lineage cannot be retired while a retained archive or backup references it")
  }
  return revokeKeyLineage({ ...options, store: options.lineageStore ?? options.store })
}

function rewrapSummary(journal, active, plaintext, resumed) {
  return {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    archiveID: journal.archiveID, fromRevision: journal.fromRevision, toRevision: journal.toRevision,
    fromKeyID: active.fromKeyID ?? null, toKeyID: journal.stagedRecord.envelope.keyID,
    archiveDigest: journal.stagedRecord.envelope.archive.sha256,
    envelopeDigest: custodyDigest(journal.stagedRecord.envelope),
    plaintextSHA256: bytesDigest(plaintext), changed: true, resumed,
  }
}

async function completePublishedRewrap(deps, journal, lineage, resumed) {
  const { archiveStore, trustAnchors, expected, now, unwrapDataKey } = deps
  const { store } = archiveStore.read()
  const active = store.active.find(record => record.archiveID === journal.archiveID)
  if (!active || active.revisionNumber !== journal.toRevision ||
    custodyDigest(active) !== custodyDigest(journal.stagedRecord)) {
    refuse("archive store state is incompatible with the published rewrap journal")
  }
  const decrypted = await decryptStoredArchiveRecord({
    record: active, lineage, trustAnchors, expected, now, unwrapDataKey,
  })
  await archiveStore.markVerified({ archiveID: journal.archiveID, revisionNumber: journal.toRevision })
  const backup = store.backups.find(record =>
    record.archiveID === journal.archiveID && record.revisionNumber === journal.fromRevision)
  await archiveStore.clearJournal()
  return rewrapSummary(journal, { fromKeyID: backup?.envelope.keyID ?? null }, decrypted.plaintext, resumed)
}

async function publishStagedRewrap(deps, journal, lineage) {
  const { archiveStore, now, crashHook } = deps
  const { store } = archiveStore.read()
  const active = store.active.find(record => record.archiveID === journal.archiveID)
  const alreadyPublished = Boolean(active && active.revisionNumber === journal.toRevision &&
    custodyDigest(active) === custodyDigest(journal.stagedRecord))
  if (!alreadyPublished) {
    if (!active || active.revisionNumber !== journal.fromRevision) {
      refuse("archive store state is incompatible with the staged rewrap journal")
    }
    if (crashHook) await crashHook("before-publish")
    await archiveStore.commit({
      expectedDigest: custodyDigest(store),
      update: candidate => {
        const oldActive = candidate.active.find(record => record.archiveID === journal.archiveID)
        if (!oldActive || oldActive.revisionNumber !== journal.fromRevision) {
          refuse("archive rewrap source revision changed before publication")
        }
        if (!candidate.backups.some(record =>
          record.archiveID === journal.archiveID && record.revisionNumber === oldActive.revisionNumber)) {
          candidate.backups.push(cloneJson(oldActive))
        }
        candidate.active = candidate.active.filter(record => record.archiveID !== journal.archiveID)
        candidate.active.push(cloneJson(journal.stagedRecord))
        candidate.head = candidate.head.filter(entry => entry.archiveID !== journal.archiveID)
        candidate.head.push(headEntryOf(journal.stagedRecord))
        return candidate
      },
    })
  }
  const published = { ...journal, phase: "published", updatedAt: now }
  validateRewrapJournal(published)
  await archiveStore.writeJournal(published)
  if (crashHook) await crashHook("after-publish")
  return completePublishedRewrap(deps, published, lineage, Boolean(alreadyPublished))
}

/**
 * Rotate/re-encrypt one archive under the active lineage key with crash windows:
 * before-stage-write, after-stage-write, before-publish, after-publish.
 * Resume is explicit and idempotent; old active/backup stays readable until publication.
 */
export async function resumeArchiveRewrap(options = {}) {
  const {
    archiveStore, lineageStore, authority, trustAnchors, expected, now,
    unwrapDataKey, archiveID, envelopeExpiresAt, crashHook,
  } = options
  if (!archiveStore || typeof archiveStore.read !== "function") refuse("archive store is required")
  if (!lineageStore || typeof lineageStore.read !== "function") refuse("key lineage store is required")
  if (!authority || typeof authority.sealNewArchive !== "function") refuse("key authority is required")
  if (typeof unwrapDataKey !== "function") refuse("recovery key unwrap capability is required")
  idValue(archiveID, "archiveID")
  integerValue(now, "archive rewrap time", 0)
  const lineageSnapshot = lineageStore.read()
  if (!lineageSnapshot) refuse("key lineage store is empty")
  const lineage = lineageSnapshot.log
  const summary = await verifyKeyLineage(lineage, { trustAnchors, expected, now })
  const deps = { archiveStore, trustAnchors, expected, now, unwrapDataKey, crashHook }
  const existingJournal = archiveStore.readJournal()
  if (existingJournal) {
    if (existingJournal.archiveID !== archiveID) refuse("archive rewrap journal belongs to a different archive")
    if (existingJournal.phase === "published") {
      return completePublishedRewrap(deps, existingJournal, lineage, true)
    }
    return publishStagedRewrap(deps, existingJournal, lineage)
  }
  const active = archiveStore.getActive(archiveID)
  if (!active) refuse("archive is not present in the archive store")
  if (!summary.activeKeyID) refuse("key lineage has no active key for rewrap")
  const activeEntry = summary.chain.find(item => item.keyID === summary.activeKeyID)
  if (active.envelope.keyID === summary.activeKeyID &&
    active.envelope.lineageDigest === activeEntry?.recordDigest) {
    const decrypted = await decryptStoredArchiveRecord({
      record: active, lineage, trustAnchors, expected, now, unwrapDataKey,
    })
    return {
      status: "already-complete", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
      archiveID, revisionNumber: active.revisionNumber, keyID: active.envelope.keyID,
      archiveDigest: active.envelope.archive.sha256, envelopeDigest: custodyDigest(active.envelope),
      plaintextSHA256: bytesDigest(decrypted.plaintext), changed: false, alreadyComplete: true,
    }
  }
  const oldDecrypted = await decryptStoredArchiveRecord({
    record: active, lineage, trustAnchors, expected, now, unwrapDataKey,
  })
  integerValue(envelopeExpiresAt, "archive rewrap envelope expiresAt", 1)
  if (envelopeExpiresAt <= now) refuse("archive rewrap envelope expiry is not after issue")
  let sealed
  try {
    sealed = await authority.sealNewArchive({
      plaintext: oldDecrypted.plaintext, scope: expected, lineage, trustAnchors,
      now, expiresAt: envelopeExpiresAt,
    })
  } catch (error) {
    if (error instanceof CustodyRefusalError) throw error
    refuse("archive rewrap encryption failed")
  }
  const stagedRecord = {
    format: KEY_ENVELOPE_FORMATS.archiveRecord, version: 1, archiveID,
    revisionNumber: active.revisionNumber + 1,
    tenantID: expected.tenantID, workspaceID: expected.workspaceID,
    ledgerScope: expected.ledgerScope, archiveNamespace: expected.archiveNamespace,
    archiveCiphertext: encodeBase64(sealed.archiveCiphertext), envelope: sealed.envelope,
    activatedAt: now,
  }
  validateArchiveRecord(stagedRecord)
  const stagedCheck = await decryptStoredArchiveRecord({
    record: stagedRecord, lineage, trustAnchors, expected, now, unwrapDataKey,
  })
  if (!bytesEqual(stagedCheck.plaintext, oldDecrypted.plaintext)) {
    refuse("staged archive plaintext differs from the active archive")
  }
  if (crashHook) await crashHook("before-stage-write")
  const journal = {
    format: KEY_ENVELOPE_FORMATS.rewrapJournal, version: 1, archiveID, phase: "staged",
    fromRevision: active.revisionNumber, toRevision: active.revisionNumber + 1,
    stagedRecord, updatedAt: now,
  }
  validateRewrapJournal(journal)
  await archiveStore.writeJournal(journal)
  if (crashHook) await crashHook("after-stage-write")
  const result = await publishStagedRewrap(deps, journal, lineage)
  return { ...result, resumed: false }
}

export { fixtureCrash as simulatedFixtureCrash, restoreStoredArchiveRecord }
