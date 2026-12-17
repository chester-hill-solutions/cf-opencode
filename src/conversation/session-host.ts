import type { StartupMetadata, StartupSource } from "./startup-context"
import { verifyAccountingPolicy } from "../accounting-policy"
import type { makeClient } from "../opencode"
import type { ConversationState } from "../state"
import type { EmbeddedNativeChecks } from "./turn-native-check"
import { prepareWorkspaceRepositoryImport } from "./repository-import"

/** Selected by the host at construction. HTTP callers cannot switch the owner of a session. */
export interface EmbeddedSessionHost {
  /** Server-pinned identity for alarm wakes without a forwarded request. */
  conversationKey?: string
  harness: {
    use: UseSession
    submit(text: string, options: { session: string; operationId: string }): Promise<{ session: string; operationId: string }>
  }
  /** Verify the workspace revision persisted by the tools before returning success. */
  capture(state: ConversationState): Promise<boolean>
  nativeChecks?: EmbeddedNativeChecks
  /** In-process only. Never install this through the container agent-tool bridge. */
  installSlackHistory?: (plugin: import("./slack-retrieval").SlackHistoryPlugin) => void
}

export function sessionKey(ctx: DurableObjectState, embedded?: EmbeddedSessionHost) {
  return ctx.id.name ?? embedded?.conversationKey
}

export const dispatchPromptID = (operationID: string) => `msg_${operationID}`

export function embeddedHistory(host: Pick<EmbeddedSessionHost, "installSlackHistory"> | undefined,
  storage: DurableObjectStorage, env: import("../env").Env) {
  if (!host?.installSlackHistory) return
  return { storage, env, install: host.installSlackHistory.bind(host) }
}

export type UseSession = <T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>, recoverOnRejection?: boolean) => Promise<T>

export function repositoryImportPreparation(options: Parameters<typeof prepareWorkspaceRepositoryImport>[0]): () => Promise<void> {
  return () => prepareWorkspaceRepositoryImport(options)
}

interface SessionOperations {
  use: UseSession
  warm: UseSession
  prepare(): Promise<void>
  prepareWorkspaceRepository?(): Promise<void>
  beforeDispatch(): Promise<void>
  submit(sessionID: string, text: string, operationID: string, source?: StartupSource): Promise<void>
  available(): boolean
}

export function sessionOperations(embedded: EmbeddedSessionHost | undefined, native: Omit<SessionOperations, "submit"> & { metadata: StartupMetadata }, checkInternet: () => Promise<void>): SessionOperations {
  if (!embedded) return {
    ...native,
    async submit(sessionID, text, operationID, source = "http") {
      await native.use(client => client.session.prompt({ sessionID, text, delivery: "queue", id: dispatchPromptID(operationID),
        metadata: native.metadata(sessionID, operationID, source) }))
    },
  }
  const { harness } = embedded
  const use: UseSession = async fn => { await checkInternet(); return harness.use(fn) }
  const verify = () => use(async client => verifyAccountingPolicy(client))
  const prepare = async () => {
    await checkInternet()
    await native.prepareWorkspaceRepository?.()
    await verify()
  }
  return {
    use, warm: use, prepare, beforeDispatch: prepare,
    async submit(sessionID, text, operationID) {
      await checkInternet()
      const receipt = await harness.submit(text, { session: sessionID, operationId: operationID })
      if (receipt.session !== sessionID || receipt.operationId !== operationID) {
        throw new Error("OpenCode acknowledged a different session or operation")
      }
      // accepted:false acknowledges an already submitted ID. The observer reads
      // the original operation's terminal events before it can release the hold.
    },
    available: () => true,
  }
}
