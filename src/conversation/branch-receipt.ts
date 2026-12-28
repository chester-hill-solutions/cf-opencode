import { branchReceiptBackend as backend } from "../blood/api-branch-receipt"
import type { ConversationState } from "../conversation-state"
import type { TurnState } from "../turns"
import type { WorkAttention, WorkProgress } from "../work-progress"
import type { CheckpointFailureReason, SourceRestoreFailure } from "../workspace-source-checkpoint"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"

type BranchReceiptTurn = {
  readonly id: string
  readonly state: TurnState
  readonly progress: WorkProgress["kind"]
  readonly attention: WorkAttention | null
}

type BranchReceiptRecovery = {
  readonly workspaceCheckpointAt: number | null
  readonly checkpointPending: boolean
  readonly sourceSHA256: string | null
  readonly activityAfterCapture: boolean | null
  readonly sourceRestoreFailure: SourceRestoreFailure | null
  readonly sourceFailure: CheckpointFailureReason | null
  readonly workspaceFailure: CheckpointFailureReason | null
}

type BranchReceipt =
  | { readonly binding: null; readonly status: "unavailable" | "unused" }
  | { readonly binding: WorkspaceRepositoryBinding; readonly status: "unclaimed" }
  | { readonly binding: WorkspaceRepositoryBinding; readonly status: "unavailable" }
  | {
    readonly binding: WorkspaceRepositoryBinding
    readonly status: "claimed"
    readonly turn: BranchReceiptTurn
    readonly recovery: BranchReceiptRecovery
  }

/** Read a single snapshot. Never substitute the latest operator turn for the delegated one. */
export function branchReceipt(state: ConversationState): BranchReceipt {
  return backend.branchReceipt<BranchReceipt>(state)
}
