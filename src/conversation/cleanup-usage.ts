import { workBackend as backend } from "../blood/api-work"
import type { ConversationStore } from "../state"
import type { ConversationUsage } from "./usage"
import { emitConversationTelemetry } from "./telemetry"

export interface CleanupUsageDeps {
  store: ConversationStore
  usage: Pick<ConversationUsage, "serialize" | "replayLogLocked">
  exclusive<T>(task: () => Promise<T>): Promise<T>
  conversationID: string
  errorMessage(error: unknown): string
}

type CleanupReplayPlan =
  | { replay: true; sessionID: string }
  | { replay: false; sessionID: null }
type CleanupError =
  | { kind: "missing" }
  | {
    kind: "failed"
    usageError: string
    body: { ok: false; error: string; retryable: true }
    status: number
  }

/**
 * Settle usage before a destructive lifecycle step. A session the runtime no
 * longer has proves there is nothing to replay; refusing cleanup forever would
 * strand the conversation, so that case proceeds and is recorded.
 */
export function withCleanupUsage(
  deps: CleanupUsageDeps,
  cleanup: () => Promise<Response>,
  cleanupAlreadyFenced = false,
): Promise<Response> {
  return deps.usage.serialize(async () => {
    try {
      const state = await deps.store.get()
      const plan = backend.cleanupUsageReplayPlan<CleanupReplayPlan>({
        sessionID: state.sessionID ?? null,
        cleanupAlreadyFenced,
      })
      if (plan.replay) {
        await deps.usage.replayLogLocked(plan.sessionID)
        const refreshed = await deps.store.get()
        if (backend.cleanupUsageExecutionUnsafe({
          execution: refreshed.usageExecution ?? null,
          sessionID: plan.sessionID,
        })) {
          throw new Error("provider execution is not terminal; lifecycle cleanup is unsafe")
        }
      }
    } catch (error) {
      const message = deps.errorMessage(error)
      const failure = backend.cleanupUsageError<CleanupError>({ message })
      if (failure.kind === "missing") {
        emitConversationTelemetry({
          event: "usage.replay.missing_session",
          conversationID: deps.conversationID,
          result: "skipped",
          reasonCode: "session_missing",
        })
        return deps.exclusive(cleanup)
      }
      await deps.store.patch({ usageError: failure.usageError }).catch(() => {})
      return Response.json(failure.body, { status: failure.status })
    }
    return deps.exclusive(cleanup)
  })
}
