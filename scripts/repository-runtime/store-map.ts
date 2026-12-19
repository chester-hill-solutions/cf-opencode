import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { constants as fsConstants, type Stats } from "node:fs"
import { lstat, mkdir, open as openFile, rename, rm, unlink } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { openObjectiveStow, verifyObjectiveStoreOwner } from "../../bench/hybrid/storage/objective-stow.mjs"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import { controllerResolveResultSchema } from "./controller-protocol"
import {
  objectiveStoreMapLimit, storeBindingSchema, storeIdentitySchema, storeMapSchema as mapSchema,
  storeReplacementSchema as replacementSchema, storeUUID as uuid, type ObjectiveStoreAssociation,
  type ObjectiveStoreBinding, type ObjectiveStoreIdentity, type ObjectiveStoreMap as StoreMap,
} from "./store-schema"

export { objectiveStoreAssociationSchema, objectiveStoreMapLimit, storeBindingSchema, storeIdentitySchema } from "./store-schema"
export type {
  ObjectiveStoreAssociation, ObjectiveStoreBinding, ObjectiveStoreIdentity, ReplacementAuthorization,
} from "./store-schema"

// The trusted controller owns one durable mapping from the verified
// Conversation/approval identity and repository binding to the retained
// Objective store. The mapping names an opaque controller store; it never
// contains bytes, authority or a caller-supplied path.
//
// Local file trust model: the controller root is an owned private directory.
// Map writes use a serialized atomic temp file, file fsync, rename and
// directory fsync. The map is never read from a symlink or an over-shared
// file. Optional keyed integrity is local host-key HMAC, not remote custody.

type Association = ObjectiveStoreAssociation
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
type ObjectiveStoreRefusal = Error & { reason: string; afterRename?: boolean }
const refused = (reason: string): ObjectiveStoreRefusal =>
  Object.assign(new Error("Objective store unavailable: " + reason), { reason })
const isCode = (error: unknown, code: string) =>
  typeof error === "object" && error !== null && "code" in error && error.code === code
const isRefusal = (error: unknown): error is ObjectiveStoreRefusal =>
  error instanceof Error && "reason" in error && typeof error.reason === "string"

export type ResolvedObjectiveStore = { storeID: string; directory: string; associationSHA256: string }
export type ObjectiveStoreResolver = {
  resolve(identity: unknown, binding: unknown): Promise<ResolvedObjectiveStore>
}

export type StoreMapOptions = {
  /** Optional local HMAC key for map integrity. Never sent on the wire or embedded in the map. */
  integrityKey?: string
  /** Accepted during key rotation until the next map write reseals with the current key. */
  previousIntegrityKey?: string
}

/** Test-only fault-injection seam, matching the standalone ledger hook pattern.
 * Local tests install this module-global hook object and must reset it after
 * each case. Production paths consult an installed hook object but never set
 * hooks from configuration or read environment switches. */
export type StoreMapBarrierHooks = {
  beforeFileSync?: () => void
  beforeRename?: () => void
  beforeDirectorySync?: () => void
  currentUID?: () => number | undefined
}
let testHooks: StoreMapBarrierHooks | undefined
export function setStoreMapBarrierHooksForTests(hooks: StoreMapBarrierHooks | undefined): void {
  testHooks = hooks
}

const STORE_MAP_MAX_BYTES = 512 * 1024
const STORE_MAP_LOCK_MAX_BYTES = 512
const STORE_MAP_LOCK_ATTEMPTS = 250
const STORE_MAP_LOCK_DELAY_MS = 20
const MAP_FILE_NAME = "store-map.json"
const LOCK_FILE_NAME = "store-map.lock"
const INTEGRITY_KEY_PATTERN = /^[A-Za-z0-9_-]{32,256}$/
const INTEGRITY_PURPOSE = "objective-store-map-integrity-v1\0"
const KEY_ID_PURPOSE = "objective-store-map-key-id-v1\0"

export function validStoreMapIntegrityKey(value: unknown): value is string {
  return typeof value === "string" && INTEGRITY_KEY_PATTERN.test(value)
}

type IntegrityKeys = {
  current?: Buffer
  previous?: Buffer
  currentID?: string
  previousID?: string
}

function integrityKeys(options: StoreMapOptions = {}): IntegrityKeys {
  if (options.integrityKey !== undefined && !validStoreMapIntegrityKey(options.integrityKey)) {
    throw new TypeError("Store map integrity key is invalid")
  }
  if (options.previousIntegrityKey !== undefined) {
    if (!validStoreMapIntegrityKey(options.previousIntegrityKey)) {
      throw new TypeError("Store map previous integrity key is invalid")
    }
    if (options.integrityKey === undefined) {
      throw new TypeError("Store map previous integrity key requires a current key")
    }
  }
  if (options.integrityKey === undefined) return {}
  const current = Buffer.from(options.integrityKey, "utf8")
  const previous = options.previousIntegrityKey === undefined ? undefined : Buffer.from(options.previousIntegrityKey, "utf8")
  return {
    current,
    previous,
    currentID: keyID(current),
    previousID: previous === undefined ? undefined : keyID(previous),
  }
}

function keyID(key: Buffer): string {
  return createHash("sha256").update(KEY_ID_PURPOSE).update(key).digest("hex").slice(0, 16)
}

function currentUID(): number {
  const uid = testHooks?.currentUID ? testHooks.currentUID() : process.getuid?.()
  if (uid === undefined || !Number.isSafeInteger(uid)) throw refused("controller root ownership is unsupported")
  return uid
}

function privateMode(mode: number): boolean {
  return (mode & 0o077) === 0
}

function privateRegularFile(info: Stats, maxBytes: number): boolean {
  return info.isFile() && !info.isSymbolicLink() && info.uid === currentUID() &&
    privateMode(info.mode) && info.nlink === 1 && info.size <= maxBytes
}

function controllerPath(controller: string): string {
  if (typeof controller !== "string" || controller.length === 0 || controller.length > 4096 ||
    controller.includes("\0") || !isAbsolute(controller) || controller.split(/[\\/]/).includes("..")) {
    throw refused("controller root is unsafe")
  }
  return resolve(controller)
}

type RootIdentity = { path: string; dev: number; ino: number; uid: number; mode: number }

async function readRoot(path: string): Promise<RootIdentity | undefined> {
  const info = await lstat(path).catch(error => {
    if (isCode(error, "ENOENT")) return undefined
    throw refused("controller root is unsafe")
  })
  if (!info) return undefined
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== currentUID() || !privateMode(info.mode)) {
    throw refused("controller root is unsafe")
  }
  return { path, dev: info.dev, ino: info.ino, uid: info.uid, mode: info.mode }
}

async function inspectRoot(controller: string): Promise<RootIdentity | undefined> {
  return readRoot(controllerPath(controller))
}

async function ensureRoot(controller: string): Promise<RootIdentity> {
  const path = controllerPath(controller)
  let root = await readRoot(path)
  if (root) return root
  try { await mkdir(path, { recursive: true, mode: 0o700 }) }
  catch { throw refused("controller root is unsafe") }
  root = await readRoot(path)
  if (!root) throw refused("controller root is unsafe")
  return root
}

async function syncDirectory(root: RootIdentity): Promise<void> {
  testHooks?.beforeDirectorySync?.()
  const handle = await openFile(root.path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isDirectory() || info.dev !== root.dev || info.ino !== root.ino ||
      info.uid !== root.uid || info.mode !== root.mode || !privateMode(info.mode)) {
      throw refused("controller root changed")
    }
    await handle.sync()
  } finally { await handle.close().catch(() => undefined) }
}

async function readPrivateMap(path: string): Promise<Buffer | undefined> {
  let handle: Awaited<ReturnType<typeof openFile>>
  try { handle = await openFile(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW) }
  catch (error) {
    if (isCode(error, "ENOENT")) return undefined
    throw refused("mapping file is unsafe")
  }
  try {
    const info = await handle.stat()
    if (!privateRegularFile(info, STORE_MAP_MAX_BYTES)) throw refused("mapping file is unsafe")
    const bytes = await handle.readFile()
    if (bytes.byteLength > STORE_MAP_MAX_BYTES) throw refused("mapping file is unsafe")
    return bytes
  } finally { await handle.close().catch(() => undefined) }
}

function decodeMap(bytes: Buffer): unknown {
  let text: string
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes) }
  catch { throw refused("mapping is malformed") }
  try { return JSON.parse(text) }
  catch { throw refused("mapping is malformed") }
}

export function storeBinding(receipt: WorkspaceRepositoryReceipt): ObjectiveStoreBinding {
  const binding = parseWorkspaceRepositoryReceipt(receipt)
  return storeBindingSchema.parse({
    bindingID: binding.bindingID, repository: binding.repository, baseBranch: binding.baseBranch,
    workingBranch: binding.workingBranch, baseCommit: binding.baseCommit,
    expectedBaseCommit: binding.expectedBaseCommit ?? null,
  })
}

const storesPath = (controller: string) => join(resolve(controller), "stores")
// Digests are taken over explicit field order so a parsed record hashes the
// same as the record that was written.
const orderedIdentity = (identity: ObjectiveStoreIdentity): ObjectiveStoreIdentity => ({
  key: identity.key, tenantID: identity.tenantID, agentID: identity.agentID,
  ownerHash: identity.ownerHash, objectiveID: identity.objectiveID,
  turnID: identity.turnID, approvalSHA256: identity.approvalSHA256,
})
const orderedBinding = (binding: ObjectiveStoreBinding): ObjectiveStoreBinding => ({
  bindingID: binding.bindingID, repository: binding.repository, baseBranch: binding.baseBranch,
  workingBranch: binding.workingBranch, baseCommit: binding.baseCommit,
  expectedBaseCommit: binding.expectedBaseCommit,
})
const orderedEntry = (entry: Association): Association => ({
  state: entry.state, identity: orderedIdentity(entry.identity), binding: orderedBinding(entry.binding),
  storeID: entry.storeID, recordedAt: entry.recordedAt, associationSHA256: entry.associationSHA256,
  replaces: entry.replaces, replacedBy: entry.replacedBy,
})
const associationDigest = (entry: Omit<Association, "state" | "associationSHA256" | "replacedBy">) =>
  digest(["objective-store-association-v1", orderedIdentity(entry.identity), orderedBinding(entry.binding),
    entry.storeID, entry.recordedAt, entry.replaces])
const entriesDigest = (sequence: number, entries: Association[]) =>
  digest(["objective-store-map-v1", sequence, entries.map(orderedEntry)])
const associationKey = (identity: ObjectiveStoreIdentity, binding: ObjectiveStoreBinding) =>
  digest(["objective-store-key-v1", orderedIdentity(identity), orderedBinding(binding)])

const canonicalPayload = (map: StoreMap) => ({
  schemaVersion: map.schemaVersion,
  sequence: map.sequence,
  entries: map.entries.map(orderedEntry),
  entriesSHA256: map.entriesSHA256,
})
const canonicalPayloadString = (map: StoreMap) => JSON.stringify(canonicalPayload(map))
function canonicalMapBytes(map: StoreMap): Buffer {
  const integrity = map.integrity
  const body = {
    ...canonicalPayload(map),
    ...(integrity ? { integrity: { algorithm: integrity.algorithm, keyID: integrity.keyID, mac: integrity.mac } } : {}),
  }
  return Buffer.from(JSON.stringify(body) + "\n", "utf8")
}

function checked<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw refused("mapping input is malformed")
  return parsed.data
}

function validatedStructure(raw: unknown): StoreMap {
  const map = mapSchema.safeParse(raw)
  if (!map.success) throw refused("mapping is malformed")
  if (entriesDigest(map.data.sequence, map.data.entries) !== map.data.entriesSHA256) throw refused("mapping digest changed")
  validateChain(map.data.entries)
  return map.data
}

function mapIntegrityMac(key: Buffer, map: StoreMap): string {
  return createHmac("sha256", key).update(INTEGRITY_PURPOSE).update(canonicalPayloadString(map)).digest("hex")
}

function matchesMac(key: Buffer, map: StoreMap, macHex: string): boolean {
  const expected = Buffer.from(mapIntegrityMac(key, map), "hex")
  const actual = Buffer.from(macHex, "hex")
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function integrityCandidates(keys: IntegrityKeys) {
  const candidates = [{ key: keys.current as Buffer, id: keys.currentID ?? "" }]
  if (keys.previous) candidates.push({ key: keys.previous, id: keys.previousID ?? "" })
  return candidates
}

function verifyMapIntegrity(map: StoreMap, keys: IntegrityKeys): void {
  const integrity = map.integrity
  if (!keys.current) {
    if (integrity) throw refused("mapping requires integrity key")
    return
  }
  if (!integrity) throw refused("mapping integrity is missing")
  const candidates = integrityCandidates(keys)
  if (!candidates.some(entry => entry.id === integrity.keyID)) throw refused("mapping integrity key does not match")
  if (!candidates.some(entry => entry.id === integrity.keyID && matchesMac(entry.key, map, integrity.mac))) {
    throw refused("mapping integrity is invalid")
  }
}

function sealedMap(map: StoreMap, keys: IntegrityKeys): StoreMap {
  const payload = canonicalPayload(map)
  if (!keys.current) return validatedStructure(payload)
  const mac = createHmac("sha256", keys.current).update(INTEGRITY_PURPOSE)
    .update(JSON.stringify(payload)).digest("hex")
  return validatedStructure({
    ...payload,
    integrity: { algorithm: "hmac-sha256-v1", keyID: keys.currentID ?? "", mac },
  })
}

async function loadMap(controller: string, keys: IntegrityKeys): Promise<StoreMap | undefined> {
  const root = await inspectRoot(controller)
  if (!root) return undefined
  const bytes = await readPrivateMap(join(root.path, MAP_FILE_NAME))
  if (bytes === undefined) return undefined
  const map = validatedStructure(decodeMap(bytes))
  verifyMapIntegrity(map, keys)
  return map
}

// Every association keeps its own digest, and a replacement links the prior
// association to its successor. Editing, duplicating or re-linking an entry
// without rewriting the controller record fails closed.
function indexedAssociations(entries: Association[]) {
  const byDigest = new Map<string, Association>()
  for (const entry of entries) {
    if (byDigest.has(entry.associationSHA256)) throw refused("mapping is ambiguous")
    if (entry.associationSHA256 !== associationDigest(entry)) throw refused("mapping digest changed")
    if ((entry.state === "replaced") !== (entry.replacedBy !== null)) throw refused("mapping is malformed")
    byDigest.set(entry.associationSHA256, entry)
  }
  return byDigest
}

function checkedPriorLink(entry: Association, byDigest: Map<string, Association>) {
  if (entry.replaces === null) return
  const prior = byDigest.get(entry.replaces)
  if (!prior || prior.state !== "replaced" || prior.replacedBy !== entry.associationSHA256) throw refused("mapping is malformed")
  if (associationKey(prior.identity, prior.binding) !== associationKey(entry.identity, entry.binding)) throw refused("mapping is malformed")
}

function checkedNextLink(entry: Association, byDigest: Map<string, Association>) {
  if (entry.replacedBy === null) return
  const next = byDigest.get(entry.replacedBy)
  if (!next || next.replaces !== entry.associationSHA256) throw refused("mapping is malformed")
}

function validateAcyclicChains(entries: Association[]) {
  const byDigest = new Map(entries.map(entry => [entry.associationSHA256, entry]))
  const visited = new Set<string>()
  for (const entry of entries) {
    if (entry.replaces !== null) continue
    let current: Association | undefined = entry
    while (current) {
      if (visited.has(current.associationSHA256)) throw refused("mapping is malformed")
      visited.add(current.associationSHA256)
      current = current.replacedBy === null ? undefined : byDigest.get(current.replacedBy)
    }
  }
  if (visited.size !== entries.length) throw refused("mapping is malformed")
}

function validateChain(entries: Association[]) {
  validateAcyclicChains(entries)
  const byDigest = indexedAssociations(entries)
  const storeIDs = new Set<string>()
  const currentKeys = new Set<string>()
  for (const entry of entries) {
    if (storeIDs.has(entry.storeID)) throw refused("mapping is malformed")
    storeIDs.add(entry.storeID)
    if (entry.state === "current") {
      const key = associationKey(entry.identity, entry.binding)
      if (currentKeys.has(key)) throw refused("mapping is ambiguous")
      currentKeys.add(key)
    }
  }
  for (const entry of entries) checkedPriorLink(entry, byDigest)
  for (const entry of entries) checkedNextLink(entry, byDigest)
}

async function writeTempMapFile(temporary: string, bytes: Buffer): Promise<void> {
  const handle = await openFile(temporary,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  try {
    const info = await handle.stat()
    if (!privateRegularFile(info, STORE_MAP_MAX_BYTES)) throw refused("mapping file is unsafe")
    await handle.writeFile(bytes)
    testHooks?.beforeFileSync?.()
    await handle.sync()
  } finally { await handle.close().catch(() => undefined) }
}

async function saveMap(controller: string, map: StoreMap, keys: IntegrityKeys): Promise<void> {
  const root = await ensureRoot(controller)
  const bytes = canonicalMapBytes(sealedMap(map, keys))
  if (bytes.byteLength > STORE_MAP_MAX_BYTES) throw refused("mapping exceeds size limit")
  const path = join(root.path, MAP_FILE_NAME)
  const temporary = join(root.path, ".store-map-" + process.pid + "-" + randomUUID() + ".tmp")
  let renamed = false
  try {
    await writeTempMapFile(temporary, bytes)
    testHooks?.beforeRename?.()
    await rename(temporary, path)
    renamed = true
    await syncDirectory(root)
  } catch (error) {
    if (!renamed) await unlink(temporary).catch(() => undefined)
    if (renamed) {
      const reason = isRefusal(error) ? error.reason : "mapping durability is uncertain"
      throw Object.assign(refused(reason), { afterRename: true })
    }
    if (isRefusal(error)) throw error
    throw refused("mapping could not be persisted")
  }
}

async function releaseMapLock(root: RootIdentity, path: string, token: string): Promise<void> {
  let observed: string | undefined
  let handle: Awaited<ReturnType<typeof openFile>> | undefined
  try {
    handle = await openFile(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!privateRegularFile(info, STORE_MAP_LOCK_MAX_BYTES)) return
    observed = await handle.readFile("utf8")
  } catch { return } finally { await handle?.close().catch(() => undefined) }
  if (observed !== token) return
  await unlink(path).catch(() => undefined)
  await syncDirectory(root).catch(() => undefined)
}

async function tryPublishMapLock(path: string, token: string): Promise<"acquired" | "exists"> {
  let handle: Awaited<ReturnType<typeof openFile>>
  try {
    handle = await openFile(path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if (isCode(error, "EEXIST")) return "exists"
    throw refused("mapping is busy")
  }
  try {
    const info = await handle.stat()
    if (!privateRegularFile(info, STORE_MAP_LOCK_MAX_BYTES)) throw refused("mapping is busy")
    await handle.writeFile(token)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(path).catch(() => undefined)
    if (isRefusal(error)) throw error
    throw refused("mapping is busy")
  }
  await handle.close().catch(() => undefined)
  return "acquired"
}

async function openMapLock(path: string, token: string): Promise<void> {
  for (let attempt = 0; attempt < STORE_MAP_LOCK_ATTEMPTS; attempt++) {
    if (await tryPublishMapLock(path, token) === "acquired") return
    const existing = await lstat(path).catch(() => undefined)
    if (!existing) continue
    if (!privateRegularFile(existing, STORE_MAP_LOCK_MAX_BYTES)) throw refused("mapping is busy")
    if (attempt === STORE_MAP_LOCK_ATTEMPTS - 1) break
    await new Promise(resolveDelay => setTimeout(resolveDelay, STORE_MAP_LOCK_DELAY_MS))
  }
  throw refused("mapping is busy")
}

async function withMapLock<T>(controller: string, task: () => Promise<T>): Promise<T> {
  const root = await ensureRoot(controller)
  const path = join(root.path, LOCK_FILE_NAME)
  const token = process.pid + " " + randomUUID() + "\n"
  await openMapLock(path, token)
  try { return await task() } finally { await releaseMapLock(root, path, token) }
}

async function requireDirectory(path: string, reason: string) {
  const info = await lstat(path).catch(() => undefined)
  if (!info || info.isSymbolicLink() || !info.isDirectory() || info.uid !== currentUID() || !privateMode(info.mode)) {
    throw refused(reason)
  }
}

async function requireStore(controller: string, storeID: string) {
  const root = await inspectRoot(controller)
  if (!root) throw refused("store directory is missing")
  const stores = join(root.path, "stores")
  await requireDirectory(stores, "store directory is missing")
  const directory = join(stores, storeID)
  await requireDirectory(directory, "store is missing")
  await verifyObjectiveStoreOwner(directory, storeID).catch(() => { throw refused("store owner does not match") })
  return directory
}

function currentFor(map: StoreMap, key: string) {
  const matches = map.entries.filter(entry => entry.state === "current" && associationKey(entry.identity, entry.binding) === key)
  if (matches.length > 1) throw refused("mapping is ambiguous")
  return matches[0]
}

function nextMap(map: StoreMap, entries: Association[]): StoreMap {
  if (entries.length > objectiveStoreMapLimit) throw refused("mapping capacity reached")
  const sequence = map.sequence + 1
  return validatedStructure({ schemaVersion: 1, sequence, entries, entriesSHA256: entriesDigest(sequence, entries) })
}

async function confirmSaved(controller: string, next: StoreMap, raced: string, keys: IntegrityKeys) {
  const stored = await loadMap(controller, keys)
  if (!stored || stored.sequence !== next.sequence || stored.entriesSHA256 !== next.entriesSHA256) throw refused(raced)
}

const emptyMap = (): StoreMap => ({
  schemaVersion: 1, sequence: 0, entries: [], entriesSHA256: entriesDigest(0, []),
})

type CreateAssociationInput = {
  map: StoreMap
  verified: ObjectiveStoreIdentity
  bound: ObjectiveStoreBinding
  keys: IntegrityKeys
}

async function createAssociation(controller: string, input: CreateAssociationInput) {
  const { map, verified, bound, keys } = input
  await mkdir(storesPath(controller), { recursive: true, mode: 0o700 })
  await requireDirectory(storesPath(controller), "store directory is missing")
  const storeID = randomUUID()
  const directory = join(storesPath(controller), storeID)
  await mkdir(directory, { mode: 0o700 })
  let persisted = false
  let store: Awaited<ReturnType<typeof openObjectiveStow>> | undefined
  try {
    store = await openObjectiveStow(directory, storeID)
    const recordedAt = Date.now()
    const recorded = { identity: verified, binding: bound, storeID, recordedAt, replaces: null }
    const entry: Association = { ...recorded, state: "current", associationSHA256: associationDigest(recorded), replacedBy: null }
    const next = nextMap(map, [...map.entries, entry])
    await saveMap(controller, next, keys)
    persisted = true
    await confirmSaved(controller, next, "association raced", keys)
    return { storeID, associationSHA256: entry.associationSHA256, store }
  } catch (error) {
    await store?.close().catch(() => undefined)
    const afterRename = isRefusal(error) && error.afterRename === true
    if (!persisted && !afterRename) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** Provision one association explicitly. An existing association is never overwritten. */
export async function provisionObjectiveStore(
  controller: string, identity: unknown, binding: unknown, options: StoreMapOptions = {},
) {
  const keys = integrityKeys(options)
  const verified = checked(storeIdentitySchema, identity)
  const bound = checked(storeBindingSchema, binding)
  const key = associationKey(verified, bound)
  return withMapLock(controller, async () => {
    const map = await loadMap(controller, keys) ?? emptyMap()
    if (currentFor(map, key)) throw refused("association already exists")
    if (map.entries.length + 1 > objectiveStoreMapLimit) throw refused("mapping capacity reached")
    return createAssociation(controller, { map, verified, bound, keys })
  })
}

/** Portable admission boundary. The verified approval identity and full
 * repository receipt are recorded exactly once before launch. Repeating the
 * same admission returns the existing association without creating a store. */
export async function admitObjectiveStore(
  controller: string, input: { identity: unknown; repository: unknown }, options: StoreMapOptions = {},
) {
  const keys = integrityKeys(options)
  const verified = checked(storeIdentitySchema, input.identity)
  let receipt: WorkspaceRepositoryReceipt
  try { receipt = parseWorkspaceRepositoryReceipt(input.repository) }
  catch { throw refused("repository binding is malformed") }
  const bound = storeBinding(receipt)
  const key = associationKey(verified, bound)
  return withMapLock(controller, async () => {
    const map = await loadMap(controller, keys) ?? emptyMap()
    const existing = currentFor(map, key)
    if (existing) {
      await requireStore(controller, existing.storeID)
      return { storeID: existing.storeID, associationSHA256: existing.associationSHA256, created: false }
    }
    if (map.entries.length + 1 > objectiveStoreMapLimit) throw refused("mapping capacity reached")
    const created = await createAssociation(controller, { map, verified, bound, keys })
    await created.store.close()
    return { storeID: created.storeID, associationSHA256: created.associationSHA256, created: true }
  })
}

/** Locate only an opaque controller store ID beneath the trusted stores root. Never reads the map. */
export async function resolveObjectiveStoreDirectory(controller: string, storeID: unknown) {
  const id = checked(uuid, storeID)
  const directory = await requireStore(controller, id)
  return { storeID: id, directory }
}

/** Resolve only from the verified identity and repository binding. Never scan. */
export async function resolveObjectiveStore(
  controller: string, identity: unknown, binding: unknown, options: StoreMapOptions = {},
): Promise<ResolvedObjectiveStore> {
  const keys = integrityKeys(options)
  const verified = checked(storeIdentitySchema, identity)
  const bound = checked(storeBindingSchema, binding)
  const map = await loadMap(controller, keys)
  if (!map) throw refused("mapping is absent")
  const entry = currentFor(map, associationKey(verified, bound))
  if (!entry) throw refused("mapping is absent")
  const directory = await requireStore(controller, entry.storeID)
  return { storeID: entry.storeID, directory, associationSHA256: entry.associationSHA256 }
}

/** Local trusted-root resolution used where the controller map and store live in one host process. */
export function localObjectiveStoreResolver(controller: string, options: StoreMapOptions = {}): ObjectiveStoreResolver {
  return { resolve: (identity, binding) => resolveObjectiveStore(controller, identity, binding, options) }
}

/** Resolve through the authenticated loopback controller client, then open only the
 * returned opaque store ID beneath the configured trusted stores root. The service
 * never supplies a path, caller paths are not accepted, and the map is not read here. */
export function authenticatedObjectiveStoreResolver(
  controller: string,
  client: { resolve(input: { identity: unknown; binding: unknown }): Promise<unknown> },
): ObjectiveStoreResolver {
  return {
    async resolve(identity, binding) {
      const verified = checked(storeIdentitySchema, identity)
      const bound = checked(storeBindingSchema, binding)
      const response = await client.resolve({ identity: verified, binding: bound })
      const parsed = controllerResolveResultSchema.safeParse(response)
      if (!parsed.success) throw refused("resolution response is malformed")
      const { storeID, directory } = await resolveObjectiveStoreDirectory(controller, parsed.data.storeID)
      return { storeID, directory, associationSHA256: parsed.data.associationSHA256 }
    },
  }
}

/** Replace the current association with explicit authorization. The prior association stays for audit. */
export async function replaceObjectiveStore(controller: string, input: {
  identity: unknown; binding: unknown; storeID: unknown; authorization: unknown
}, options: StoreMapOptions = {}) {
  const keys = integrityKeys(options)
  const verified = checked(storeIdentitySchema, input.identity)
  const bound = checked(storeBindingSchema, input.binding)
  const storeID = checked(uuid, input.storeID)
  const authorized = checked(replacementSchema, input.authorization).associationSHA256
  await requireStore(controller, storeID)
  return withMapLock(controller, async () => {
    const map = await loadMap(controller, keys)
    if (!map) throw refused("mapping is absent")
    const key = associationKey(verified, bound)
    const current = currentFor(map, key)
    if (!current) throw refused("mapping is absent")
    if (current.associationSHA256 !== authorized) throw refused("replacement is not authorized")
    if (current.storeID === storeID) throw refused("replacement repeats the current store")
    if (map.entries.some(entry => entry.storeID === storeID)) throw refused("store already belongs to another association")
    const recordedAt = Date.now()
    const recorded = { identity: verified, binding: bound, storeID, recordedAt, replaces: current.associationSHA256 }
    const entry: Association = { ...recorded, state: "current", associationSHA256: associationDigest(recorded), replacedBy: null }
    const prior: Association = { ...current, state: "replaced", replacedBy: entry.associationSHA256 }
    const entries = map.entries.map(row => row.associationSHA256 === current.associationSHA256 ? prior : row).concat(entry)
    const next = nextMap(map, entries)
    await saveMap(controller, next, keys)
    await confirmSaved(controller, next, "replacement raced", keys)
    return { storeID, associationSHA256: entry.associationSHA256, priorAssociationSHA256: prior.associationSHA256 }
  })
}

/** Audit view of the controller mapping. Never used by a reader to select a store. */
export async function readStoreAssociations(controller: string, options: StoreMapOptions = {}) {
  const keys = integrityKeys(options)
  const map = await loadMap(controller, keys)
  return { sequence: map?.sequence ?? 0, entries: map?.entries ?? [] }
}
