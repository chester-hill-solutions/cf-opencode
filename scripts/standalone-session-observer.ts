import type { makeClient } from "../src/opencode"
import type { ConversationStore, BudgetReservation, ConversationState } from "../src/state"
import type { ConversationEvent } from "../src/events"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { ConversationTurnExecution } from "../src/conversation/turn-execution"
import { ConversationUsage, type UsageSettingsPort } from "../src/conversation/usage"
import { standaloneSessionJobs } from "./standalone-session-jobs"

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
