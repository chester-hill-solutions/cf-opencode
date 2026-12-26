import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, statSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { acquireStateLock } from "./standalone-state-lock"

export const OWNER_LOCK_NAME = "workspace-tools.lock"
export const OWNER_PREFIX = "\u0001standalone-ledger:"
export const OWNER_KEY = OWNER_PREFIX + "owner"
export const OWNER_SCHEMA_VERSION = 1

export interface StandaloneLedgerFence {
  readonly generation: number
  readonly ownerNonce: string
}

export interface StandaloneLedgerOpenOptions {
  /** "unmanaged" is only for synthetic reference fixtures that supply their own controller fence. */
  readonly ownership?: "exclusive" | "unmanaged"
}

export type StandaloneLedgerOwnerRecord = StandaloneLedgerFence & {
  schemaVersion: 1
  previousOwnerDigest: string | null
  allocatedAt: number
}

/** Another process owns the state directory or its owner lock cannot be verified. */
export class StandaloneLedgerOwnedError extends Error {
  readonly code = "STANDALONE_LEDGER_OWNED"

  constructor(message = "Standalone ledger is owned by another process. Inspect the active owner before retrying.", options?: ErrorOptions) {
    super(message, options)
    this.name = "StandaloneLedgerOwnedError"
  }
}

/** A stale owner generation was carried through a current handle. No callback ran. */
export class StandaloneLedgerStaleGenerationError extends Error {
  readonly code = "STANDALONE_LEDGER_STALE_GENERATION"

  constructor(message = "Stale standalone ledger owner generation. Reopen and inspect the original operation before retrying.", options?: ErrorOptions) {
    super(message, options)
    this.name = "StandaloneLedgerStaleGenerationError"
  }
}

/** A transaction's current predicate became false before commit; SQLite rolled it back. */
export class StandaloneLedgerTransactionRetiredError extends Error {
  readonly code = "STANDALONE_LEDGER_TRANSACTION_RETIRED"

  constructor(message = "Standalone transaction owner retired", options?: ErrorOptions) {
    super(message, options)
    this.name = "StandaloneLedgerTransactionRetiredError"
  }
}

export type StateDirectory = {
  path: string
  dev: number
  ino: number
  uid: number
  mode: number
}

export function currentUID(): number {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("Cannot verify standalone ledger ownership on this platform")
  return uid
}

export function isPrivate(mode: number): boolean {
  return (mode & 0o077) === 0
}

export async function verifyStateDirectory(directory: string): Promise<StateDirectory> {
  if (!isAbsolute(directory)) throw new TypeError("Standalone ledger state directory must be absolute")
  const path = resolve(directory)
  const metadata = await lstat(path)
  if (metadata.isSymbolicLink() || !metadata.isDirectory() || metadata.uid !== currentUID() || !isPrivate(metadata.mode)) {
    throw new Error("Standalone ledger state directory must be an owned, private, real directory")
  }
  return { path, dev: metadata.dev, ino: metadata.ino, uid: metadata.uid, mode: metadata.mode }
}

export function verifyOpenedDirectory(fd: number, directory: StateDirectory): void {
  const current = fstatSync(fd)
  if (!current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino ||
      current.uid !== directory.uid || current.uid !== currentUID() ||
      current.mode !== directory.mode || !isPrivate(current.mode)) {
    throw new Error("Standalone ledger state directory identity changed")
  }
}

function malformedOwner(): Error {
  return new Error("Standalone ledger owner record is malformed")
}

function parseOwnerFields(parsed: unknown): Record<string, unknown> {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw malformedOwner()
  return parsed as Record<string, unknown>
}

function validOwnerDigest(value: unknown): boolean {
  return value === null || (typeof value === "string" && /^[0-9a-f]{64}$/.test(value))
}

function validOwnerNonce(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128
}

function validOwnerInteger(value: unknown, minimum: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= minimum
}

function parseOwnerRecord(raw: unknown): StandaloneLedgerOwnerRecord {
  if (typeof raw !== "string") throw malformedOwner()
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw malformedOwner() }
  const value = parseOwnerFields(parsed)
  if (value.schemaVersion !== OWNER_SCHEMA_VERSION) throw new Error("Standalone ledger schema version is unsupported")
  const keys = Object.keys(value).sort().join(",")
  if (keys !== "allocatedAt,generation,ownerNonce,previousOwnerDigest,schemaVersion") throw malformedOwner()
  if (!validOwnerInteger(value.generation, 1) || !validOwnerNonce(value.ownerNonce) ||
      !validOwnerDigest(value.previousOwnerDigest) || !validOwnerInteger(value.allocatedAt, 0)) {
    throw malformedOwner()
  }
  return {
    schemaVersion: OWNER_SCHEMA_VERSION,
    generation: value.generation,
    ownerNonce: value.ownerNonce,
    previousOwnerDigest: value.previousOwnerDigest as string | null,
    allocatedAt: value.allocatedAt,
  }
}

export function readOwnerRow(db: Database): { record: StandaloneLedgerOwnerRecord; raw: string } | undefined {
  const row = db.query("SELECT value FROM kv WHERE key = ? COLLATE BINARY").get(OWNER_KEY) as { value: unknown } | null
  if (!row) return undefined
  if (typeof row.value !== "string") throw new Error("Standalone ledger owner record is malformed")
  return { record: parseOwnerRecord(row.value), raw: row.value }
}

export function normalizeExpectedFence(fence: StandaloneLedgerFence): StandaloneLedgerFence {
  if (!fence || !Number.isSafeInteger(fence.generation) || fence.generation < 1 ||
    typeof fence.ownerNonce !== "string" || fence.ownerNonce.length < 1) {
    throw new TypeError("Standalone ledger fence is invalid")
  }
  return { generation: fence.generation, ownerNonce: fence.ownerNonce }
}

function hasLinuxFlock(): boolean {
  if (process.platform !== "linux") return false
  try { return statSync("/usr/bin/flock").isFile() } catch { return false }
}

function verifyDirectoryIdentity(root: StateDirectory): void {
  const directory = openSync(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { verifyOpenedDirectory(directory, root) } finally { closeSync(directory) }
}

type FileIdentity = { dev: number; ino: number; uid: number; nlink: number; mode: number }
function privateRegularFile(info: FileIdentity, regular: boolean): boolean {
  return regular && info.uid === currentUID() && isPrivate(info.mode) && info.nlink === 1
}
function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid &&
    left.nlink === right.nlink && left.mode === right.mode
}
function verifyLockedDatabasePath(fd: number, databasePath: string): void {
  const held = fstatSync(fd)
  if (!privateRegularFile(held, held.isFile())) {
    throw new Error("Standalone ledger database must be a private, owned, regular file without aliases")
  }
  const pathInfo = lstatSync(databasePath)
  if (pathInfo.isSymbolicLink() || !privateRegularFile(pathInfo, pathInfo.isFile()) ||
    !sameFileIdentity(pathInfo, held)) {
    throw new Error("Standalone ledger database identity changed")
  }
}

function flockDatabase(fd: number): void {
  const result = Bun.spawnSync(["/usr/bin/flock", "-n", "0"], {
    stdin: fd, stdout: "ignore", stderr: "ignore", timeout: 5000,
  })
  if (result.exitCode === 1) throw new Error("Standalone ledger is locked by another process")
  if (!result.success) throw new Error("Cannot lock the standalone ledger. Check Linux flock and the active owner.")
}

function acquireFlockDatabase(root: StateDirectory, databasePath: string, create: boolean): { release(): Promise<void>; createdDatabase: boolean } {
  const fd = create
    ? openSync(databasePath, constants.O_CREAT | constants.O_EXCL | constants.O_RDONLY | constants.O_NOFOLLOW, 0o600)
    : openSync(databasePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (create) chmodSync(databasePath, 0o600)
    verifyLockedDatabasePath(fd, databasePath)
    flockDatabase(fd)
    verifyDirectoryIdentity(root)
    return {
      async release() { closeSync(fd) },
      createdDatabase: create,
    }
  } catch (error) {
    try { closeSync(fd) } catch { /* preserve lock failure */ }
    throw error
  }
}

export async function acquireLedgerLock(root: StateDirectory, databasePath: string, create = false): Promise<{ release(): Promise<void>; createdDatabase: boolean }> {
  try {
    if (hasLinuxFlock()) return acquireFlockDatabase(root, databasePath, create)
    const lock = await acquireStateLock(root.path, OWNER_LOCK_NAME, {
      label: "Standalone ledger",
      removedMessage: "Standalone ledger is owned by another process",
    })
    return { ...lock, createdDatabase: false }
  } catch (error) {
    if (create && (error as { code?: string }).code === "EEXIST") throw error
    throw new StandaloneLedgerOwnedError(undefined, { cause: error })
  }
}

export type LedgerLease = {
  readonly key: string
  readonly previousGeneration: number
  readonly fence: StandaloneLedgerFence
  readonly lock: { release(): Promise<void> }
  refs: number
}

type LeaseSlot = {
  promise: Promise<LedgerLease>
  lease?: LedgerLease
  closing?: Promise<void>
}

const leaseSlots = new Map<string, LeaseSlot>()

type DatabaseValidator = (db: Database) => void

function openLease(root: StateDirectory, databasePath: string, validateDatabase: DatabaseValidator): Promise<LedgerLease> {
  const key = root.dev + ":" + root.ino
  return (async () => {
    const lock = await acquireLedgerLock(root, databasePath)
    let db: Database | undefined
    try {
      db = new Database(databasePath, { create: false, readwrite: true })
      validateDatabase(db)
      const owner = readOwnerRow(db)
      const previousGeneration = owner?.record.generation ?? 0
      if (!Number.isSafeInteger(previousGeneration + 1)) throw new Error("Standalone ledger owner generation exhausted")
      return {
        key,
        previousGeneration,
        fence: Object.freeze({ generation: previousGeneration + 1, ownerNonce: randomUUID() }),
        lock,
        refs: 0,
      } satisfies LedgerLease
    } catch (error) {
      try { await lock.release() } catch { /* preserve open failure */ }
      throw error
    } finally {
      db?.close()
    }
  })()
}

export async function acquireLease(root: StateDirectory, databasePath: string, validateDatabase: DatabaseValidator): Promise<LedgerLease> {
  const key = root.dev + ":" + root.ino
  for (;;) {
    const slot = leaseSlots.get(key)
    if (slot) {
      if (slot.closing) { await slot.closing; continue }
      if (slot.lease) { slot.lease.refs++; return slot.lease }
      const lease = await slot.promise
      if (slot.lease === undefined) { slot.lease = lease; lease.refs = 0 }
      if (slot.lease === lease) { lease.refs++; return lease }
      continue
    }
    const created = {} as LeaseSlot
    created.promise = openLease(root, databasePath, validateDatabase)
    leaseSlots.set(key, created)
    try {
      const lease = await created.promise
      if (created.lease === undefined) { created.lease = lease; lease.refs = 0 }
      lease.refs++
      return lease
    } catch (error) {
      if (leaseSlots.get(key) === created) leaseSlots.delete(key)
      throw error
    }
  }
}

export async function releaseLease(lease: LedgerLease): Promise<void> {
  lease.refs--
  if (lease.refs > 0) return
  const slot = leaseSlots.get(lease.key)
  if (!slot) return
  slot.lease = undefined
  slot.closing = (async () => {
    try { await lease.lock.release() }
    finally { if (leaseSlots.get(lease.key) === slot) leaseSlots.delete(lease.key) }
  })()
  await slot.closing
}

export function ownershipMode(options: StandaloneLedgerOpenOptions): "exclusive" | "unmanaged" {
  const ownership = options.ownership ?? "exclusive"
  if (ownership !== "exclusive" && ownership !== "unmanaged") throw new TypeError("Standalone ledger ownership mode is invalid")
  return ownership
}

export function assertTransactionOwner(db: Database, ownership: "exclusive" | "unmanaged", previousGeneration: number, fence: StandaloneLedgerFence): void {
  if (ownership !== "exclusive") return
  const owner = readOwnerRow(db)
  if (owner === undefined) {
    if (previousGeneration !== 0) throw new StandaloneLedgerStaleGenerationError()
    return
  }
  if (owner.record.generation === previousGeneration) return
  if (owner.record.generation === fence.generation && owner.record.ownerNonce === fence.ownerNonce) return
  throw new StandaloneLedgerStaleGenerationError()
}

export function persistOwnerOnMutation(db: Database, mutated: boolean, ownership: "exclusive" | "unmanaged", fence: StandaloneLedgerFence): void {
  if (!mutated || ownership !== "exclusive") return
  const latest = readOwnerRow(db)
  const currentOwner = latest !== undefined &&
    latest.record.generation === fence.generation && latest.record.ownerNonce === fence.ownerNonce
  if (currentOwner) return
  const record: StandaloneLedgerOwnerRecord = {
    schemaVersion: OWNER_SCHEMA_VERSION,
    generation: fence.generation,
    ownerNonce: fence.ownerNonce,
    previousOwnerDigest: latest === undefined ? null : createHash("sha256").update(latest.raw).digest("hex"),
    allocatedAt: Date.now(),
  }
  db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(OWNER_KEY, JSON.stringify(record))
}
