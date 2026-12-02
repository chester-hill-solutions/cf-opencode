import { createWorkspaceToolsPlugin as createScopedWorkspaceTools, type WorkspaceToolsPluginOptions } from "../../../src/conversation/workspace-file-tools"

export { workspaceToolNames, WORKSPACE_TOOL_LIMITS } from "../../../src/conversation/workspace-file-tools"

export const WORKSPACE_TEST_GRANT = Object.freeze(["src/index.ts", "test/ledger-bom-crlf.test.ts"])

export function createWorkspaceToolsPlugin(options: Omit<WorkspaceToolsPluginOptions, "readPaths" | "writePaths"> & {
  readPaths?: readonly string[]
  writePaths?: readonly string[]
}) {
  return createScopedWorkspaceTools({ ...options,
    readPaths: options.readPaths ?? WORKSPACE_TEST_GRANT,
    writePaths: options.writePaths ?? WORKSPACE_TEST_GRANT,
  })
}
