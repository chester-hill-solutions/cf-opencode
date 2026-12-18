// Synthetic file-backed lineage/archive stores, serialized revision CAS and crash-resumable
// rewrap workflow for the #461 key-envelope reference fixture. No production wiring or custody claim.
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, unlinkSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  CustodyRefusalError, exact, idValue, integerValue, literal, refuse,
} from "./custody-floor-schema.mjs"
import {
  KEY_ENVELOPE_FORMATS, KEY_ENVELOPE_SYNTHETIC_LABEL, bytesDigest, custodyDigest,
  decryptStoredArchiveRecord, encodeBase64, restoreStoredArchiveRecord, validateArchiveRecord,
  validateArchiveStore, validateLineageLog, validateRewrapJournal, verifyKeyEnvelope, verifyKeyLineage,
} from "./key-envelope.mjs"

export const KEY_LINEAGE_STORE_FILE = "key-lineage.json"
export const ARCHIVE_STORE_FILE = "archive-store.json"
export const REWRAP_JOURNAL_FILE = "archive-rewrap.json"

const LINEAGE_LOCK_FILE = ".key-lineage.lock"
const ARCHIVE_LOCK_FILE = ".archive-store.lock"
const LOCK_MAX_BYTES = 512
const LOCK_TIMEOUT_MS = 5_000
const MAX_STORE_BYTES = 8 * 1024 * 1024

export class FixtureInterruptionError extends Error {
  constructor(window) {
    super(`Synthetic fixture interrupted at ${window}`)
    this.name = "FixtureInterruptionError"
    this.code = "FIXTURE_INTERRUPTED"
    this.window = window
  }
}

function fixtureCrash(window) { throw new FixtureInterruptionError(window) }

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

/** Open a private file with O_NOFOLLOW and validate the opened inode via fstat before reading. */
function readPrivateText(file, label, maxBytes) {
  let descriptor
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (error?.code === "ENOENT") return null
    refuse(`${label} file is unavailable or unsafe`)
  }
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
      stat.size > maxBytes) refuse(`${label} file is unsafe`)
    try {
      return readFileSync(descriptor, "utf8")
    } catch {
      refuse(`${label} file is malformed`)
    }
  } finally {
    closeSync(descriptor)
  }
}

function readJsonFile(file, label) {
  const text = readPrivateText(file, label, MAX_STORE_BYTES)
  if (text === null) return null
  try { return JSON.parse(text) } catch { refuse(`${label} file is malformed`) }
}

function writeJsonAtomic(root, file, value, label) {
  assertPrivateDirectory(root, label)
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

function lockBody(token) {
  return JSON.stringify({ version: 1, pid: process.pid, token, acquiredAt: Date.now() })
}

function parseLockMetadata(text, label) {
  let parsed
  try { parsed = JSON.parse(text) }
  catch { refuse(`${label} lock is malformed`) }
  exact(parsed, ["version", "pid", "token", "acquiredAt"], `${label} lock`)
  literal(parsed.version, 1, `${label} lock version`)
  integerValue(parsed.pid, `${label} lock pid`, 1)
  idValue(parsed.token, `${label} lock token`)
  integerValue(parsed.acquiredAt, `${label} lock acquiredAt`, 0)
  return parsed
}

function readLockMetadata(lockPath, label) {
  const text = readPrivateText(lockPath, `${label} lock`, LOCK_MAX_BYTES)
  return text === null ? null : parseLockMetadata(text, label)
}

function processIsAlive(pid) {
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true }
  catch (error) { return error?.code === "EPERM" }
}

async function recoverStaleLock(root, lockPath, existing, label) {
  const guardPath = `${lockPath}.recovery`
  try {
    mkdirSync(guardPath, { mode: 0o700 })
    writeFileSync(join(guardPath, "owner.json"), lockBody(randomUUID()), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error?.code === "EEXIST") {
      let owner = null
      try {
        const text = readPrivateText(join(guardPath, "owner.json"), `${label} lock recovery`, LOCK_MAX_BYTES)
        owner = text === null ? null : parseLockMetadata(text, label)
      } catch { owner = null }
      if (owner && !processIsAlive(owner.pid)) {
        rmSync(guardPath, { recursive: true, force: true })
        syncDirectory(root)
      }
      return false
    }
    refuse(`${label} lock recovery guard could not be created`)
  }
  try {
    assertPrivateDirectory(root, label)
    const current = readLockMetadata(lockPath, label)
    if (!current) return true
    if (current.token !== existing.token || current.pid !== existing.pid) return true
    try { unlinkSync(lockPath) }
    catch (error) { if (error?.code !== "ENOENT") refuse(`${label} stale lock could not be removed`) }
    syncDirectory(root)
    return true
  } finally {
    rmSync(guardPath, { recursive: true, force: true })
    syncDirectory(root)
  }
}

async function withFileLock(root, lockName, label, operation) {
  assertPrivateDirectory(root, label)
  const lockPath = join(root, lockName)
  const token = randomUUID()
  const body = lockBody(token)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      writeFileSync(lockPath, body, { flag: "wx", mode: 0o600 })
      break
    } catch (error) {
      if (error?.code !== "EEXIST") refuse(`${label} lock could not be created`)
      const existing = readLockMetadata(lockPath, label)
      if (existing && !processIsAlive(existing.pid)) {
        const recovered = await recoverStaleLock(root, lockPath, existing, label)
        if (recovered) continue
      }
      if (Date.now() > deadline) refuse(`${label} is locked by another operation`)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  try {
    return await operation()
  } finally {
    let current = null
    try { current = readLockMetadata(lockPath, label) } catch { current = null }
    if (current && current.token === token && current.pid === process.pid) {
      try { unlinkSync(lockPath) }
      catch (error) { if (error?.code !== "ENOENT") refuse(`${label} lock could not be released`) }
      syncDirectory(root)
    } else if (current) {
      refuse(`${label} lock ownership was lost`)
    }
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

/** Open the file-backed signed key-lineage log with optimistic CAS and stale-lock recovery. */
export async function openKeyLineageStore(root) {
  assertPrivateDirectory(root, "key lineage store")
  const file = join(root, KEY_LINEAGE_STORE_FILE)

  function readUnlocked() {
    const parsed = readJsonFile(file, "key lineage store")
    if (!parsed) return null
    validateLineageLog(parsed)
    return { log: parsed, digest: custodyDigest(parsed) }
  }

  function read() {
    assertPrivateDirectory(root, "key lineage store")
    return readUnlocked()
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
    return withFileLock(root, LINEAGE_LOCK_FILE, "key lineage store", async () => {
      const current = readUnlocked()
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

  async function withLock(operation) {
    assertPrivateDirectory(root, "key lineage store")
    return withFileLock(root, LINEAGE_LOCK_FILE, "key lineage store", () => operation(Object.freeze({ read: readUnlocked })))
  }

  return { root, file, read, readVerified, commit, withLock }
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

function applyMarkVerified(store, { archiveID, revisionNumber }) {
  const record = [...store.active, ...store.backups].find(item =>
    item.archiveID === archiveID && item.revisionNumber === revisionNumber)
  if (!record) refuse("archive record to verify is absent")
  if (!store.verified.some(item => item.archiveID === archiveID && item.revisionNumber === revisionNumber)) {
    store.verified.push({ archiveID, revisionNumber, archiveDigest: record.envelope.archive.sha256 })
  }
  return store
}

/** Open the file-backed archive store (active records, head, retained backups, verified marks). */
export async function openArchiveStore(root) {
  assertPrivateDirectory(root, "archive store")
  const file = join(root, ARCHIVE_STORE_FILE)
  const journalFile = join(root, REWRAP_JOURNAL_FILE)

  function readUnlocked() {
    const parsed = readJsonFile(file, "archive store")
    if (!parsed) {
      const empty = emptyArchiveStore()
      return { store: empty, digest: custodyDigest(empty), exists: false }
    }
    validateArchiveStore(parsed)
    return { store: parsed, digest: custodyDigest(parsed), exists: true }
  }

  function read() {
    assertPrivateDirectory(root, "archive store")
    return readUnlocked()
  }

  function readJournalUnlocked() {
    const parsed = readJsonFile(journalFile, "archive rewrap journal")
    if (!parsed) return null
    validateRewrapJournal(parsed)
    return parsed
  }

  function readJournal() {
    assertPrivateDirectory(root, "archive store")
    return readJournalUnlocked()
  }

  async function commitUnlocked(options = {}) {
    const { expectedDigest, update } = options
    if (typeof update !== "function") refuse("archive store update is required")
    const current = readUnlocked()
    if (expectedDigest !== undefined && expectedDigest !== current.digest) refuse("stale archive store revision")
    const candidate = normalizeArchiveStore(await update(cloneJson(current.store)))
    validateArchiveStore(candidate)
    const nextDigest = custodyDigest(candidate)
    if (nextDigest === current.digest) {
      return { store: current.store, digest: current.digest, changed: false }
    }
    writeJsonAtomic(root, file, candidate, "archive-store")
    return { store: candidate, digest: nextDigest, changed: true }
  }

  async function commit(options = {}) {
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", () => commitUnlocked(options))
  }

  async function writeJournalUnlocked(journal) {
    validateRewrapJournal(journal)
    writeJsonAtomic(root, journalFile, journal, "archive-rewrap-journal")
    return journal
  }

  async function clearJournalUnlocked() {
    assertPrivateDirectory(root, "archive store")
    rmSync(journalFile, { force: true })
    syncDirectory(root)
    return null
  }

  async function withExclusive(operation) {
    assertPrivateDirectory(root, "archive store")
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", () => operation(Object.freeze({
      read: readUnlocked, readJournal: readJournalUnlocked, commit: commitUnlocked,
      writeJournal: writeJournalUnlocked, clearJournal: clearJournalUnlocked,
    })))
  }

  function getActive(archiveID) {
    idValue(archiveID, "archiveID")
    assertPrivateDirectory(root, "archive store")
    return readUnlocked().store.active.find(record => record.archiveID === archiveID) ?? null
  }

  function getBackup(archiveID, revisionNumber) {
    idValue(archiveID, "archiveID")
    integerValue(revisionNumber, "backup revisionNumber", 1)
    assertPrivateDirectory(root, "archive store")
    return readUnlocked().store.backups.find(record =>
      record.archiveID === archiveID && record.revisionNumber === revisionNumber) ?? null
  }

  function listBackups(archiveID) {
    idValue(archiveID, "archiveID")
    assertPrivateDirectory(root, "archive store")
    return readUnlocked().store.backups.filter(record => record.archiveID === archiveID)
  }

  function listRetainedRecords() {
    assertPrivateDirectory(root, "archive store")
    const { store } = readUnlocked()
    return [...store.active, ...store.backups]
  }

  async function putActive(record, options = {}) {
    validateArchiveRecord(record)
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", async () => {
      if (options?.lineageStore !== undefined) {
        if (!options.trustAnchors || !options.expected || options.now === undefined) {
          refuse("archive write lineage fence is malformed")
        }
        const verifyWrite = async lineageLog => {
          await verifyKeyEnvelope({
            envelope: record.envelope, lineage: lineageLog, trustAnchors: options.trustAnchors,
            expected: options.expected, now: options.now, mode: "write",
          })
        }
        if (typeof options.lineageStore.withLock === "function") {
          await options.lineageStore.withLock(lockedLineage => {
            const snapshot = lockedLineage.read()
            if (!snapshot) refuse("key lineage store is empty")
            return verifyWrite(snapshot.log)
          })
        } else {
          const snapshot = options.lineageStore.read()
          if (!snapshot) refuse("key lineage store is empty")
          await verifyWrite(snapshot.log)
        }
      }
      return commitUnlocked({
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
    })
  }

  async function markVerified(input = {}) {
    const { archiveID, revisionNumber } = input
    idValue(archiveID, "archiveID")
    integerValue(revisionNumber, "verified revisionNumber", 1)
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", () =>
      commitUnlocked({ update: store => applyMarkVerified(store, { archiveID, revisionNumber }) }))
  }

  async function releaseBackup(input = {}) {
    const { archiveID, revisionNumber } = input
    idValue(archiveID, "archiveID")
    integerValue(revisionNumber, "release revisionNumber", 1)
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", () =>
      commitUnlocked({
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
      }))
  }

  async function writeJournal(journal) {
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", () => writeJournalUnlocked(journal))
  }

  async function clearJournal() {
    return withFileLock(root, ARCHIVE_LOCK_FILE, "archive store", () => clearJournalUnlocked())
  }

  return Object.freeze({
    root, file, journalFile, read, commit, getActive, getBackup, listBackups, listRetainedRecords,
    putActive, markVerified, releaseBackup, readJournal, writeJournal, clearJournal, withExclusive,
  })
}

export async function retireKeyLineage(options = {}) {
  const { archiveStore, lineageStore, keyID } = options
  if (!archiveStore || typeof archiveStore.withExclusive !== "function") refuse("archive store is required")
  if (!lineageStore) refuse("key lineage store is required")
  idValue(keyID, "key lineage keyID")
  // Lock order is archive store -> lineage store (shared by rewrap, putActive fence and retire).
  return archiveStore.withExclusive(async locked => {
    const { store } = locked.read()
    if ([...store.active, ...store.backups].some(record => record.envelope.keyID === keyID)) {
      refuse("key lineage cannot be retired while a retained archive or backup references it")
    }
    const rest = { ...options }
    delete rest.archiveStore
    delete rest.lineageStore
    return revokeKeyLineage({ ...rest, store: lineageStore })
  })
}

function rewrapSummary(journal, fromKeyID, plaintext, resumed) {
  return {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    archiveID: journal.archiveID, fromRevision: journal.fromRevision, toRevision: journal.toRevision,
    fromKeyID: fromKeyID ?? null, toKeyID: journal.stagedRecord.envelope.keyID,
    archiveDigest: journal.stagedRecord.envelope.archive.sha256,
    envelopeDigest: custodyDigest(journal.stagedRecord.envelope),
    plaintextSHA256: bytesDigest(plaintext), changed: true, resumed,
  }
}

async function readCurrentLineage(deps) {
  const snapshot = deps.lineageLocked.read()
  if (!snapshot) refuse("key lineage store is empty")
  await verifyKeyLineage(snapshot.log, {
    trustAnchors: deps.trustAnchors, expected: deps.expected, now: deps.now, purpose: "archive-encryption",
  })
  return snapshot.log
}

async function verifyStagedJournal(deps, journal, lineage) {
  const verified = await verifyKeyEnvelope({
    envelope: journal.stagedRecord.envelope, lineage, trustAnchors: deps.trustAnchors,
    expected: deps.expected, now: deps.now, mode: "write",
  })
  if (verified.keyID !== journal.stagedRecord.envelope.keyID ||
    verified.lineageDigest !== journal.lineageDigest ||
    verified.lineageRevision !== journal.lineageRevision) {
    refuse("archive rewrap journal lineage binding differs from active lineage")
  }
  let decrypted
  try {
    decrypted = await decryptStoredArchiveRecord({
      record: journal.stagedRecord, lineage, trustAnchors: deps.trustAnchors,
      expected: deps.expected, now: deps.now, unwrapDataKey: deps.unwrapDataKey,
    })
  } catch (error) {
    if (error instanceof CustodyRefusalError) throw error
    refuse("staged archive failed verification")
  }
  if (bytesDigest(decrypted.plaintext) !== journal.plaintextDigest) {
    refuse("staged archive plaintext differs from the rewrap journal digest")
  }
  return decrypted.plaintext
}

async function completePublishedRewrap(deps, journal, resumed) {
  const lineage = await readCurrentLineage(deps)
  const plaintext = await verifyStagedJournal(deps, journal, lineage)
  const { store } = deps.locked.read()
  const active = store.active.find(record => record.archiveID === journal.archiveID)
  if (!active || active.revisionNumber !== journal.toRevision ||
    custodyDigest(active) !== custodyDigest(journal.stagedRecord)) {
    refuse("archive store state is incompatible with the published rewrap journal")
  }
  await deps.locked.commit({
    update: candidate => applyMarkVerified(candidate, {
      archiveID: journal.archiveID, revisionNumber: journal.toRevision,
    }),
  })
  const backup = store.backups.find(record =>
    record.archiveID === journal.archiveID && record.revisionNumber === journal.fromRevision)
  await deps.locked.clearJournal()
  return rewrapSummary(journal, backup?.envelope.keyID ?? null, plaintext, resumed)
}

async function publishStagedRewrap(deps, journal, resumed) {
  const lineage = await readCurrentLineage(deps)
  const { store } = deps.locked.read()
  const active = store.active.find(record => record.archiveID === journal.archiveID)
  if (active && active.revisionNumber > journal.toRevision) {
    // Reconcile a stale staged journal after the archive store advanced beyond it.
    const current = await decryptStoredArchiveRecord({
      record: active, lineage, trustAnchors: deps.trustAnchors, expected: deps.expected,
      now: deps.now, unwrapDataKey: deps.unwrapDataKey,
    })
    await deps.locked.clearJournal()
    return {
      status: "already-complete", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
      archiveID: journal.archiveID, revisionNumber: active.revisionNumber, keyID: active.envelope.keyID,
      archiveDigest: active.envelope.archive.sha256, envelopeDigest: custodyDigest(active.envelope),
      plaintextSHA256: bytesDigest(current.plaintext), changed: false, alreadyComplete: true,
    }
  }
  // Re-verify staged signature/scope/expiry/revocation/active-write-lineage and decrypt before any write.
  await verifyStagedJournal(deps, journal, lineage)
  const alreadyPublished = Boolean(active && active.revisionNumber === journal.toRevision &&
    custodyDigest(active) === custodyDigest(journal.stagedRecord))
  if (!alreadyPublished) {
    if (!active || active.revisionNumber !== journal.fromRevision) {
      refuse("archive store state is incompatible with the staged rewrap journal")
    }
    if (journal.phase === "published") refuse("archive store state is incompatible with the published rewrap journal")
    if (deps.crashHook) await deps.crashHook("before-publish")
    await deps.locked.commit({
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
  if (journal.phase === "staged") {
    const published = { ...journal, phase: "published", updatedAt: deps.now }
    validateRewrapJournal(published)
    await deps.locked.writeJournal(published)
    if (deps.crashHook) await deps.crashHook("after-publish")
  }
  return completePublishedRewrap(deps, { ...journal, phase: "published" }, resumed)
}

/**
 * Rotate/re-encrypt one archive under the active lineage key. The whole workflow (journal
 * read/check/write, archive commit, verified mark and journal clear) runs under the archive
 * lock then the lineage lock; every staged record is re-verified before any store or journal
 * write. Crash windows: before-stage-write, after-stage-write, before-publish, after-publish.
 */
export async function resumeArchiveRewrap(options = {}) {
  const {
    archiveStore, lineageStore, authority, trustAnchors, expected, now,
    unwrapDataKey, archiveID, envelopeExpiresAt, crashHook,
  } = options
  if (!archiveStore || typeof archiveStore.withExclusive !== "function") refuse("archive store is required")
  if (!lineageStore || typeof lineageStore.withLock !== "function") refuse("key lineage store is required")
  if (!authority || typeof authority.sealNewArchive !== "function") refuse("key authority is required")
  if (typeof unwrapDataKey !== "function") refuse("recovery key unwrap capability is required")
  idValue(archiveID, "archiveID")
  integerValue(now, "archive rewrap time", 0)
  // Lock order: archive store -> lineage store (same order as retireKeyLineage and putActive fence).
  return archiveStore.withExclusive(async locked => lineageStore.withLock(async lineageLocked => {
    const deps = {
      locked, lineageLocked, trustAnchors, expected, now, unwrapDataKey, crashHook,
    }
    const lineageSnapshot = lineageLocked.read()
    if (!lineageSnapshot) refuse("key lineage store is empty")
    const lineage = lineageSnapshot.log
    const summary = await verifyKeyLineage(lineage, {
      trustAnchors, expected, now, purpose: "archive-encryption",
    })
    const existingJournal = locked.readJournal()
    if (existingJournal) {
      if (existingJournal.archiveID !== archiveID) refuse("archive rewrap journal belongs to a different archive")
      if (existingJournal.phase === "published") return completePublishedRewrap(deps, existingJournal, true)
      return publishStagedRewrap(deps, existingJournal, true)
    }
    const { store } = locked.read()
    const active = store.active.find(record => record.archiveID === archiveID)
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
      fromRevision: active.revisionNumber, toRevision: active.revisionNumber + 1, stagedRecord,
      lineageDigest: sealed.envelope.lineageDigest, lineageRevision: sealed.envelope.lineageRevision,
      plaintextDigest: bytesDigest(oldDecrypted.plaintext), updatedAt: now,
    }
    validateRewrapJournal(journal)
    await verifyStagedJournal(deps, journal, lineage)
    await locked.writeJournal(journal)
    if (crashHook) await crashHook("after-stage-write")
    return publishStagedRewrap(deps, journal, false)
  }))
}

export { fixtureCrash as simulatedFixtureCrash, restoreStoredArchiveRecord }
