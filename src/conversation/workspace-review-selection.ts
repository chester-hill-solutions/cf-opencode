import type { ConversationState } from "../conversation-state"
import { parseWorkspacePatchRevision, type WorkspacePatchRevision } from "../workspace-patch"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceReviewHead } from "../workspace-review"

export function workspaceReviewSelection(params: URLSearchParams) {
  const bindingID = params.get("bindingID")
  if (params.size !== 4 || !bindingID) throw new Error("Missing review binding")
  return { bindingID, revision: parseWorkspacePatchRevision(params.get("base"), params.get("commit"), params.get("tree")) }
}

export function selectedReviewBinding(value: ConversationState["workspaceRepository"], { bindingID, revision }: ReturnType<typeof workspaceReviewSelection>) {
  if (value?.status !== "bound" || value.bindingID !== bindingID || value.baseCommit !== revision.base) return null
  return parseWorkspaceRepositoryReceipt(value)
}

export function matchesReviewHead(head: WorkspaceReviewHead | null, revision: WorkspacePatchRevision): head is WorkspaceReviewHead {
  return !!head && head.commit === revision.commit && head.tree === revision.tree
}
