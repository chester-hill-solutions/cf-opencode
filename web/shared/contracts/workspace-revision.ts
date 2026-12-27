import { uuid } from "../../../src/workspace-fields"
import type { WorkspaceRevisionSelection } from "../../../src/workspace-revision"
import { parseWorkspacePatchRevision } from "./workspace-patch"


export function parseWorkspaceRevision(value: unknown): WorkspaceRevisionSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing revision metadata.")
  const input = value as Record<string, unknown>
  const { bindingID, base, commit, tree, remoteHead } = input
  if (Object.keys(input).length !== 5 || typeof bindingID !== "string" || !uuid.test(bindingID)) {
    throw new Error("Invalid revision binding.")
  }
  const revision = parseWorkspacePatchRevision(base, commit, tree)
  if (remoteHead === null) return { bindingID, ...revision, remoteHead }
  const { commit: remote } = parseWorkspacePatchRevision(base, remoteHead, tree)
  return { bindingID, ...revision, remoteHead: remote }
}
