// Local-only observation and provisioning. Signed events, alarms, sessions,
// history, egress and ledgers all run in their product implementations.
import application, { Conversation as Product, Settings as ProductSettings } from "../../../src/slack-embedded"
import { AgentProviderStore } from "../../../src/agent-provider-store"
import { DEFAULT_AGENT, agentSettingsName } from "../../../src/vault"
import { ConversationStore } from "../../../src/state"
import { memoryServices } from "../../../src/conversation/memory-port"
import { activeSlackDispatch } from "../../../src/conversation/slack-retrieval"
import { proveInvocation } from "../../../src/conversation/slack-dispatch-proof"
import { SESSION_OWNER_KEY } from "../../../src/conversation/session-owner"
import type { UseSession } from "../../../src/conversation/session-host"
import type { Env } from "../../../src/env"
export { ProviderEgress } from "../../../src/slack-embedded"

export class Settings extends ProductSettings {
  override async fetch(request: Request) {
    if (request.url === "https://local/retired") {
      return Response.json((await this.ctx.storage.list({ prefix: "reservation-retired:" })).size)
    }
    return super.fetch(request)
  }
}

export class Conversation extends Product {
  override async fetch(request: Request) {
    if (request.url === "https://local/inspect") {
      const state = await new ConversationStore(this.ctx.storage).get()
      return Response.json({
        owner: await this.ctx.storage.get(SESSION_OWNER_KEY), phase: state.phase, queue: state.queue?.length,
        turns: state.turns?.map(({ id, sessionID, state, slackHistorySource }) => ({ id, sessionID, state, event: slackHistorySource?.eventID })),
        hold: state.budgetReservation?.reservationID, attempt: await this.ctx.storage.get("slackHistoryAttempt"),
      })
    }
    if (request.url === "https://local/compare") return this.compare()
    if (request.url === "https://local/native") {
      await new ConversationStore(this.ctx.storage).patch({ transport: "http", sessionID: "existing" })
      return Response.json(true)
    }
    return super.fetch(request)
  }

  // Compare the two actual assistant identities while B's tool is in flight.
  private async compare() {
    const state = await new ConversationStore(this.ctx.storage).get()
    const sessionID = state.sessionID
    if (!sessionID || !this.ctx.id.name) throw new Error("No active session")
    const dispatch = activeSlackDispatch(state, sessionID, this.ctx.id.name)
    const host: { warm: UseSession } = Reflect.get(this, "host")
    return host.warm(async client => {
      const verified = []
      const rows = await client.experimental.session.log({ sessionID, after: 0, follow: false })
      for await (const row of rows) {
        if (row.type !== "session.tool.called") continue
        const call = { sessionID, messageID: row.data.assistantMessageID, callID: row.data.id }
        verified.push(await proveInvocation(client, call, dispatch).then(() => true, () => false))
      }
      return Response.json(verified)
    })
  }
}

export default {
  async fetch(request: Request, env: Env & { TEST_KEY: string }, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname
    if (path === "/slack/events") return application.fetch(request, env, ctx)
    const settings = env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
    if (path === "/configure") {
      const memory = memoryServices(() => settings)
      const team = await memory.remember("team", "synthetic-team-note")
      const personal = await memory.remember("user", "synthetic-personal-note", "USOURCE")
      if (!team.ok || !personal.ok) throw new Error("Synthetic memory setup failed")
      const vault = new AgentProviderStore(settings, DEFAULT_AGENT, env.VAULT_MASTER_KEY)
      await vault.save(await vault.load(), "openai", {
        id: "cred_synthetic", integrationID: "openai", active: true, label: "Synthetic", value: { type: "key", key: "synthetic-only" },
      })
      return settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 5 }) })
    }
    if (path === "/usage") return settings.fetch("https://settings/usage/today")
    if (path === "/retired") return settings.fetch(request)
    const stub = env.CONVERSATION.getByName(env.TEST_KEY)
    if (path === "/wrong-thread") {
      return stub.fetch("https://conversation/slack", { method: "POST", headers: { "x-conversation-key": env.TEST_KEY },
        body: JSON.stringify({ teamID: "TSLACK", eventID: "EvWrong", replyTs: "1.1",
          event: { channel: "CISOLATED", type: "app_mention", ts: "1.1", user: "USOURCE", text: "wrong" } }) })
    }
    return stub.fetch(request)
  },
}
