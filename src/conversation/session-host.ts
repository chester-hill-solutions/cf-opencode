import type { StartupMetadata, StartupSource } from "./startup-context"
import { verifyAccountingPolicy } from "../accounting-policy"
import type { makeClient } from "../opencode"
import type { ConversationState } from "../state"
import type { EmbeddedNativeChecks } from "./turn-native-check"
import { prepareWorkspaceRepositoryImport } from "./repository-import"
import { sessionHostBackend as backend } from "../blood/api-session-host"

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

export const dispatchPromptID = (operationID: string) => backend.sessionHostNativeSubmit({ operationID }).messageId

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

function unreadableReceipt(receipt: unknown): never {
  return (receipt as { session: never }).session
}

/** Host wiring, effect order, prompt payload and receipt policy live in blood/backend/session_host.blood. */
export function sessionOperations(embedded: EmbeddedSessionHost | undefined, native: Omit<SessionOperations, "submit"> & { metadata: StartupMetadata }, checkInternet: () => Promise<void>): SessionOperations {
  const host = backend.sessionHostPlan({ embedded: Boolean(embedded) })
  if (host.mode === "native" || !embedded) return {
    ...native,
    async submit(sessionID, text, operationID, source) {
      await native.use(client => {
        const plan = backend.sessionHostNativeSubmit({ operationID, source })
        const prompt: Record<string, unknown> = {}
        for (const field of plan.fields) {
          if (field === "sessionID") prompt.sessionID = sessionID
          else if (field === "text") prompt.text = text
          else if (field === "delivery") prompt.delivery = plan.delivery
          else if (field === "id") prompt.id = plan.messageId
          else if (field === "metadata") {
            prompt.metadata = native.metadata(sessionID, operationID, plan.metadataSource as StartupSource)
          }
        }
        return client.session.prompt(prompt as Parameters<typeof client.session.prompt>[0])
      })
    },
  }
  const { harness } = embedded
  const use: UseSession = async fn => {
    await checkInternet()
    return harness.use(fn)
  }
  const prepare = async () => {
    const effects = backend.sessionHostPlan({ embedded: true }).prepareEffects
    const run = async (index: number): Promise<void> => {
      const effect = effects[index]
      if (!effect) return
      if (effect === "check_internet") await checkInternet()
      else if (effect === "prepare_workspace_repository_if_present") await native.prepareWorkspaceRepository?.()
      else if (effect === "verify_accounting_policy") {
        await harness.use(async client => verifyAccountingPolicy(client))
      }
      return run(index + 1)
    }
    await run(0)
  }
  return {
    use, warm: use, prepare, beforeDispatch: prepare,
    async submit(sessionID, text, operationID) {
      let receipt: { session: string; operationId: string } | undefined
      const run = async (index: number): Promise<void> => {
        const effect = host.submitEffects[index]
        if (!effect) return
        if (effect === "check_internet") await checkInternet()
        else if (effect === "harness_submit") {
          receipt = await harness.submit(text, { session: sessionID, operationId: operationID })
        } else if (effect === "verify_receipt") {
          const verdict = backend.sessionHostReceipt({
            receipt,
            expectedSession: sessionID,
            expectedOperationId: operationID,
          })
          if (!verdict.ok) {
            if (verdict.kind === "type_error") unreadableReceipt(receipt)
            throw new Error(verdict.error)
          }
        }
        return run(index + 1)
      }
      await run(0)
      // accepted:false acknowledges an already submitted ID. The observer reads
      // the original operation's terminal events before it can release the hold.
    },
    available: () => host.available === "true",
  }
}
