import { makeClient } from "../opencode"
import type { ConversationState, ConversationStore, SlackTarget, Transport } from "../state"
import type { MessageInfo } from "../messages"
import { parseModelRef } from "../env"
import { TurnModelUnavailable } from "../turn-model"
import { AccountingPolicyError } from "../accounting-policy"
import type { HarnessSettings } from "../settings"
import type { ConversationRuntime } from "./runtime"
import type { ConversationLease } from "./lease"
import type { ConversationUsage } from "./usage"
import { logEvent } from "../log"
import { WorkspaceRevisionBlocked } from "../workspace-revision"

type OpenCodeClient = ReturnType<typeof makeClient>
type ModelRef = NonNullable<ReturnType<typeof parseModelRef>>

function matchesRequestedModel(actual: ModelRef | undefined, requested: ModelRef): boolean {
  return actual?.providerID === requested.providerID && actual.id === requested.id &&
    (!requested.variant || actual.variant === requested.variant)
}

export interface ConversationSessionsOptions {
  store: ConversationStore
  runtime: Pick<ConversationRuntime, "eventPersistence" | "generation" | "eventPersistenceGeneration">
  upgrades: { hasPending(): Promise<boolean> }
  prepare(): Promise<unknown>
  leases: Pick<ConversationLease, "ensureHeld">
  usage: Pick<ConversationUsage, "refresh">
  settings(): Promise<HarnessSettings>
  withClient<T>(fn: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
}

/** Session creation, validation, and per-turn context boundaries. */
export class ConversationSessions {
  constructor(private readonly options: ConversationSessionsOptions) {}

  private async prepareRuntime(): Promise<void> {
    if (await this.options.upgrades.hasPending()) {
      throw new Error("runtime upgrade is pending; an operator must resume it before a session can change")
    }
    await this.options.prepare()
    await this.options.leases.ensureHeld()
    if (this.options.runtime.eventPersistence !== true || !this.options.runtime.generation ||
      this.options.runtime.eventPersistenceGeneration !== this.options.runtime.generation) {
      throw new AccountingPolicyError("runtime cannot retain usage events; upgrade pending")
    }
  }

  private async reuse(sessionID: string, state: ConversationState, slack?: SlackTarget, requestedModel?: string): Promise<string> {
    // Drain durable events before admission. Foreground policy disables
    // title generation and background compaction after the terminal fence.
    await this.options.usage.refresh(sessionID)
    await this.applyModel(sessionID, state, requestedModel)
    if (slack && (state.slack?.channel !== slack.channel || state.slack?.replyTs !== slack.replyTs)) {
      await this.options.store.patch({ slack })
    }
    return sessionID
  }

  /** Continue only the retained session selected when the revision was queued. */
  async resumeRevision(sessionID: string): Promise<string> {
    await this.prepareRuntime()
    const state = await this.options.store.get()
    if (state.sessionID !== sessionID) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_SESSION_CHANGED")
    if (!await this.usable(sessionID)) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_SESSION_UNAVAILABLE")
    return this.reuse(sessionID, state)
  }

  async ensure(text: string, transport: Transport, slack?: SlackTarget, requestedModel?: string): Promise<string> {
    await this.prepareRuntime()
    const state = await this.options.store.get()
    if (state.sessionID && await this.usable(state.sessionID)) {
      return this.reuse(state.sessionID, state, slack, requestedModel)
    }
    if (state.sessionID) {
      // Keep the old mapping until its replacement exists, so a transient
      // failure cannot erase a session that might still be present.
      logEvent("session.stale", { sessionID: state.sessionID })
    }

    const session = await this.options.withClient((client) => client.session.create({
      location: { directory: "/workspace" },
      title: text.replace(/\s+/g, " ").slice(0, 80),
    }))
    const sessionID = (session as { id?: string }).id
    if (!sessionID) throw new Error("session.create returned no id")

    await this.applyModel(sessionID, state, requestedModel)
    await this.options.store.patch({
      sessionID,
      transport,
      ...(slack ? { slack } : {}),
      ...(state.sessionID ? {
        pending: {},
        permissionNotifications: undefined,
        announcedForms: [],
        turnBaseline: undefined,
        lastReply: undefined,
        lastSlackReply: undefined,
        reportedError: undefined,
        usage: undefined,
        usageCursor: undefined,
        usageTerminal: undefined,
        usageExecution: undefined,
        usageError: undefined,
      } : {}),
    })
    return sessionID
  }

  private async applyModel(sessionID: string, state: ConversationState, requested?: string): Promise<void> {
    if (requested) return this.applyRequestedModel(sessionID, requested)
    const configured = parseModelRef(state.modelOverride ?? (await this.options.settings()).model)
    if (configured) await this.options.withClient((client) => client.session.switchModel({ sessionID, model: configured }))
  }

  private async applyRequestedModel(sessionID: string, requested: string): Promise<void> {
    const model = parseModelRef(requested)
    if (!model) throw new TurnModelUnavailable()
    await this.options.withClient(async (client) => {
      const { data } = await client.model.list({ location: { directory: "/workspace" } })
      const listed = data.find(item => item.providerID === model.providerID && item.id === model.id)
      if (!listed?.enabled || (listed.type && listed.type !== "chat")) throw new TurnModelUnavailable()
      if (model.variant && !listed.variants.some(variant => variant.id === model.variant)) throw new TurnModelUnavailable()
      await client.session.switchModel({ sessionID, model })
      const { model: applied } = await client.session.get({ sessionID })
      if (!matchesRequestedModel(applied, model)) throw new TurnModelUnavailable()
    }, false)
  }

  async usable(sessionID: string): Promise<boolean> {
    try {
      return await this.options.withClient(async (client) => {
        try {
          await client.session.get({ sessionID })
          return true
        } catch {
          // A missing session is expected and should not trip the runtime breaker.
          return false
        }
      })
    } catch {
      return false
    }
  }

  /** Last assistant id before prompt dispatch; everything after it belongs to this turn. */
  async baseline(sessionID: string): Promise<string | undefined> {
    const messages = await this.options.withClient((client) => client.session.context({ sessionID })) as MessageInfo[]
    if (!Array.isArray(messages)) throw new Error("session context is unreadable while establishing turn baseline")
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message?.type === "assistant" && message.id) return message.id
    }
    return undefined
  }
}
