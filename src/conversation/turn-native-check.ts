import { parseWorkspaceCheckRequest } from "../workspace-check"
import type { WorkspaceCheckIntent, WorkspaceCheckRequest } from "../workspace-check"
import { CHECK_UUID } from "../workspace-check-dispatch"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import type { ConversationStore } from "../state"
import { workspaceCheckRequestID, type ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import type { NativeToolCall } from "./native-check-tools"
import type { ConversationWorkspaceChecks, EmbeddedWorkspaceCheckSource, WorkspaceCheckTurnOwner } from "./workspace-checks"
import type { OperatorNativeCheckGrants } from "./native-check-grants"
import type { EmbeddedNativeWriter } from "./turn-native-writer"

export interface NativeCheckPublication {
  requestID: string
  inputRevision: string
  completionSHA256: string
}
export type NativeCheckPublicationResult =
  | { status: "committed"; revisionID: string }
  | { status: "publication_queued" | "conflict" | "unknown"; candidateRevision: string }

export interface EmbeddedNativeChecks {
  source: EmbeddedWorkspaceCheckSource
  writer?: EmbeddedNativeWriter
  publish(receipt: NativeCheckPublication): Promise<NativeCheckPublicationResult>
  connect(port: TurnNativeChecks): void
}

export type { NativeToolCall } from "./native-check-tools"
interface Options {
  store: ConversationStore
  checks: ConversationWorkspaceChecks
  dispatcher: ConversationWorkspaceCheckDispatcher
  host: EmbeddedNativeChecks
  config(): { imageID: string; timeoutMs: number }
  admission<T>(operation: () => Promise<T>): Promise<T>
  grants: Pick<OperatorNativeCheckGrants, "command" | "assertPublication"> & Partial<Pick<OperatorNativeCheckGrants, "whileGranted">>
}

/** Only the trusted embedded tool adapter receives this port. */
export class TurnNativeChecks {
  constructor(private readonly options: Options) {}

  async start(revisionID: string, call: NativeToolCall, signal?: AbortSignal) {
    signal?.throwIfAborted()
    this.validateInput(revisionID, call)
    const { owner, binding } = await this.activeOwner(revisionID, call.sessionID)
    signal?.throwIfAborted()
    await this.options.checks.assertTurnOwner(owner, binding)
    signal?.throwIfAborted()
    const requestID = await this.requestIDFor(owner, call)
    const argv = await this.options.grants.command(owner, requestID, binding)
    const request = await this.requestFor(owner, binding, requestID, argv)
    await this.options.checks.exportForTurn(request, owner, async () => {
      signal?.throwIfAborted()
      await this.assertGrantCommand(owner, requestID, binding, argv)
      signal?.throwIfAborted()
    })
    signal?.throwIfAborted()
    const execution = await this.options.dispatcher.enqueueExported(request, null, signal)
    return { requestID: request.requestID, inputRevision: revisionID, status: execution.status }
  }

  async observe(requestID: string, sessionID: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const result = await this.options.admission(() => this.observeOwned(requestID, sessionID, signal))
    signal?.throwIfAborted()
    return result
  }

  async wait(requestID: string, sessionID: string, _call?: NativeToolCall, signal?: AbortSignal) {
    const first = await this.observe(requestID, sessionID, signal)
    if (first.status !== "queued" && first.status !== "claimed") return first
    const owner = await this.ownedRequest(requestID, sessionID)
    const wait = async (grant?: AbortSignal) => {
      const active = signal && grant ? AbortSignal.any([signal, grant]) : grant ?? signal
      await this.options.dispatcher.waitForCompletion(requestID, active)
      return this.observe(requestID, sessionID, active)
    }
    return this.options.grants.whileGranted ? this.options.grants.whileGranted(owner, requestID, wait) : wait()
  }

  private async ownedRequest(requestID: string, sessionID: string) {
    const owner = await this.options.checks.turnOwner(requestID)
    if (!owner || owner.sessionID !== sessionID) throw new Error("Native check belongs to another operation")
    return owner
  }

  private async observeOwned(requestID: string, sessionID: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!CHECK_UUID.test(requestID)) throw new Error("Invalid native check identity")
    const owner = await this.ownedRequest(requestID, sessionID)
    signal?.throwIfAborted()
    await this.options.checks.assertTurnOwner(owner)
    signal?.throwIfAborted()
    const execution = await this.options.dispatcher.get(requestID)
    const receipt = execution?.receipt
    const job = { requestID, inputRevision: owner.revisionID }
    if (!execution || !receipt) return { ...job, status: execution?.status ?? "unknown" }
    return this.observeReceipt(owner, execution, job, signal)
  }

  private validateInput(revisionID: string, call: NativeToolCall): void {
    if (!CHECK_UUID.test(revisionID)) throw new Error("Invalid workspace revision")
    const identities = [call.sessionID, call.messageID, call.callID]
    if (identities.some(id => typeof id !== "string" || !id.length || id.length > 256)) {
      throw new Error("Native check needs an OpenCode call identity")
    }
  }

  private async activeOwner(revisionID: string, sessionID: string): Promise<{ owner: WorkspaceCheckTurnOwner; binding: WorkspaceCheckIntent["binding"] }> {
    const state = await this.options.store.get()
    const operationID = state.budgetReservation?.reservationID
    if (!operationID || !state.turnID || state.sessionID !== sessionID) throw new Error("Native check has no active turn")
    const binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
    return { owner: { turnID: state.turnID, sessionID, operationID, revisionID }, binding }
  }

  private async requestIDFor(owner: WorkspaceCheckTurnOwner, call: NativeToolCall): Promise<string> {
    const event = JSON.stringify([owner.operationID, call.sessionID, call.messageID, call.callID])
    return workspaceCheckRequestID("embedded-native-check-v1", event)
  }

  private async requestFor(owner: WorkspaceCheckTurnOwner, binding: WorkspaceCheckIntent["binding"], requestID: string, argv: string[]): Promise<WorkspaceCheckRequest> {
    const prior = await this.options.checks.get(requestID)
    const commitOID = prior?.commitOID ?? (await this.options.host.source.head(binding)).commit
    const { imageID, timeoutMs } = this.options.config()
    return parseWorkspaceCheckRequest({ requestID, expectedBindingID: binding.bindingID, commitOID, imageID, timeoutMs, argv })
  }

  private async assertGrantCommand(owner: WorkspaceCheckTurnOwner, requestID: string, binding: WorkspaceCheckIntent["binding"], argv: string[]): Promise<void> {
    const allowed = await this.options.grants.command(owner, requestID, binding)
    if (JSON.stringify(allowed) !== JSON.stringify(argv)) throw new Error("Native check command is not server-pinned")
  }

  private async observeReceipt(owner: WorkspaceCheckTurnOwner, execution: WorkspaceCheckExecution,
    job: { requestID: string; inputRevision: string }, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const receipt = execution.receipt
    if (!receipt?.cleanupConfirmed || !execution.completionSHA256) return { ...job, status: "unknown" }
    if (receipt.outcome !== "passed") return { ...job, status: "finished", nativeOutcome: receipt.outcome }
    if (receipt.exitCode !== 0) return { ...job, status: "unknown" }
    await this.options.checks.assertTurnOwner(owner, receipt.binding)
    const argv = await this.options.grants.command(owner, job.requestID, receipt.binding)
    signal?.throwIfAborted()
    assertGrantedCommand(argv, receipt.request.argv)
    await this.options.grants.assertPublication(owner, job.requestID, receipt.binding)
    signal?.throwIfAborted()
    const publication = await this.options.host.publish({ ...job, completionSHA256: execution.completionSHA256 })
    if (publication.status === "committed") return { ...job, status: "published", publishedRevision: publication.revisionID, nativeOutcome: receipt.outcome }
    return { ...job, status: publication.status, candidateRevision: publication.candidateRevision, nativeOutcome: receipt.outcome }
  }
}

function assertGrantedCommand(argv: readonly string[], requested: readonly string[]) {
  if (JSON.stringify(argv) !== JSON.stringify(requested)) throw new Error("Native check grant changed")
}
