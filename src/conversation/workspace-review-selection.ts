import { workspaceReviewBackend as backend } from "../blood/api-workspace-review"
import type { ConversationState } from "../conversation-state"
import type { WorkspacePatchRevision } from "../workspace-patch"
import { type WorkspaceRepositoryReceipt, WorkspaceRepositoryValidationError } from "../workspace-repository"
import type { WorkspaceReviewHead } from "../workspace-review"

export function workspaceReviewSelection(params: URLSearchParams): { bindingID: string; revision: WorkspacePatchRevision } {
  const result = backend.workspaceReviewRevisionSelection({
    size: params.size,
    bindingID: params.get("bindingID"),
    base: params.get("base"),
    commit: params.get("commit"),
    tree: params.get("tree"),
  })
  const revision = result.revision
  if (!result.ok || revision === null) throw new Error(result.error)
  return { bindingID: result.bindingID, revision }
}

export function selectedReviewBinding(value: ConversationState["workspaceRepository"],
  selection: ReturnType<typeof workspaceReviewSelection>): WorkspaceRepositoryReceipt | null {
  const plan = backend.workspaceReviewSelectedBinding({
    present: value !== undefined,
    value: value === undefined ? null : value,
    bindingID: selection.bindingID,
    base: selection.revision.base,
  })
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  if (plan.kind !== "binding") return null
  return plan.binding as WorkspaceRepositoryReceipt
}

export function matchesReviewHead(head: WorkspaceReviewHead | null, revision: WorkspacePatchRevision): head is WorkspaceReviewHead {
  return backend.workspaceReviewMatchesHead({ head: head ?? null, commit: revision.commit, tree: revision.tree })
}
