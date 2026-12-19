import type { KeyValueStorage } from "../src/state"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { NativeExecutionUsage, type NativeExecutionUsageStorage } from "../src/conversation/native-execution-usage"
import type { StowNativeWriterStorage } from "../src/conversation/stow-native-writer"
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
}

export interface StandaloneConversationStorage {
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
      const prefix = options.prefix ?? ""
      if (typeof prefix !== "string" || prefix.length > 4000 || prefix.includes("\0")) {
        throw new TypeError("Standalone conversation list prefix is invalid")
      }
      const limit = options.limit ?? DEFAULT_LIST_LIMIT
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new RangeError(`Standalone conversation list limit must be between 1 and ${MAX_LIST_LIMIT}`)
      }
      return transaction.list<T>({ prefix: keyPrefix + prefix, limit }).then(rows => {
        const scopedRows = new Map<string, T>()
        for (const [key, value] of rows) {
          if (!key.startsWith(keyPrefix)) throw new Error("Standalone conversation scope check failed")
          scopedRows.set(key.slice(keyPrefix.length), value)
        }
        return scopedRows
      })
    },
  }
  scoped[WAKE_INDEX_TRANSACTION] = createWakeIndexWriter(transaction, hash, fence)
  return scoped
}

/** Create the separate, private SQLite state directory before starting the standalone host. */
export function provisionStandaloneConversationStorage(stateDirectory: string): Promise<void> {
  return provisionStandaloneWorkspaceLedger(stateDirectory)
}

/** Open existing conversation state and expose a key prefix isolated to one conversation. */
export async function openStandaloneConversationStorage(
  stateDirectory: string,
  scopeID: string,
): Promise<StandaloneConversationStorage> {
  const keyPrefix = checkedScope(scopeID)
  const hash = conversationScopeHash(scopeID)
  const ledger: StandaloneWorkspaceLedger = await openStandaloneWorkspaceLedger(stateDirectory)
  const transaction: StandaloneConversationStorage["transaction"] = (callback, current, expectedFence) =>
    ledger.transaction(raw => callback(scopedTransaction(raw, keyPrefix, hash, ledger.fence)), current, expectedFence)
  const storage: KeyValueStorage = {
    get<T>(key: string): Promise<T | undefined> {
      return transaction(tx => tx.get<T>(key))
    },
    put(key: string, value: unknown): Promise<void> {
      return transaction(tx => tx.put(key, value))
    },
    delete(key: string): Promise<boolean> {
      return transaction(tx => tx.delete(key))
    },
  }
  return { fence: ledger.fence, storage, transaction, close: () => ledger.close() }
}

/** Build conversation-scoped native writer storage ports over one opened standalone handle. */
export function createNativeStoragePorts(handle: StandaloneConversationStorage) {
  const storage: ConversationTransactionStorage = {
    ...handle.storage,
    transaction: callback => handle.transaction(transaction => callback(transaction)),
  }
  const nativeStorage = Object.assign(storage, {
    list: <T = unknown>(options?: { prefix?: string; limit?: number }) => handle.transaction(transaction => transaction.list<T>(options)),
  }) as ConversationTransactionStorage & StowNativeWriterStorage
  const getNativeValue = async <T>(key: string | string[]) => {
    if (Array.isArray(key)) {
      const rows = await Promise.all(key.map(async item => [item, await nativeStorage.get<T>(item)] as const))
      return new Map(rows.filter((row): row is readonly [string, Awaited<T>] => row[1] !== undefined))
    }
    return nativeStorage.get<T>(key)
  }
  const usageStorage = Object.assign({}, nativeStorage, { get: getNativeValue }) as NativeExecutionUsageStorage
  return { storage, nativeStorage, nativeExecutionUsage: new NativeExecutionUsage(usageStorage) }
}
