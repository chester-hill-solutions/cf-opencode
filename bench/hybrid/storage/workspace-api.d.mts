import type { WorkspaceObjectAPI } from "../../../runtime/stow/workspace.mjs"

/** Read, edit and writer phases only need the conditional object API. */
export function workspacePhase(
  api: WorkspaceObjectAPI,
  name: "workspace-head" | "workspace-file" | "workspace-edit" | `workspace-${"try-native-writer" | "inspect-native-writer" | "publish-native-edits" | "abort-native-writer" | "cancel-unissued-native-writer"}`,
  payload: Record<string, unknown>,
): Promise<unknown>

export function workspacePhase(
  api: WorkspaceObjectAPI & { writeCount(): number },
  name: "workspace-inspect",
  payload: Record<string, unknown>,
): Promise<unknown>
