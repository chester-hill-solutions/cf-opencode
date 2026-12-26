import type { KeyValueStorage } from "../src/state"
import type { SettingsInventoryPage } from "../src/settings-inventory-pages"
import {
  conversationKeyPrefix, conversationScopeHash, createWakeIndexWriter, WAKE_INDEX_TRANSACTION,
  type WakeIndexAware,
} from "./standalone-session-wake-index"
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  type StandaloneLedgerFence,
  type StandaloneLedgerTransaction,
  type StandaloneWorkspaceLedger,
} from "./standalone-workspace-ledger"

const DEFAULT_LIST_LIMIT = 256
const MAX_LIST_LIMIT = 1000

export interface StandaloneConversationTransaction extends KeyValueStorage {
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
  listPage?<T = unknown>(options: SettingsInventoryPage): Promise<Map<string, T>>
}

export interface StandaloneConversationStorage {
  readonly scopeID: string
  /** Durable generation owned by this ledger lease. A stale token must be refused before writes. */
  readonly fence: StandaloneLedgerFence
  /** Direct operations are individually atomic. Multi-key admission uses transaction(). */
  storage: KeyValueStorage
  transaction<T>(
    callback: (transaction: StandaloneConversationTransaction) => Promise<T>,
    current?: () => boolean,
    expectedFence?: StandaloneLedgerFence,
  ): Promise<T>
  close(): Promise<void>
}

/** One checked-ledger owner can serve multiple scoped adapters without opening competing SQLite handles. */
export interface StandaloneConversationStorageOwner {
  readonly fence: StandaloneLedgerFence
  scope(scopeID: string): StandaloneConversationStorage
  close(): Promise<void>
}

function checkedScope(scopeID: string): string {
  if (typeof scopeID !== "string" || scopeID.length < 1 || scopeID.length > 256 || scopeID.includes("\0")) {
    throw new TypeError("Standalone conversation scope must be a non-empty ID of at most 256 characters")
  }
  return conversationKeyPrefix(conversationScopeHash(scopeID))
}

function checkedKey(key: string): string {
  if (typeof key !== "string" || key.length < 1 || key.length > 4000 || key.includes("\0")) {
    throw new TypeError("Standalone conversation key is invalid")
  }
  return key
}

function listPrefix(prefix: string) {
  if (typeof prefix !== "string" || prefix.length > 4000 || prefix.includes("\0")) {
    throw new TypeError("Standalone conversation list prefix is invalid")
  }
  return prefix
}

function scopedRows<T>(rows: Map<string, T>, keyPrefix: string) {
  const result = new Map<string, T>()
  for (const [key, value] of rows) {
    if (!key.startsWith(keyPrefix)) throw new Error("Standalone conversation scope check failed")
    result.set(key.slice(keyPrefix.length), value)
  }
  return result
}

function scopedTransaction(transaction: StandaloneLedgerTransaction, keyPrefix: string, hash: string, fence: StandaloneLedgerFence): StandaloneConversationTransaction {
  const databaseKey = (key: string) => keyPrefix + checkedKey(key)
  const scoped: StandaloneConversationTransaction & WakeIndexAware = {
    get<T>(key: string): Promise<T | undefined> {
      return transaction.get<T>(databaseKey(key))
    },
    put(key: string, value: unknown): Promise<void> {
      return transaction.put(databaseKey(key), value)
    },
    delete(key: string): Promise<boolean> {
      return transaction.delete(databaseKey(key))
    },
    list<T>(options: { prefix?: string; limit?: number } = {}): Promise<Map<string, T>> {
      const prefix = listPrefix(options.prefix ?? "")
      const limit = options.limit ?? DEFAULT_LIST_LIMIT
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new RangeError(`Standalone conversation list limit must be between 1 and ${MAX_LIST_LIMIT}`)
      }
      return transaction.list<T>({ prefix: keyPrefix + prefix, limit }).then(rows => scopedRows(rows, keyPrefix))
    },
  }
  const page = transaction.listPage?.bind(transaction)
  if (page) {
    scoped.listPage = async <T>({ prefix, limit, startAfter }: SettingsInventoryPage) => {
      const rows = await page<T>({
        prefix: keyPrefix + listPrefix(prefix), limit,
        ...(startAfter === undefined ? {} : { startAfter: databaseKey(startAfter) }),
      })
      return scopedRows(rows, keyPrefix)
    }
  }
  scoped[WAKE_INDEX_TRANSACTION] = createWakeIndexWriter(transaction, hash, fence)
  return scoped
}

/** Create the separate, private SQLite state directory before starting the standalone host. */
export function provisionStandaloneConversationStorage(stateDirectory: string): Promise<void> {
  return provisionStandaloneWorkspaceLedger(stateDirectory)
}

/** Open the checked ledger once and derive conversation/Settings scopes from that same transaction owner. */
export async function openStandaloneConversationStorageOwner(
  stateDirectory: string,
): Promise<StandaloneConversationStorageOwner> {
  return conversationStorageOwner(await openStandaloneWorkspaceLedger(stateDirectory))
}

/** Take ownership of an already checked ledger, retaining its lease and fence. */
export function conversationStorageOwner(ledger: StandaloneWorkspaceLedger): StandaloneConversationStorageOwner {
  let closed = false

  return {
    fence: ledger.fence,
    scope(scopeID) {
      if (closed) throw new Error("Standalone conversation storage owner is closed")
      const keyPrefix = checkedScope(scopeID)
      const hash = conversationScopeHash(scopeID)
      let retired = false
      const transaction: StandaloneConversationStorage["transaction"] = (callback, current, expectedFence) =>
        ledger.transaction(raw => {
          if (retired) throw new Error("Standalone scope is retired")
          return callback(scopedTransaction(raw, keyPrefix, hash, ledger.fence))
        }, () => !retired && (!current || current()), expectedFence)
      const storage: KeyValueStorage = {
        get: key => transaction(tx => tx.get(key)),
        put: (key, value) => transaction(tx => tx.put(key, value)),
        delete: key => transaction(tx => tx.delete(key)),
      }
      const scoped: StandaloneConversationStorage = {
        scopeID,
        fence: ledger.fence,
        storage,
        transaction,
        close: async () => { retired = true },
      }
      return scoped
    },
    async close() {
      if (closed) return
      closed = true
      await ledger.close()
    },
  }
}

/** Open existing conversation state and expose a key prefix isolated to one conversation. */
export async function openStandaloneConversationStorage(
  stateDirectory: string,
  scopeID: string,
): Promise<StandaloneConversationStorage> {
  checkedScope(scopeID)
  const owner = await openStandaloneConversationStorageOwner(stateDirectory)
  const scoped = owner.scope(scopeID)
  return { ...scoped, close: () => owner.close() }
}
