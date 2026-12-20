import { createHash } from "node:crypto"
import { conversationJobDescriptor, type ConversationJobKind } from "../src/conversation/job-descriptors"
import {
  isSupportedSessionJobKind, sessionJobPolicies, type SupportedSessionJobKind,
} from "../src/conversation/job-policies"
import { decideWakeFence } from "../src/conversation/dispatcher"
import type { StandaloneLedgerFence } from "./standalone-ledger-owner"
import { openStandaloneWorkspaceLedger } from "./standalone-workspace-ledger"

type WakeIndexKind = SupportedSessionJobKind | "checkpoint:retry"
const WAKE_INDEX_PREFIX = "wakeIndex:"
export const STANDALONE_WAKE_INDEX_MAX_ENTRIES = 256
export const STANDALONE_WAKE_TOKEN_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export const WAKE_INDEX_TRANSACTION = Symbol("standalone-wake-index-transaction")

export class StandaloneWakeIndexOverflowError extends Error {
  readonly code = "STANDALONE_WAKE_INDEX_OVERFLOW"

  constructor(message = "Standalone wake index is at capacity. Drain or reconcile due keys before scheduling more.") {
    super(message)
    this.name = "StandaloneWakeIndexOverflowError"
  }
}

export interface StandaloneWakeIndexEntry {
  readonly version: 1
  readonly conversationHash: string
  readonly kind: WakeIndexKind
  readonly token: string
  readonly time: number
  readonly generation: number
  readonly ownerNonce: string
}

export interface StandaloneWakeIndexWriter {
  write(input: { kind: ConversationJobKind; token: string; time: number }): Promise<void>
  remove(kind: ConversationJobKind, token: string): Promise<boolean>
}

export interface WakeIndexAware {
  [WAKE_INDEX_TRANSACTION]?: StandaloneWakeIndexWriter
}

type IndexTransaction = {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

export function conversationScopeHash(scopeID: string): string {
  return createHash("sha256").update(scopeID).digest("hex")
}

export function conversationKeyPrefix(hash: string): string {
  return "conversation:" + hash + ":"
}

export function validStandaloneWakeToken(value: unknown): value is string {
  return typeof value === "string" && STANDALONE_WAKE_TOKEN_PATTERN.test(value)
}

function wakeIndexKey(hash: string, kind: ConversationJobKind): string {
  return WAKE_INDEX_PREFIX + hash + ":" + kind
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function validHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

function parseWakeIndexKey(key: string): { hash: string; kind: WakeIndexKind } {
  const rest = key.startsWith(WAKE_INDEX_PREFIX) ? key.slice(WAKE_INDEX_PREFIX.length) : ""
  const hash = rest.slice(0, 64)
  const kind = rest.slice(65)
  if (rest.charAt(64) !== ":" || !validHash(hash) || !Object.hasOwn(sessionJobPolicies, kind)) {
    throw new Error("Invalid standalone wake index key")
  }
  const jobKind = kind as ConversationJobKind
  if (!isSupportedSessionJobKind(jobKind) && jobKind !== "checkpoint:retry") throw new Error("Unsupported standalone wake index kind")
  return { hash, kind: jobKind }
}

function validOwnerFenceFields(generation: unknown, ownerNonce: unknown): boolean {
  if (!Number.isSafeInteger(generation) || (generation as number) < 1) return false
  return typeof ownerNonce === "string" && ownerNonce.length >= 1 && ownerNonce.length <= 128
}

function entryRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid standalone wake index entry")
  const value = raw as Record<string, unknown>
  if (Object.keys(value).sort().join(",") !== "conversationHash,generation,kind,ownerNonce,time,token,version") {
    throw new Error("Invalid standalone wake index entry")
  }
  return value
}

function validEntryIdentity(value: Record<string, unknown>, hash: string, kind: WakeIndexKind): boolean {
  return value.version === 1 && value.conversationHash === hash && value.kind === kind &&
    validStandaloneWakeToken(value.token) && validTime(value.time)
}

function parseWakeIndexEntry(key: string, raw: unknown): StandaloneWakeIndexEntry {
  const value = entryRecord(raw)
  const { hash, kind } = parseWakeIndexKey(key)
  if (!validEntryIdentity(value, hash, kind) || !validOwnerFenceFields(value.generation, value.ownerNonce)) {
    throw new Error("Invalid standalone wake index entry")
  }
  return {
    version: 1, conversationHash: hash, kind, token: value.token as string, time: value.time as number,
    generation: value.generation as number, ownerNonce: value.ownerNonce as string,
  }
}

function indexEntry(input: {
  fence: StandaloneLedgerFence; hash: string; kind: WakeIndexKind; token: string; time: number
}): StandaloneWakeIndexEntry {
  return {
    version: 1, conversationHash: input.hash, kind: input.kind, token: input.token, time: input.time,
    generation: input.fence.generation, ownerNonce: input.fence.ownerNonce,
  }
}

export function createWakeIndexWriter(transaction: IndexTransaction, hash: string, fence: StandaloneLedgerFence): StandaloneWakeIndexWriter {
  return {
    async write({ kind, token, time }) {
      if (!isSupportedSessionJobKind(kind) && kind !== "checkpoint:retry") throw new Error("Unsupported standalone wake index kind")
      const key = wakeIndexKey(hash, kind)
      const existing = await transaction.get<unknown>(key)
      if (existing === undefined) {
        const rows = await transaction.list<unknown>({ prefix: WAKE_INDEX_PREFIX, limit: STANDALONE_WAKE_INDEX_MAX_ENTRIES + 1 })
        if (rows.size >= STANDALONE_WAKE_INDEX_MAX_ENTRIES) throw new StandaloneWakeIndexOverflowError()
      }
      await transaction.put(key, indexEntry({ fence, hash, kind, token, time }))
    },
    async remove(kind, token) {
      const key = wakeIndexKey(hash, kind)
      const existing = await transaction.get<unknown>(key)
      if (existing === undefined) return false
      const entry = parseWakeIndexEntry(key, existing)
      if (entry.token !== token) return false
      return transaction.delete(key)
    },
  }
}

export interface StandaloneWakeIndexScan {
  readonly entries: readonly StandaloneWakeIndexEntry[]
  readonly due: readonly StandaloneWakeIndexEntry[]
  readonly removed: number
  readonly refreshed: number
}

export interface WakeIndexScanOptions {
  readonly stateDirectory: string
  readonly authorizedConversationKeys?: readonly string[]
  readonly now?: number
}

function missingLedger(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

export function validCheckpointPayload(payload: unknown, time: number): payload is { claimID: string; epoch: number; dueAt: number } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const value = payload as Record<string, unknown>
  return Object.keys(value).sort().join(",") === "claimID,dueAt,epoch" &&
    Number.isSafeInteger(value.epoch) && (value.epoch as number) > 0 &&
    validStandaloneWakeToken(value.claimID) &&
    value.dueAt === time
}

function wakeMatchesEntry(wake: Record<string, unknown>, entry: StandaloneWakeIndexEntry): boolean {
  return wake.version === 1 && wake.kind === entry.kind && wake.fn === conversationJobDescriptor(entry.kind).fn &&
    wake.token === entry.token && wake.time === entry.time
}

function indexedWakeMatches(raw: unknown, entry: StandaloneWakeIndexEntry): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false
  const wake = raw as Record<string, unknown>
  const matches = wakeMatchesEntry(wake, entry)
  if (!matches || entry.kind !== "checkpoint:retry") return matches
  if (!validCheckpointPayload(wake.payload, entry.time)) throw new Error("Invalid standalone checkpoint retry wake")
  return true
}

function authorizedHashes(keys: readonly string[] | undefined): Map<string, string> | undefined {
  if (keys === undefined) return undefined
  return new Map(keys.map(key => [conversationScopeHash(key), key]))
}

/** Reconcile the bounded private due-key index. Unregistered hashes are never returned or opened. */
export async function scanStandaloneWakeIndex(options: WakeIndexScanOptions): Promise<StandaloneWakeIndexScan> {
  let ledger
  try {
    ledger = await openStandaloneWorkspaceLedger(options.stateDirectory)
  } catch (error) {
    if (missingLedger(error)) return { entries: [], due: [], removed: 0, refreshed: 0 }
    throw error
  }
  try {
    return await ledger.transaction(async transaction => {
      const now = options.now ?? Date.now()
      const authorized = authorizedHashes(options.authorizedConversationKeys)
      const rows = await transaction.list<unknown>({ prefix: WAKE_INDEX_PREFIX, limit: STANDALONE_WAKE_INDEX_MAX_ENTRIES + 1 })
      if (rows.size > STANDALONE_WAKE_INDEX_MAX_ENTRIES) throw new StandaloneWakeIndexOverflowError()
      const entries: StandaloneWakeIndexEntry[] = []
      let removed = 0
      let refreshed = 0
      for (const [key, raw] of rows) {
        const entry = parseWakeIndexEntry(key, raw)
        if (authorized && !authorized.has(entry.conversationHash)) continue
        const wake = await transaction.get<unknown>(conversationKeyPrefix(entry.conversationHash) + "sessionJob:" + entry.kind)
        if (!indexedWakeMatches(wake, entry)) {
          await transaction.delete(key)
          removed++
          continue
        }
        let current = entry
        if (decideWakeFence({
          entryGeneration: entry.generation, entryNonce: entry.ownerNonce,
          currentGeneration: ledger.fence.generation, currentNonce: ledger.fence.ownerNonce,
        }) === "stale") {
          current = indexEntry({
            fence: ledger.fence, hash: entry.conversationHash, kind: entry.kind, token: entry.token, time: entry.time,
          })
          await transaction.put(key, current)
          refreshed++
        }
        entries.push(current)
      }
      entries.sort((left, right) => left.time - right.time || left.conversationHash.localeCompare(right.conversationHash) ||
        left.kind.localeCompare(right.kind))
      return { entries, due: entries.filter(entry => entry.time <= now), removed, refreshed }
    })
  } finally {
    await ledger.close()
  }
}

export interface DiscoveredStandaloneWake {
  readonly conversationKey: string
  readonly kind: WakeIndexKind
  readonly dueAt: number
}

export interface DiscoverWakeOptions {
  readonly stateDirectory: string
  readonly authorizedConversationKeys: readonly string[]
  readonly now?: number
}

/** Zero-traffic discovery for an authorized preconfigured key set; never opens a conversation. */
export async function discoverDueStandaloneConversationKeys(options: DiscoverWakeOptions): Promise<DiscoveredStandaloneWake[]> {
  const authorized = authorizedHashes(options.authorizedConversationKeys)
  if (!authorized) throw new TypeError("Authorized conversation keys are required")
  const scan = await scanStandaloneWakeIndex(options)
  const discovered: DiscoveredStandaloneWake[] = []
  for (const entry of scan.due) {
    const conversationKey = authorized.get(entry.conversationHash)
    if (conversationKey) discovered.push({ conversationKey, kind: entry.kind, dueAt: entry.time })
  }
  return discovered
}
