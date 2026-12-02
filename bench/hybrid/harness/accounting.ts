import type { OpenCodeHarness } from "agents/harness/opencode"
import { ConversationBudgetReservations } from "../../../src/conversation/budget-reservations"
import { ConversationUsage } from "../../../src/conversation/usage"
import { ConversationStore } from "../../../src/state"

type SettingsPort = {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export function createHarnessAccounting(input: {
  conversationID: string
  storage: DurableObjectStorage
  settings: SettingsPort
  harness: OpenCodeHarness
  ackWasDropped(): Promise<boolean>
  markAckDropped(): Promise<void>
}) {
  const store = new ConversationStore(input.storage)
  const budget = new ConversationBudgetReservations({
    conversationID: input.conversationID,
    storage: input.storage,
    store,
    settings: () => input.settings,
    jobs: () => ({ cancelQueuedAdmission: async () => {}, observe: async () => {} }),
    beforeDispatch: async () => {},
  })
  const usage = new ConversationUsage({
    conversationID: input.conversationID,
    store,
    settings: {
      fetch: async (request, init) => {
        const response = await input.settings.fetch(request, init)
        const url = request instanceof Request ? request.url : request.toString()
        if (new URL(url).pathname !== "/usage" || !response.ok || await input.ackWasDropped()) return response
        await input.markAckDropped()
        return new Response("successful usage acknowledgement dropped after forwarding", { status: 503 })
      },
    },
    // This proof has no queue or scheduler recovery job to observe; only the durable reservation and
    // real usage routes participate in the tested boundary.
    withClient: (fn) => input.harness.use((client) => fn(client)),
  })
  return { store, budget, usage }
}
