import { parseWorkspacePatchRevision, type WorkspacePatchRevision } from "./workspace-patch"

export const WORKSPACE_REVIEW_CHANGES_PATH = "/workspace/review/changes"
export const WORKSPACE_CHANGE_BYTES = 128 * 1024
export const WORKSPACE_CHANGE_LIMIT = 100

const statuses = ["added", "modified", "deleted", "type_changed"] as const
const categories = ["test", "configuration", "other"] as const

export interface WorkspaceChangedFile {
  path: string
  status: typeof statuses[number]
  category: typeof categories[number]
}

export interface WorkspaceReviewChanges {
  revision: WorkspacePatchRevision
  totalFiles: number
  files: WorkspaceChangedFile[]
}

export function isHiddenPathCharacter(character: string): boolean {
  const code = character.charCodeAt(0)
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Changed files are unavailable.")
  return value as Record<string, unknown>
}

function member<T extends string>(value: unknown, options: readonly T[]): T {
  const match = options.find(option => value === option)
  if (!match) throw new Error("Changed files are unavailable.")
  return match
}

export function parseWorkspaceReviewChanges(value: unknown, expected: WorkspacePatchRevision): WorkspaceReviewChanges {
  const data = record(value), input = record(data.revision)
  const revision = parseWorkspacePatchRevision(input.base, input.commit, input.tree)
  const totalFiles = data.totalFiles
  if (revision.base !== expected.base || revision.commit !== expected.commit || revision.tree !== expected.tree ||
    typeof totalFiles !== "number" || !Number.isSafeInteger(totalFiles) || totalFiles < 0 ||
    !Array.isArray(data.files) || data.files.length !== Math.min(totalFiles, WORKSPACE_CHANGE_LIMIT)) {
    throw new Error("Changed files do not match the reviewed revision.")
  }
  const files = data.files.map((file: unknown) => {
    const entry = record(file)
    if (typeof entry.path !== "string" || !entry.path || Array.from(entry.path).some(isHiddenPathCharacter)) throw new Error("Changed files are unavailable.")
    return { path: entry.path, status: member(entry.status, statuses), category: member(entry.category, categories) }
  })
  return { revision, totalFiles, files }
}
