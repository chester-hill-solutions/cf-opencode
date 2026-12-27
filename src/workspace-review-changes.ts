/**
 * Changed-file listing validation. The validation runs in
 * blood/backend/workspace_review_changes.blood.
 */
import { workBackend as backend } from "./blood/api-work"
import type { WorkspacePatchRevision } from "./workspace-patch"

export const WORKSPACE_REVIEW_CHANGES_PATH = "/workspace/review/changes"
export const WORKSPACE_CHANGE_BYTES = 128 * 1024
export const WORKSPACE_CHANGE_LIMIT = 100

type ChangeStatus = "added" | "modified" | "deleted" | "type_changed"
type ChangeCategory = "test" | "configuration" | "other"

export interface WorkspaceChangedFile {
  path: string
  status: ChangeStatus
  category: ChangeCategory
}

export interface WorkspaceReviewChanges {
  revision: WorkspacePatchRevision
  totalFiles: number
  files: WorkspaceChangedFile[]
}

export function isHiddenPathCharacter(character: string): boolean {
  return backend.isHiddenPathCharacter(character)
}

function changeStatus(value: string): ChangeStatus {
  if (value === "added" || value === "modified" || value === "deleted" || value === "type_changed") return value
  throw new Error("Changed files are unavailable.")
}

function changeCategory(value: string): ChangeCategory {
  if (value === "test" || value === "configuration" || value === "other") return value
  throw new Error("Changed files are unavailable.")
}

export function parseWorkspaceReviewChanges(value: unknown, expected: WorkspacePatchRevision): WorkspaceReviewChanges {
  const result = backend.parseWorkspaceReviewChanges(value, expected)
  if (!result.ok) throw new Error(result.error)
  return {
    revision: { base: result.base, commit: result.commit, tree: result.tree },
    totalFiles: result.totalFiles,
    files: result.files.map((file) => ({
      path: file.path,
      status: changeStatus(file.status),
      category: changeCategory(file.category),
    })),
  }
}
