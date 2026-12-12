import { makeClient } from "../opencode"
import type { ConversationState, ConversationStore, SlackTarget, Transport } from "../state"
import type { MessageInfo } from "../messages"
import { parseModelRef } from "../env"
import { TurnModelUnavailable } from "../turn-model"
import { AccountingPolicyError } from "../accounting-policy"
import type { HarnessSettings } from "../settings"
import type { ConversationRuntime } from "./runtime"
import type { ConversationLease } from "./lease"
import { DurableLogUnreplayable, type ConversationUsage } from "./usage"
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
  upgrades: { hasPending(): Promise<boolean> }
  /** Prepare the selected host and verify its session-storage contract. */
  prepare(): Promise<void>
  usage: Pick<ConversationUsage, "refresh">
  settings(): Promise<HarnessSettings>
  withClient<T>(fn: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
}

/** Native sessions may dispatch only against a leased generation with a durable event log. */
export async function prepareNativeSession(
  prepare: () => Promise<unknown>,
  leases: Pick<ConversationLease, "ensureHeld">,
  runtime: Pick<ConversationRuntime, "eventPersistence" | "generation" | "eventPersistenceGeneration">,
): Promise<void> {
  await prepare()
  await leases.ensureHeld()
  if (runtime.eventPersistence !== true || !runtime.generation || runtime.eventPersistenceGeneration !== runtime.generation) {
    throw new AccountingPolicyError("runtime cannot retain usage events; upgrade pending")
  }
}

/** Session creation, validation, and per-turn context boundaries. */
export class ConversationSessions {
  constructor(private readonly options: ConversationSessionsOptions) {}

  private async prepareRuntime(): Promise<void> {
    if (await this.options.upgrades.hasPending()) {
      throw new Error("runtime upgrade is pending; an operator must resume it before a session can change")
    }
    await this.options.prepare()
  }

  private async reuse(sessionID: string, state: ConversationState, slack?: SlackTarget, requestedModel?: string): Promise<string | undefined> {
    // Drain durable events before admission. Foreground policy disables
    // title generation and background compaction after the terminal fence.
    try {
      await this.options.usage.refresh(sessionID)
    } catch (error) {
      // Only a proven unreplayable durable log replaces the session: its sync
      // marker is missing or behind the acknowledged cursor, or its rows are
      // foreign or out of order, so every retry fails identically and wedges
      // the queue behind it. Any other failure (transport, settings, usage
      // report, storage) is transient or unknown: surface it instead of
      // discarding a healthy session and duplicating the turn. Rows already
      // reported stay reported; the replacement patch clears the dead
      // session's state.
      if (!(error instanceof DurableLogUnreplayable)) throw error
      logEvent("session.unreplayable", { sessionID, error: error.message })
      return undefined
    }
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
    const reused = await this.reuse(sessionID, state)
    if (reused === undefined) throw new WorkspaceRevisionBlocked("WORKSPACE_REVISION_SESSION_UNAVAILABLE")
    return reused
  }

  async ensure(text: string, transport: Transport, slack?: SlackTarget, requestedModel?: string): Promise<string> {
    await this.prepareRuntime()
    const state = await this.options.store.get()
    if (state.sessionID && await this.usable(state.sessionID)) {
      const reused = await this.reuse(state.sessionID, state, slack, requestedModel)
      if (reused !== undefined) return reused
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
    const model = state.modelOverride ?? (await this.options.settings()).model
    const configured = parseModelRef(model)
    if (configured?.variant) return this.applyRequestedModel(sessionID, model)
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
    return this.options.withClient(async client => {
      try {
        const session = await client.session.get({ sessionID })
        if (session?.id !== sessionID) throw new Error("runtime returned a different or unreadable session")
        return true
      } catch (error) {
        // Only OpenCode's declared lookup failure proves this session is gone.
        if (error instanceof Error && error.name === "SessionNotFoundError" &&
          "sessionID" in error && error.sessionID === sessionID) return false
        throw error
      }
    }, false)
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
