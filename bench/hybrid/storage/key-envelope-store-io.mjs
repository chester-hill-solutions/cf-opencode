// Private file I/O, atomic JSON writes and owner/PID lock helpers for the #461 fixture stores.
// Local synthetic fixture behavior only; no production wiring or custody claim.
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync,
  rmSync, unlinkSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { exact, idValue, integerValue, literal, refuse } from "./custody-floor-schema.mjs"

const LOCK_MAX_BYTES = 512
const LOCK_TIMEOUT_MS = 5_000
const MAX_STORE_BYTES = 8 * 1024 * 1024

export function assertPrivateDirectory(root, label) {
  if (typeof root !== "string" || root.length === 0) refuse(`${label} directory is required`)
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0) refuse(`${label} directory must be an owned private directory`)
}

export function syncDirectory(path) {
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

export function readJsonFile(file, label) {
  const text = readPrivateText(file, label, MAX_STORE_BYTES)
  if (text === null) return null
  try { return JSON.parse(text) } catch { refuse(`${label} file is malformed`) }
}

export function writeJsonAtomic(root, file, value, label) {
  assertPrivateDirectory(root, label)
  const body = `${JSON.stringify(value)}\n`
  const temporary = join(root, `.store-${process.pid}-${randomUUID()}.tmp`)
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

/** Publish complete lock metadata atomically via fsynced temp file + hard-link EEXIST. */
function tryCreateLockFile(root, lockPath, token, label) {
  const temporary = join(root, `.lock-${process.pid}-${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, lockBody(token), { flag: "wx", mode: 0o600 })
  } catch {
    refuse(`${label} lock temp file could not be created`)
  }
  try {
    const descriptor = openSync(temporary, "r")
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    try {
      linkSync(temporary, lockPath)
      syncDirectory(root)
      return true
    } catch (error) {
      if (error?.code === "EEXIST") return false
      refuse(`${label} lock could not be created`)
    }
  } finally {
    rmSync(temporary, { force: true })
  }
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
  const guardToken = randomUUID()
  if (!tryCreateLockFile(root, guardPath, guardToken, label)) {
    let owner = null
    try { owner = readLockMetadata(guardPath, label) } catch { owner = null }
    if (owner && !processIsAlive(owner.pid)) {
      let current = null
      try { current = readLockMetadata(guardPath, label) } catch { current = null }
      if (current && current.token === owner.token && current.pid === owner.pid) {
        try { unlinkSync(guardPath); syncDirectory(root) } catch { /* retry later */ }
      }
    }
    return false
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
    let current = null
    try { current = readLockMetadata(guardPath, label) } catch { current = null }
    if (current && current.token === guardToken && current.pid === process.pid) {
      try { unlinkSync(guardPath) } catch { /* best effort */ }
      syncDirectory(root)
    }
  }
}

export async function withFileLock(root, lockName, label, operation) {
  assertPrivateDirectory(root, label)
  const lockPath = join(root, lockName)
  const token = randomUUID()
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  // Live PIDs (including a reused stale PID) are treated as held and time out fail-closed.
  for (;;) {
    if (tryCreateLockFile(root, lockPath, token, label)) break
    const existing = readLockMetadata(lockPath, label)
    if (existing && !processIsAlive(existing.pid)) {
      const recovered = await recoverStaleLock(root, lockPath, existing, label)
      if (recovered) continue
    }
    if (Date.now() > deadline) refuse(`${label} is locked by another operation`)
    await new Promise(resolve => setTimeout(resolve, 5))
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
