import type { ConversationState, QueuedMessage } from "../conversation-state"
import { startupContextBackend as backend } from "../blood/api-startup-context"
import type { HarnessSettings } from "../settings"
import type { StartupObservationJson } from "../blood/api-startup-context"

export type StartupSource = "http" | "slack" | "automation" | "webhook" | "retry"
type Metadata = { aboiteau: Record<string, string | number | boolean> }
export type StartupMetadata = (session: string, operation: string, source: StartupSource) => Metadata

/** Use queue ownership, never a label or instructions in the supplied task text. */
export function queuedSource(queued: Pick<QueuedMessage, "automation" | "source">): StartupSource {
  return backend.startupQueuedSource(queued)
}

/** Reuse preparation under the runtime gate. Never keep whole settings or a transcript,
 * perform another fetch in the ambiguous dispatch window, or persist a capability. */
export class StartupContext {
  private latest?: StartupObservationJson

  observe(key: string, settings: HarnessSettings, state: ConversationState, unchanged: boolean) {
    this.latest = undefined
    const result = backend.startupObserve({
      key,
      unchanged,
      settings: {
        workspaceRepo: settings.workspaceRepo,
        dailyBudgetUSD: settings.dailyBudgetUSD,
        internetBounds: settings.internetBounds,
        internet: settings.internet,
      },
      state: {
        sessionID: state.sessionID,
        turnID: state.turnID,
        budgetReservation: state.budgetReservation,
        checkpointPending: state.checkpointPending,
        checkpointManifest: state.checkpointManifest,
        checkpointKey: state.checkpointKey,
        workspaceRepository: state.workspaceRepository,
        turnBaseline: state.turnBaseline,
        turns: state.turns?.map(row => ({ id: row.id, restored: row.recovery?.restored })),
      },
    })
    if (!result.ok) throw new Error(result.error)
    if (result.observation) this.latest = result.observation
  }

  metadata: StartupMetadata = (session, operation, source) => {
    return backend.startupMetadata({ observed: this.latest ?? null, session, operation, source })
  }
}
