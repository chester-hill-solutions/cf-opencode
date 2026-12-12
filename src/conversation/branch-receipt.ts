import type { ConversationState } from "../conversation-state"
import { reconcileLostQueueTurn, turnByID } from "../turns"
import { turnAttention, turnProgress } from "../work-progress"
import { sourceCheckpointStatus } from "./source-checkpoint"

/** Read a single snapshot. Never substitute the latest operator turn for the delegated one. */
export function branchReceipt(state: ConversationState) {
  const { workspaceRepository: binding, branchTask: task } = state
  if (!binding) return { binding: null, status: task ? "unavailable" : "unused" } as const
  if (!task) return { binding, status: "unclaimed" } as const
  const stored = turnByID(state, task.turnID)
  if (task.bindingID !== binding.bindingID || !stored || stored.digest !== task.digest) {
    return { binding, status: "unavailable" } as const
  }
  const turn = reconcileLostQueueTurn(state, stored)
  return {
    binding, status: "claimed",
    turn: { id: turn.id, state: turn.state, progress: turnProgress(state, turn).kind, attention: turnAttention(state, turn) },
    recovery: branchRecovery(state),
  } as const
}

function branchRecovery(state: ConversationState) {
  const recovery = sourceCheckpointStatus(state)
  return {
    workspaceCheckpointAt: recovery.workspaceCheckpointAt, checkpointPending: recovery.checkpointPending,
    sourceSHA256: recovery.source?.sha256 ?? null, activityAfterCapture: recovery.activityAfterCapture,
    sourceRestoreFailure: recovery.sourceRestoreFailure, sourceFailure: recovery.sourceFailure?.reason ?? null,
    workspaceFailure: recovery.workspaceFailure?.reason ?? null,
  }
}
