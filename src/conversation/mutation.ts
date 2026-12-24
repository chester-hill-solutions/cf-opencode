import { ConversationStore, type KeyValueStorage } from "../state"

export interface ConversationTransactionStorage extends KeyValueStorage {
  transaction<T>(run: (storage: KeyValueStorage) => Promise<T>): Promise<T>
}

/** State and wake intents must use the same commit when admitting or dispatching a turn. */
export interface ConversationMutation<Jobs> {
  storage: KeyValueStorage
  store: ConversationStore
  jobs: Jobs
}

export function mutateConversation<Jobs, T>(
  host: { storage: ConversationTransactionStorage; jobs(storage: KeyValueStorage): Jobs },
  run: (scope: ConversationMutation<Jobs>) => Promise<T>,
): Promise<T> {
  return host.storage.transaction(storage => run({ storage, store: new ConversationStore(storage), jobs: host.jobs(storage) }))
}

/** Extract an operator-readable message from thrown errors and plain failures. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
