import type { makeClient } from "../../src/opencode"
import { ConversationStore } from "../../src/state"
import type { SettingsHandle } from "../../src/vault"
import { qualificationEvents } from "../../test/helpers/qualification-ledger"
import type { StandaloneConversationStorage } from "../standalone-conversation-storage"
import { standaloneSessionJobs } from "../standalone-session-jobs"
import { toRequest } from "../standalone-settings-authority"

export const observationEnvironment = "ABOITEAU_FIXTURE_OBSERVATION"
export type ObservationMode = "pending" | "lose-ack" | "terminal"
export interface ObservationReceipt { token: string; count: number }

// Only the explicitly selected synthetic binding calls this adapter. The
// interrupted and resumed processes must expose the identical durable log.
export async function observationFixture(conversation: StandaloneConversationStorage, mode: ObservationMode) {
  const state = await new ConversationStore(conversation.storage).get()
  const { sessionID, runStartedAt, budgetReservation } = state
  if (!sessionID || !runStartedAt || !budgetReservation?.dispatched || !budgetReservation.date) throw new Error("Missing synthetic dispatch")
  const date = budgetReservation.date
  const messages = mode === "pending" ? [] : [
    { id: "msg_" + budgetReservation.reservationID, type: "user", content: [{ type: "text", text: "synthetic prompt" }] },
    { id: "answer", type: "assistant", finish: "stop", cost: 0.01, time: { created: runStartedAt },
      tokens: { input: 2, output: 1 }, content: [{ type: "text", text: "final" }] },
  ]
  const client = {
    session: {
      async context(input: { sessionID: string }) {
        if (input.sessionID !== sessionID) throw new Error("Unexpected fixture session")
        await conversation.transaction(async tx => {
          const wake = (await standaloneSessionJobs(tx).pending()).find(job => job.kind === "turn:observe")
          if (!wake || wake.time > Date.now()) throw new Error("Observation was not due")
          const prior = await tx.get<ObservationReceipt>("fixture:observation")
          await tx.put("fixture:observation", { token: wake.token, count: (prior?.count ?? 0) + 1 })
        })
        return messages
      },
    },
    permission: { async list() { return [] } },
    experimental: { session: {
      async *log(input: { sessionID: string; after: number }) {
        if (input.sessionID !== sessionID || input.after !== 0) throw new Error("Unexpected fixture cursor")
        if (mode === "pending") yield { type: "log.synced" }
        else yield* qualificationEvents(input.sessionID, date)
      },
    } },
  }
  return () => client as unknown as ReturnType<typeof makeClient>
}

// Drop only the acknowledgement, after the real Settings commit. Save the
// synthetic report body (never headers) to compare the actual retries.
export function captureUsage(authority: SettingsHandle, conversation: StandaloneConversationStorage, mode: ObservationMode): SettingsHandle {
  return {
    async fetch(input, init) {
      const request = toRequest(input, init)
      if (request.method !== "POST" || new URL(request.url).pathname !== "/usage") return authority.fetch(request)
      const body = await request.clone().text()
      const response = await authority.fetch(request)
      if (response.ok) {
        await conversation.transaction(async tx => {
          const reports = await tx.get<string[]>("fixture:reports") ?? []
          await tx.put("fixture:reports", [...reports, body])
        })
        if (mode === "lose-ack") throw new Error("Synthetic lost usage acknowledgement")
      }
      return response
    },
  }
}
