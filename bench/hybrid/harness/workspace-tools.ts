import type { ConversationState, ConversationStore } from "../../../src/state"
import type { ScopedToolPlugin } from "../../../src/conversation/native-check-tools"
import { dispatchedWorkspaceOperation, createWorkspaceToolsPlugin as createScopedWorkspaceTools, type WorkspaceToolsPluginOptions } from "../../../src/conversation/workspace-file-tools"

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

type History = readonly { id: string; type: string }[]
type WorkspaceOptions = Parameters<typeof createWorkspaceToolsPlugin>[0]
type Transform = Parameters<ScopedToolPlugin["setup"]>[0]["tool"]["transform"]
type Host = {
  session: { context(input: { sessionID: string }): Promise<History> }
  tool: { transform(register: Parameters<Transform>[0]): Promise<unknown> }
}

// OpenCodeHarness.submit assigns msg_<operationId>. A session can span many
// operations, so require the assistant after the exact current user prompt.
function ownsAssistant(messages: History, operationID: string, assistantID: string) {
  let found = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || message.type === "idle") return false
    if (message.type === "user") return found && message.id === `msg_${operationID}`
    if (message.type === "assistant" && message.id === assistantID) found = true
  }
  return false
}

function activeEditTurn(state: ConversationState, sessionID: string, operationID: string) {
  const turn = state.turns?.find(row => row.id === state.turnID)
  if (!turn || turn.sessionID !== sessionID || turn.reservationID !== operationID || turn.cancellation?.requested) return undefined
  if (state.phase !== "running" && state.phase !== "admitting") return undefined
  return ["running", "dispatched"].includes(turn.state) ? turn.id : undefined
}

/** Embedded edits require both host history and an active Conversation dispatch. */
export function dispatchedWorkspaceTools({ store, ...options }: Omit<WorkspaceOptions, "operationID" | "editTurnID"> & {
  store: Pick<ConversationStore, "get">
}) {
  return {
    id: "aboiteau.hybrid-workspace-tools",
    async setup(ctx: Host) {
      const plugin = createWorkspaceToolsPlugin({
        ...options,
        operationID: async call => dispatchedWorkspaceOperation(await store.get(), call),
        async editTurnID(call, operationID, tx) {
          if (!tx && !ownsAssistant(await ctx.session.context({ sessionID: call.sessionID }), operationID, call.messageID)) {
            throw new Error("Workspace edit does not belong to the dispatched prompt")
          }
          // Read the owner in the same transaction as the discard so cancellation
          // or replacement invalidates the write even on a transaction retry.
          const state = tx ? await tx.get<ConversationState>("state") : await store.get()
          if (!state) throw new Error("Workspace edit no longer authorized")
          const turnID = activeEditTurn(state, call.sessionID, operationID)
          if (!turnID || dispatchedWorkspaceOperation(state, call) !== operationID) {
            throw new Error("Workspace edit no longer authorized")
          }
          return turnID
        },
      })
      await plugin.setup({ tool: { async transform(register) { await ctx.tool.transform(register) } } })
    },
  }
}
