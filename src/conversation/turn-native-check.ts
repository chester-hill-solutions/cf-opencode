import { turnNativeCheckBackend as backend } from "../blood/api-turn-native-check"
import { parseWorkspaceCheckRequest } from "../workspace-check"
import type { WorkspaceCheckIntent, WorkspaceCheckLocalReceipt, WorkspaceCheckRequest } from "../workspace-check"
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

type NativeCheckStatus = { status: string; requestID: string; inputRevision: string }
type NativeCheckObserved =
  | { requestID: string; inputRevision: string; status: "queued" | "claimed" | "completed" | "unknown" }
  | { requestID: string; inputRevision: string; status: "finished"; nativeOutcome: WorkspaceCheckLocalReceipt["outcome"] }
  | { requestID: string; inputRevision: string; status: "published"; publishedRevision: string; nativeOutcome: "passed" }
  | { requestID: string; inputRevision: string; status: "publication_queued" | "conflict" | "unknown"; candidateRevision: string; nativeOutcome: "passed" }
type NativeCheckObservePlan = { kind: "result"; result: NativeCheckObserved } | { kind: "proceed" }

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
    return backend.turnNativeCheckStartResult<{ requestID: string; inputRevision: string; status: WorkspaceCheckExecution["status"] }>({
      requestID: request.requestID, inputRevision: revisionID, execution,
    })
  }

  async observe(requestID: string, sessionID: string, signal?: AbortSignal): Promise<NativeCheckStatus> {
    signal?.throwIfAborted()
    const result = await this.options.admission(() => this.observeOwned(requestID, sessionID, signal))
    signal?.throwIfAborted()
    return result
  }

  async wait(requestID: string, sessionID: string, _call?: NativeToolCall, signal?: AbortSignal): Promise<NativeCheckStatus> {
    const first = await this.observe(requestID, sessionID, signal)
    if (!backend.turnNativeCheckShouldWait({ result: first })) return first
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
    const owned = backend.turnNativeCheckOwnedGate({ owner: owner ?? null, sessionID })
    if (!owned.ok) throw new Error(owned.error)
    return owner as WorkspaceCheckTurnOwner
  }

  private async observeOwned(requestID: string, sessionID: string, signal?: AbortSignal): Promise<NativeCheckObserved> {
    signal?.throwIfAborted()
    const identity = backend.turnNativeCheckRequestIdGate({ id: requestID })
    if (!identity.ok) throw new Error(identity.error)
    const active = await this.ownedRequest(requestID, sessionID)
    signal?.throwIfAborted()
    await this.options.checks.assertTurnOwner(active)
    signal?.throwIfAborted()
    const execution = await this.options.dispatcher.get(requestID)
    const job = { requestID, inputRevision: active.revisionID }
    const plan = backend.turnNativeCheckObservePlan<NativeCheckObservePlan>({
      requestID, inputRevision: active.revisionID, execution: execution ?? null,
    })
    if (plan.kind === "result") return plan.result
    const activeExecution = execution as WorkspaceCheckExecution
    return this.observeReceipt(active, activeExecution, job, signal)
  }

  private validateInput(revisionID: string, call: NativeToolCall): void {
    const gate = backend.turnNativeCheckInputGate({ revisionID, call })
    if (!gate.ok) throw new Error(gate.error)
  }

  private async activeOwner(revisionID: string, sessionID: string): Promise<{ owner: WorkspaceCheckTurnOwner; binding: WorkspaceCheckIntent["binding"] }> {
    const state = await this.options.store.get()
    const decision = backend.turnNativeCheckActiveOwner({ state, sessionID, revisionID })
    if (!decision.ok) throw new Error(decision.error)
    const binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
    return { owner: decision.owner, binding }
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
    const gate = backend.turnNativeCheckCommandGate({ stage: "start", allowed, argv })
    if (!gate.ok) throw new Error(gate.error)
  }

  private async observeReceipt(owner: WorkspaceCheckTurnOwner, execution: WorkspaceCheckExecution,
    job: { requestID: string; inputRevision: string }, signal?: AbortSignal): Promise<NativeCheckObserved> {
    signal?.throwIfAborted()
    const receipt = execution.receipt
    if (!receipt || receipt.exitCode !== 0) return { ...job, status: "unknown" }
    await this.options.checks.assertTurnOwner(owner, receipt.binding)
    const argv = await this.options.grants.command(owner, job.requestID, receipt.binding)
    signal?.throwIfAborted()
    const command = backend.turnNativeCheckCommandGate({ stage: "receipt", allowed: argv, argv: receipt.request.argv })
    if (!command.ok) throw new Error(command.error)
    await this.options.grants.assertPublication(owner, job.requestID, receipt.binding)
    signal?.throwIfAborted()
    const publication = await this.options.host.publish({
      ...job, completionSHA256: execution.completionSHA256 as string,
    })
    return backend.turnNativeCheckPublicationResult<NativeCheckObserved>({
      requestID: job.requestID, inputRevision: job.inputRevision, publication, nativeOutcome: receipt.outcome,
    })
  }
}
