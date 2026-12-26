import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { NativeExecutionUsage, type NativeExecutionUsageStorage } from "../src/conversation/native-execution-usage"
import type { StowNativeWriterStorage } from "../src/conversation/stow-native-writer"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"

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
