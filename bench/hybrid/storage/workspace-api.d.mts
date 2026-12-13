import type { WorkspaceObjectAPI } from "../../../runtime/stow/workspace.mjs"

/** Writer phases only need the conditional object API. */
export function workspacePhase(
  api: WorkspaceObjectAPI,
  name: `workspace-${"try-native-writer" | "inspect-native-writer" | "publish-native-edits" | "abort-native-writer" | "cancel-unissued-native-writer"}`,
  payload: Record<string, unknown>,
): Promise<unknown>
