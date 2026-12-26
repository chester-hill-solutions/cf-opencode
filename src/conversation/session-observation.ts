import { createSseParser, type SseMessage } from "../sse"
import type { ConversationStore, KeyValueStorage } from "../state"
import { streamBlocked } from "./session-recheck"

export type SessionPoll = "context" | "permission" | "recheck"

/** Read one chunk at a time, checking ownership before processing its complete frames. */
export function sessionStreamReader(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">, storage: KeyValueStorage,
  owns: () => boolean, action: (message: SseMessage) => (() => void) | undefined) {
  const decoder = new TextDecoder()
  const pending: (() => void)[] = []
  const parse = createSseParser(message => {
    const task = action(message)
    if (task) pending.push(task)
  })
  return async () => {
    const { done, value } = await reader.read()
    if (done || !owns()) return true
    parse(decoder.decode(value, { stream: true }))
    if (pending.length && !await streamBlocked(storage) && owns()) {
      for (const task of pending) task()
    }
    pending.length = 0
    return false
  }
}

/** A disputed dispatch already has its own wake or requires operator review. */
export async function streamReservation(storage: KeyValueStorage, store: ConversationStore) {
  if (await streamBlocked(storage)) return
  return (await store.get()).budgetReservation
}
