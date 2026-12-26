import { EventReplay } from "../src/conversation/event-replay"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import { cancelTurn, turnListReceipt, turnReplyReceipt, turnStatusReceipt } from "../src/conversation/turn-replies"
import type { ConversationEvent } from "../src/events"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { openHostScope } from "./standalone-host-storage"
import { previewTurnDeadline } from "../src/turn-deadline"
import { currentClock, stateBinding } from "../src/conversation/turn-deadline-clock"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmissionOptions } from "./standalone-session-admission"

export type SessionBinding = Omit<StandaloneSessionAdmissionOptions, "conversationID" | "delivery" | "settings" | "nativeWriter"> &
  Required<Pick<StandaloneSessionAdmissionOptions, "observation">>

/** Idle comment cadence for open event streams; listeners must keep sockets alive longer than this. */
export const sseHeartbeatIntervalMs = 15_000

/** Read the dispatch clock in the same SQLite transaction as the turn receipt. */
function deadlineFor(tx: KeyValueStorage) {
  return async (state: ConversationState) => {
    const binding = stateBinding(state)
    if (!binding) return undefined
    const now = Date.now()
    const current = await currentClock(tx, binding)
    return previewTurnDeadline(state, now, current?.clock)
  }
}

/** Only the admission owner dispatches. The reader shares its SQLite scope, never a second wake loop. */
export async function openFetchHost(binding: SessionBinding, conversationID: string,
  settings: StandaloneSessionAdmissionOptions["settings"]) {
  const handle = await openHostScope(binding.stateDirectory, conversationID, binding.hostStorage)
  const store = new ConversationStore(handle.storage)
  let timer: ReturnType<typeof setInterval> | undefined
  let closed = false
  function stop() {
    clearInterval(timer)
    timer = undefined
  }
  const stream = new EventReplay(store, async active => {
    if (closed || !active) return stop()
    timer ??= setInterval(() => { if (!stream.heartbeat()) stop() }, sseHeartbeatIntervalMs)
    timer.unref()
  })

  // Serialize snapshot + subscription against commit + broadcast, including the
  // async gap after commit. A reconnect sees each sequence on exactly one side.
  let tail = Promise.resolve()
  function serial<T>(action: () => Promise<T>) {
    const next = tail.then(action)
    tail = next.then(() => {}, () => {})
    return next
  }
  const event = (input: ConversationEvent) => serial(async () => {
    if (closed) return
    const { frame, seq } = await handle.transaction(async tx => {
      if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) {
        throw new Error("Missing session owner")
      }
      const current = new ConversationStore(tx)
      const turnID = input.turnID ?? (await current.get()).turnID
      const frame = input.type === "error"
        ? { ...input, turnID, message: "Conversation operation failed" }
        : { ...input, turnID }
      return { frame, seq: await current.appendEvent(frame) }
    })
    await stream.publish(frame, seq)
  })
  // Admission commits the dispatch and observation jobs with state. Only
  // opportunistic activity updates may outlive an individual HTTP request.
  const pending = new Set<Promise<unknown>>()
  function waitUntil(work: Promise<unknown>) {
    pending.add(work)
    void work.catch(() => {}).finally(() => pending.delete(work))
  }
  const owner = await openStandaloneSessionAdmission({
    ...binding, conversationID, settings, nativeWriter: undefined, delivery: { event, async count() {}, waitUntil },
  }).catch(async error => {
    stop()
    await handle.close()
    throw error
  })
  async function read(run: () => Promise<Response>) {
    if (closed || !owner.isLive() || !isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await handle.storage.get(SESSION_OWNER_KEY))) {
      return Response.json({ error: "conversation unavailable" }, { status: 404 })
    }
    return run()
  }
  return {
    // Give the supervisor a retirement handle before waiting for remote work.
    startup: owner.startup,
    message: owner.message,
    replay: owner.replay,
    approveOnce: owner.approveOnce,
    cancel: (id: string) => cancelTurn(owner, id),
    turns: () => read(() => handle.transaction(tx => turnListReceipt(new ConversationStore(tx), undefined, deadlineFor(tx)))),
    reply: (id: string) => read(() => handle.transaction(tx => turnReplyReceipt(new ConversationStore(tx), id))),
    status: (id: string) => read(() => handle.transaction(tx =>
      turnStatusReceipt(new ConversationStore(tx), id, { deadline: deadlineFor(tx) }))),
    events: (headers: Headers) => serial(() => read(() => stream.open(new Request("http://localhost/events", { headers })))),
    event,
    async close(failedStartup = false) {
      closed = true
      stop()
      try {
        await owner.close()
        await tail
        stream.dropAll()
        if (!failedStartup) await Promise.allSettled(pending)
      } finally {
        await handle.close()
      }
    },
  }
}
