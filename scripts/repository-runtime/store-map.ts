import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open as openFile, readFile, rename, rm, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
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

type Association = ObjectiveStoreAssociation
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
type ObjectiveStoreRefusal = Error & { reason: string }
const refused = (reason: string): ObjectiveStoreRefusal =>
  Object.assign(new Error("Objective store unavailable: " + reason), { reason })
const isCode = (error: unknown, code: string) =>
  typeof error === "object" && error !== null && "code" in error && error.code === code

export type ResolvedObjectiveStore = { storeID: string; directory: string; associationSHA256: string }
export type ObjectiveStoreResolver = {
  resolve(identity: unknown, binding: unknown): Promise<ResolvedObjectiveStore>
}

export function storeBinding(receipt: WorkspaceRepositoryReceipt): ObjectiveStoreBinding {
  const binding = parseWorkspaceRepositoryReceipt(receipt)
  return storeBindingSchema.parse({
    bindingID: binding.bindingID, repository: binding.repository, baseBranch: binding.baseBranch,
    workingBranch: binding.workingBranch, baseCommit: binding.baseCommit,
    expectedBaseCommit: binding.expectedBaseCommit ?? null,
  })
}

const mapPath = (controller: string) => join(controller, "store-map.json")
const storesPath = (controller: string) => join(controller, "stores")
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

function checked<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw refused("mapping input is malformed")
  return parsed.data
}

function validatedMap(raw: unknown): StoreMap {
  const map = mapSchema.safeParse(raw)
  if (!map.success) throw refused("mapping is malformed")
  if (entriesDigest(map.data.sequence, map.data.entries) !== map.data.entriesSHA256) throw refused("mapping digest changed")
  validateChain(map.data.entries)
  return map.data
}

async function loadMap(controller: string): Promise<StoreMap | undefined> {
  let text: string
  try { text = await readFile(mapPath(controller), "utf8") }
  catch (error) {
    if (isCode(error, "ENOENT")) return undefined
    throw error
  }
  let raw: unknown
  try { raw = JSON.parse(text) }
  catch { throw refused("mapping is malformed") }
  return validatedMap(raw)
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

function validateChain(entries: Association[]) {
  const byDigest = indexedAssociations(entries)
  for (const entry of entries) checkedPriorLink(entry, byDigest)
  for (const entry of entries) checkedNextLink(entry, byDigest)
}

async function saveMap(controller: string, map: StoreMap) {
  await mkdir(controller, { recursive: true, mode: 0o700 })
  const path = mapPath(controller)
  const temporary = path + ".tmp-" + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(map) + "\n", { flag: "wx", mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

async function withMapLock<T>(controller: string, task: () => Promise<T>): Promise<T> {
  await mkdir(controller, { recursive: true, mode: 0o700 })
  const path = join(controller, "store-map.lock")
  const token = process.pid + " " + randomUUID() + "\n"
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await openFile(path, "wx", 0o600)
      try { await handle.writeFile(token) } finally { await handle.close() }
      break
    } catch (error) {
      if (!isCode(error, "EEXIST") || attempt >= 100) throw refused("mapping is busy")
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try { return await task() } finally {
    // Release only our own lock; a lock replaced by another owner is left alone.
    if (await readFile(path, "utf8").catch(() => undefined) === token) await unlink(path).catch(() => undefined)
  }
}

async function requireDirectory(path: string, reason: string) {
  const info = await lstat(path).catch(() => undefined)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) throw refused(reason)
}

async function requireStore(controller: string, storeID: string) {
  await requireDirectory(storesPath(controller), "store directory is missing")
  const directory = join(storesPath(controller), storeID)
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
  return validatedMap({ schemaVersion: 1, sequence, entries, entriesSHA256: entriesDigest(sequence, entries) })
}

async function confirmSaved(controller: string, next: StoreMap, raced: string) {
  const stored = await loadMap(controller)
  if (!stored || stored.sequence !== next.sequence || stored.entriesSHA256 !== next.entriesSHA256) throw refused(raced)
}

const emptyMap = (): StoreMap => ({
  schemaVersion: 1, sequence: 0, entries: [], entriesSHA256: entriesDigest(0, []),
})

async function createAssociation(controller: string, map: StoreMap, verified: ObjectiveStoreIdentity, bound: ObjectiveStoreBinding) {
  await mkdir(storesPath(controller), { recursive: true, mode: 0o700 })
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
    await saveMap(controller, next)
    persisted = true
    await confirmSaved(controller, next, "association raced")
    return { storeID, associationSHA256: entry.associationSHA256, store }
  } catch (error) {
    await store?.close().catch(() => undefined)
    if (!persisted) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** Provision one association explicitly. An existing association is never overwritten. */
export async function provisionObjectiveStore(controller: string, identity: unknown, binding: unknown) {
  const verified = checked(storeIdentitySchema, identity)
  const bound = checked(storeBindingSchema, binding)
  const key = associationKey(verified, bound)
  return withMapLock(controller, async () => {
    const map = await loadMap(controller) ?? emptyMap()
    if (currentFor(map, key)) throw refused("association already exists")
    if (map.entries.length + 1 > objectiveStoreMapLimit) throw refused("mapping capacity reached")
    return createAssociation(controller, map, verified, bound)
  })
}

/** Portable admission boundary. The verified approval identity and full
 * repository receipt are recorded exactly once before launch. Repeating the
 * same admission returns the existing association without creating a store. */
export async function admitObjectiveStore(controller: string, input: { identity: unknown; repository: unknown }) {
  const verified = checked(storeIdentitySchema, input.identity)
  let receipt: WorkspaceRepositoryReceipt
  try { receipt = parseWorkspaceRepositoryReceipt(input.repository) }
  catch { throw refused("repository binding is malformed") }
  const bound = storeBinding(receipt)
  const key = associationKey(verified, bound)
  return withMapLock(controller, async () => {
    const map = await loadMap(controller) ?? emptyMap()
    const existing = currentFor(map, key)
    if (existing) {
      await requireStore(controller, existing.storeID)
      return { storeID: existing.storeID, associationSHA256: existing.associationSHA256, created: false }
    }
    if (map.entries.length + 1 > objectiveStoreMapLimit) throw refused("mapping capacity reached")
    const created = await createAssociation(controller, map, verified, bound)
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
export async function resolveObjectiveStore(controller: string, identity: unknown, binding: unknown): Promise<ResolvedObjectiveStore> {
  const verified = checked(storeIdentitySchema, identity)
  const bound = checked(storeBindingSchema, binding)
  const map = await loadMap(controller)
  if (!map) throw refused("mapping is absent")
  const entry = currentFor(map, associationKey(verified, bound))
  if (!entry) throw refused("mapping is absent")
  const directory = await requireStore(controller, entry.storeID)
  return { storeID: entry.storeID, directory, associationSHA256: entry.associationSHA256 }
}

/** Local trusted-root resolution used where the controller map and store live in one host process. */
export function localObjectiveStoreResolver(controller: string): ObjectiveStoreResolver {
  return { resolve: (identity, binding) => resolveObjectiveStore(controller, identity, binding) }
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
}) {
  const verified = checked(storeIdentitySchema, input.identity)
  const bound = checked(storeBindingSchema, input.binding)
  const storeID = checked(uuid, input.storeID)
  const authorized = checked(replacementSchema, input.authorization).associationSHA256
  await requireStore(controller, storeID)
  return withMapLock(controller, async () => {
    const map = await loadMap(controller)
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
    await saveMap(controller, next)
    await confirmSaved(controller, next, "replacement raced")
    return { storeID, associationSHA256: entry.associationSHA256, priorAssociationSHA256: prior.associationSHA256 }
  })
}

/** Audit view of the controller mapping. Never used by a reader to select a store. */
export async function readStoreAssociations(controller: string) {
  const map = await loadMap(controller)
  return { sequence: map?.sequence ?? 0, entries: map?.entries ?? [] }
}
