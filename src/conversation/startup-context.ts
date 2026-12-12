import { isBranchConversation } from "../conversation-key"
import type { ConversationState, QueuedMessage } from "../conversation-state"
import { internetPolicy } from "../internet-policy"
import { TURN_TIMEOUT_MS } from "../lifecycle"
import { isBrokerTurn } from "../provider-channel/broker-key"
import type { HarnessSettings } from "../settings"
import { parseConversationKey } from "../tenancy"

export type StartupSource = "http" | "slack" | "automation" | "webhook" | "retry"
type Metadata = { aboiteau: Record<string, string | number | boolean> }
export type StartupMetadata = (session: string, operation: string, source: StartupSource) => Metadata

/** Use queue ownership, never a label or instructions in the supplied task text. */
export function queuedSource(queued: Pick<QueuedMessage, "automation" | "source">): StartupSource {
  if (queued.automation?.webhookOwner !== undefined) return "webhook"
  if (queued.automation) return "automation"
  return queued.source === "slack" ? "slack" : "http"
}

function network(key: string, settings: HarnessSettings, unchanged: boolean) {
  if (!unchanged || !parseConversationKey(key)) return "unknown"
  if (isBrokerTurn(key)) return "off"
  const restrictions = internetPolicy(settings)
  if (restrictions.some(policy => policy.mode === "off")) return "off"
  return restrictions.length ? "filtered" : "on"
}

function recordedCheckpoint(state: ConversationState) {
  if (state.checkpointPending) return "pending"
  return state.checkpointManifest || state.checkpointKey ? "recorded" : "unknown"
}

function turnFacts(key: string, settings: HarnessSettings, state: ConversationState, unchanged: boolean) {
  const turn = state.turns?.find(row => row.id === state.turnID)
  return {
    branch: isBranchConversation(key),
    repository: state.workspaceRepository?.status ?? (settings.workspaceRepo ? "configured" : "unbound"),
    checkpoint: recordedCheckpoint(state),
    restored: turn?.recovery?.restored === true,
    previous: Boolean(state.turnBaseline),
    network: network(key, settings, unchanged),
    budget: settings.dailyBudgetUSD > 0 ? "capped" : "unspecified",
    timeoutMinutes: TURN_TIMEOUT_MS / 60_000,
  }
}

/** Reuse preparation under the runtime gate. Never keep whole settings or a transcript,
 * perform another fetch in the ambiguous dispatch window, or persist a capability. */
export class StartupContext {
  private latest?: { session: string; operation: string; facts: ReturnType<typeof turnFacts> }

  observe(key: string, settings: HarnessSettings, state: ConversationState, unchanged: boolean) {
    this.latest = undefined
    const reservation = state.budgetReservation
    if (!state.sessionID || !reservation?.dispatched) return
    this.latest = { session: state.sessionID, operation: reservation.reservationID, facts: turnFacts(key, settings, state, unchanged) }
  }

  metadata: StartupMetadata = (session, operation, source) => {
    const observed = this.latest
    const facts = observed?.session === session && observed.operation === operation ? observed.facts : {}
    return { aboiteau: { v: 1, source, ...facts } }
  }
}
