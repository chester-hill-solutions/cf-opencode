import type { makeClient } from "../src/opencode"
import type { ConversationStore, BudgetReservation, ConversationState } from "../src/state"
import type { ConversationEvent } from "../src/events"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { ConversationTurnExecution } from "../src/conversation/turn-execution"
import { ConversationUsage, type UsageSettingsPort } from "../src/conversation/usage"
import { executionTerminalTypes } from "../src/durable-event-contract"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import { expediteObservation, isObservationPoll } from "./standalone-session-recovery"

type Watch = { sessionID: string; reservationID: string; controller: AbortController; created?: number }

function forSession(event: { data: { sessionID: string }; durable?: { aggregateID: string }; created: number }, id: string) {
  return event.data?.sessionID === id && (!event.durable || event.durable.aggregateID === id) && Number.isSafeInteger(event.created)
}

/** Subscribe before sending. If a terminal beats the prompt acknowledgement,
 * keep one hint until admission finishes. Only the serial wake loop writes. */
export function terminalEvents(client: StandaloneSessionObserverOptions["client"], shutdown: AbortSignal, scan: () => void) {
  let current: Watch | undefined
  let unavailable = false
  function stop() {
    current?.controller.abort()
    current = undefined
  }
  shutdown.addEventListener("abort", stop, { once: true })
  async function listen(watch: Watch) {
    const events = client().event
    if (!events?.subscribe) { unavailable = true; return }
    for await (const event of events.subscribe({ types: executionTerminalTypes, signal: watch.controller.signal })) {
      if (watch !== current) return
      if (event.type === "server.connected" || !executionTerminalTypes.includes(event.type)) continue
      if (!forSession(event, watch.sessionID)) continue
      watch.created = event.created
      scan()
      return
    }
  }
  function start(sessionID: string, reservationID: string) {
    if (shutdown.aborted || unavailable) return
    stop()
    const watch: Watch = { sessionID, reservationID, controller: new AbortController() }
    current = watch
    // EOF and transport errors retry on the next regular sweep. Never await
    // the remote stream during admission, suspend or shutdown.
    void listen(watch).catch(() => {}).finally(() => {
      if (current === watch && watch.created === undefined) stop()
    })
  }
  return {
    start,
    admitted() { if (current?.created !== undefined) scan() },
    async advance(storage: ConversationTransactionStorage, pending: StandaloneSessionWake[]) {
      const due = pending.find(isObservationPoll)
      if (!due) { stop(); return false }
      const { sessionID, reservationID } = due.payload
      if (!sessionID || !reservationID) return false
      if (current?.sessionID !== sessionID || current.reservationID !== reservationID) {
        start(sessionID, reservationID)
        return false
      }
      if (current.created === undefined) return false
      const created = current.created
      stop()
      return expediteObservation(storage, due, created, shutdown)
    },
  }
}

interface StandaloneSessionObserverOptions {
  conversationID: string
  storage: ConversationTransactionStorage
  store: ConversationStore
  settings: UsageSettingsPort
  client(): ReturnType<typeof makeClient>
  guards: { recovering(): boolean; hasPendingUpgrade(): Promise<boolean> }
  verifyWorkspace(state: ConversationState): Promise<boolean>
  releaseBudgetReservation(reservation: BudgetReservation): Promise<boolean>
  event(event: ConversationEvent): Promise<void>
  count(name: string): Promise<void>
  waitUntil(promise: Promise<unknown>): void
  terminalFence?(state: ConversationState, continueTerminal: () => Promise<boolean>): Promise<boolean>
}

/** Observe the same OpenCode event log, workspace fence and settlement policy as the Worker. */
export function createStandaloneSessionObserver(host: StandaloneSessionObserverOptions) {
  const withClient = <T>(read: (client: ReturnType<typeof makeClient>) => Promise<T>) => read(host.client())
  const usage = new ConversationUsage({ conversationID: host.conversationID, store: host.store, settings: host.settings, withClient })
  const execution = new ConversationTurnExecution({
    conversationID: host.conversationID,
    conversationKey: () => host.conversationID,
    storage: host.storage,
    store: host.store,
    runtime: { withClient },
    usage,
    checkpoints: { verify: host.verifyWorkspace },
    terminalFence: host.terminalFence,
    controlPlane: { pendingForms: async () => { throw new Error("Standalone HTTP sessions do not have Slack forms") } },
    guards: host.guards,
    delivery: {
      event: host.event,
      count: host.count,
      slackBotToken: () => undefined,
      toSlack: async () => { throw new Error("Standalone HTTP sessions do not deliver to Slack") },
      slack: async () => { throw new Error("Standalone HTTP sessions do not call Slack") },
    },
    async finalReply(state, text) {
      if (!state.turnID) throw new Error("Standalone final reply is missing its turn")
      const output = await host.store.readTurnOutput(state.turnID)
      if (output?.reply !== text) await host.event({ type: "assistant", text, turnID: state.turnID })
    },
    jobs: standaloneSessionJobs,
    settings: async () => ({ streaming: false }),
    releaseBudgetReservation: host.releaseBudgetReservation,
    waitUntil: host.waitUntil,
  })
  return { pumpOnce: () => execution.pumpOnce() }
}
