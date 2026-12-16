import { ClientError } from "@opencode/client"
import { createSseParser, type SseMessage } from "../sse"
import type { ConversationStore, KeyValueStorage } from "../state"
import { isSessionMissing, MissingSessionPoll, type PollRuntime } from "./missing-session"
import { streamBlocked } from "./session-recheck"

export type SessionPoll = "context" | "permission" | "recheck"

/** Only a context read can establish which runtime lost a session. */
export function guardClientRecovery(error: unknown, used: PollRuntime | undefined, poll: SessionPoll | undefined, recoverOnRejection: boolean) {
  if (used && poll && isSessionMissing(error)) {
    if (poll === "permission") throw error
    throw new MissingSessionPoll(used)
  }
  // An inconclusive verification belongs to the durable recheck, even on transport failure.
  if (poll === "recheck") throw error
  if (!recoverOnRejection && !(error instanceof ClientError && error.reason === "Transport")) throw error
}

/** Read one chunk at a time, checking ownership before processing its complete frames. */
export function sessionStreamReader(reader: ReadableStreamDefaultReader<Uint8Array>, storage: KeyValueStorage,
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
