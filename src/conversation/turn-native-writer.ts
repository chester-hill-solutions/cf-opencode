import { policyBackend as backend } from "../blood/api-policy"
import type { ConversationStore, KeyValueStorage } from "../state"
import { parseWorkspaceCheckRequest, type WorkspaceCheckRequest } from "../workspace-check"
import { verifyWorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { nativePlan, OperatorNativeCheckGrantDenied, type OperatorNativeCheckGrants } from "./native-check-grants"
import type { NativeExecutionSample, NativeExecutionUsage } from "./native-execution-usage"
import { nativeWriterUsageSample } from "./native-writer-settlement"
import type { NativeToolCall } from "./native-check-tools"
import { workspaceCheckRequestID } from "./workspace-check-dispatcher"
import type { EmbeddedWorkspaceCheckSource, WorkspaceCheckTurnOwner } from "./workspace-check-source"

export interface NativeWriterJob {
  requestID: string
  candidateRevision: string
  inputRevision: string
  owner: WorkspaceCheckTurnOwner
  binding: WorkspaceRepositoryReceipt
  paths: string[]
  request: WorkspaceCheckRequest
  snapshotSHA256: string
  treeOID: string
}

export type NativeWriterObservation =
  | { status: "queued" | "running" | "unknown" }
  | { status: "stopped"; outcome: "passed" | "failed" }
  | { status: "settling"; decision: "publish" | "discard" }
  | { status: "published"; revisionID: string }
  | { status: "conflict"; candidateRevision: string }
  | { status: "discarded" }

export interface NativeWriterCandidateInspection {
  status: "unverified"
  candidateRevision: string
  parentRevision: string
  changes: Array<{ path: string; change: "added" | "modified" | "mode_changed" | "deleted"; bytes?: number }>
  omitted: number
}

/** Private adapter. start only enqueues. A collector must acquire claim before launch.
 * observe reconciles a lost settlement acknowledgement against Stow before returning.
 * settle verifies the immutable machine output, stopped VM and Stow fence on every use. */
export interface EmbeddedNativeWriter {
  connect(port: TurnNativeWriter): void
  start(job: NativeWriterJob): Promise<void>
  /** Cancel only a prepared Stow reservation with affirmative proof that no machine was issued. */
  cancelUnissued(job: NativeWriterJob, identity: NativeWriterHandoffIdentity): Promise<boolean>
  observe(job: NativeWriterJob): Promise<NativeWriterObservation>
  inspect(job: NativeWriterJob): Promise<NativeWriterCandidateInspection>
  settle(job: NativeWriterJob, outcome: "publish" | "discard"): Promise<NativeWriterObservation>
}

interface Options {
  storage: KeyValueStorage
  store: Pick<ConversationStore, "get">
  source: EmbeddedWorkspaceCheckSource
  host: EmbeddedNativeWriter
  config(): { imageID: string; timeoutMs: number }
  grants: Pick<OperatorNativeCheckGrants, "writeGrant" | "assertWritePublication"> & Partial<Pick<OperatorNativeCheckGrants, "whileGranted">>
  usage?: Pick<NativeExecutionUsage, "record">
  admission<T>(operation: () => Promise<T>): Promise<T>
}

type WriterStatus = "queued" | "running" | "unknown" | "published" | "finished" | "conflict"
interface Result {
  status: WriterStatus
  requestID: string
  inputRevision: string
  publishedRevision?: string
  candidateRevision?: string
  nativeOutcome?: "passed" | "failed" | "revoked" | "stale"
}
interface Row {
  job: NativeWriterJob
  claimed: boolean
  enqueued: boolean
  handoff?: { collectorID: string; claimNonce: string; phase: "preparing" | "ready" | "cancelling" | "cancelled" }
  legacyHandoffReady?: true
  decision?: "publish" | "failed" | "revoked"
  result?: Result
  notStartedResult?: Result
}
type HandoffTransition = { ok: true; handoff: NonNullable<Row["handoff"]> } | { ok: false; error: string }
type ClaimDecision = { ok: true; proceed: boolean } | { ok: false; error: string }
type PinnedUnresolved = { ok: true; unresolved: boolean } | { ok: false; error: string }
type ObservedResult = { result: Result; terminal: boolean }

export interface NativeWriterHandoffIdentity {
  collectorID: string
  claimNonce: string
}

function rowKey(id: string) {
  backend.turnNativeWriterAssert("identity", backend.turnNativeWriterRequestIdValid({ id: `${id}` }))
  return "nativeWriterJob:v1:" + id
}

function result(job: NativeWriterJob, status: WriterStatus, fields: Partial<Result> = {}): Result {
  return { requestID: job.requestID, inputRevision: job.inputRevision, status, ...fields }
}

function reduceHandoff(handoff: NonNullable<Row["handoff"]>, event: "prepared" | "cancelRequested" | "cancelConfirmed"):
  NonNullable<Row["handoff"]> {
  const transition = backend.turnNativeWriterReduceHandoff<HandoffTransition>({ handoff, event })
  if (!transition.ok) throw new Error(transition.error)
  return transition.handoff
}

/** One durable native job per operator grant. All authority transitions share the admission lock. */
export class TurnNativeWriter {
  constructor(private readonly options: Options) {}

  async start(revisionID: string, call: NativeToolCall, signal?: AbortSignal): Promise<Result> {
    signal?.throwIfAborted()
    backend.turnNativeWriterAssert("call", backend.turnNativeWriterCallValid({ revisionID, call }))
    return this.options.admission(async () => {
      const state = await this.options.store.get()
      const operationID = state.budgetReservation?.reservationID
      const turn = Boolean(state.turnID)
      backend.turnNativeWriterAssert("active", turn, Boolean(operationID), turn && !!operationID && state.sessionID === call.sessionID)
      const owner = { sessionID: call.sessionID, turnID: state.turnID as string, operationID: operationID as string, revisionID }
      const requestID = await workspaceCheckRequestID("embedded-native-writer-v1", JSON.stringify([owner.turnID, operationID, call.sessionID, call.messageID, call.callID]))
      const binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
      const paths = await this.options.grants.writeGrant(owner, requestID, binding)
      signal?.throwIfAborted()
      const row = await this.options.storage.get<Row>(rowKey(requestID)) ?? await this.prepare(requestID, owner, binding, paths)
      this.assertIntent(row.job, owner, paths)
      if (row.notStartedResult) return this.finishNotStarted(row, row.notStartedResult)
      return this.enqueue(row, signal)
    })
  }

  private assertIntent(job: NativeWriterJob, owner: WorkspaceCheckTurnOwner, paths: readonly string[]): void {
    const revision = job.inputRevision === owner.revisionID
    const operation = revision && job.owner.operationID === owner.operationID
    const session = operation && job.owner.sessionID === owner.sessionID
    const turn = session && job.owner.turnID === owner.turnID
    backend.turnNativeWriterAssert("intent", revision, operation, session, turn,
      turn && JSON.stringify(job.paths) === JSON.stringify(paths))
  }

  private async enqueue(row: Row, signal?: AbortSignal): Promise<Result> {
    if (row.result) return row.result
    const enqueued = !!row.enqueued
    if (backend.turnNativeWriterEnqueue(enqueued, !enqueued && !!row.claimed)) {
      try {
        await this.recordUsage(row.job, { state: "pending" })
        signal?.throwIfAborted()
        await this.options.host.start(row.job)
      }
      catch { return result(row.job, "unknown") }
      row.enqueued = true
      await this.save(row)
    }
    return result(row.job, row.claimed ? "running" : "queued")
  }

  private async prepare(requestID: string, owner: WorkspaceCheckTurnOwner, binding: WorkspaceRepositoryReceipt, paths: readonly string[]) {
    const verified = await verifyWorkspaceCheckSnapshot(await this.options.source.snapshot(owner.revisionID, binding))
    backend.turnNativeWriterAssert("snapshot", JSON.stringify(verified.workspaceRepository) === JSON.stringify(binding))
    const request = parseWorkspaceCheckRequest({ requestID, expectedBindingID: binding.bindingID, commitOID: verified.commit,
      ...this.machineConfig(), argv: [...nativePlan] })
    const job = { requestID, inputRevision: owner.revisionID, candidateRevision: crypto.randomUUID(), owner, binding,
      paths: [...paths], request, treeOID: verified.tree, snapshotSHA256: verified.snapshotSHA256 }
    const row: Row = { job, claimed: false, enqueued: false }
    await this.save(row)
    return row
  }

  private machineConfig() {
    const { imageID, timeoutMs } = this.options.config()
    return { imageID, timeoutMs }
  }

  /** Trusted collector only. The optional identity makes only the prepare handoff retryable. */
  async claim(requestID: string, dispatch: (job: NativeWriterJob) => Promise<void | "queued" | "stale">,
    handoffIdentity?: NativeWriterHandoffIdentity): Promise<boolean> {
    return this.options.admission(() => this.claimInAdmission(requestID, dispatch, handoffIdentity))
  }

  private async claimInAdmission(requestID: string, dispatch: (job: NativeWriterJob) => Promise<void | "queued" | "stale">,
    identity?: NativeWriterHandoffIdentity): Promise<boolean> {
    const row = await this.load(requestID)
    if (!this.claimCanProceed(row, identity)) return false
    if (!await this.authorized(row.job)) return this.rejectUnauthorizedClaim(row)
    await this.persistClaimStart(row, identity)
    return this.prepareHandoff(row, dispatch)
  }

  private claimCanProceed(row: Row, identity?: NativeWriterHandoffIdentity): boolean {
    const result = backend.turnNativeWriterClaimDecision<ClaimDecision>({
      row: { result: row.result, decision: row.decision, handoff: row.handoff, claimed: row.claimed },
      identity: identity ?? null,
    })
    if (!result.ok) throw new Error(result.error)
    return result.proceed
  }

  private async rejectUnauthorizedClaim(row: Row): Promise<boolean> {
    if (row.handoff?.phase === "preparing") return this.cancelPreparingHandoff(row)
    await this.finishNotStarted(row, result(row.job, "finished", { nativeOutcome: "revoked" }))
    return false
  }

  private async cancelPreparingHandoff(row: Row): Promise<boolean> {
    const handoff = row.handoff
    if (!handoff || handoff.phase !== "preparing") return false
    row.handoff = reduceHandoff(handoff, "cancelRequested")
    row.decision ??= "revoked"
    await this.save(row)
    return this.completeHandoffCancellation(row)
  }

  private async completeHandoffCancellation(row: Row): Promise<boolean> {
    const handoff = row.handoff
    if (!handoff || handoff.phase !== "cancelling") return false
    const cancelled = await this.options.host.cancelUnissued(row.job, handoff).catch(() => false)
    if (!cancelled) return this.reconcileCancelledOrIssuedHandoff(row)
    if (row.handoff?.phase !== "cancelling") return false
    row.handoff = reduceHandoff(row.handoff, "cancelConfirmed")
    await this.save(row)
    await this.finishNotStarted(row, result(row.job, "finished", { nativeOutcome: "revoked" }))
    return false
  }

  private async reconcileCancelledOrIssuedHandoff(row: Row): Promise<boolean> {
    const seen = await this.options.host.observe(row.job).catch((): NativeWriterObservation => ({ status: "unknown" }))
    if (seen.status === "stopped") await this.settleStopped(row, seen.outcome)
    else if (seen.status === "settling") await this.finishAcceptedDecision(row, seen.decision)
    else if (seen.status === "discarded") await this.observed(row, seen)
    return false
  }

  private async persistClaimStart(row: Row, identity?: NativeWriterHandoffIdentity): Promise<void> {
    if (row.handoff) return
    row.claimed = true
    if (identity) row.handoff = { ...identity, phase: "preparing" }
    // Persist the stable identity before the idempotent prepare-only Stow handoff.
    await this.save(row)
  }

  private async prepareHandoff(row: Row, dispatch: (job: NativeWriterJob) => Promise<void | "queued" | "stale">): Promise<boolean> {
    const outcome = await dispatch(row.job)
    if (outcome === "queued" || outcome === "stale") return this.resetUnreservedClaim(row, outcome)
    if (row.handoff) row.handoff = reduceHandoff(row.handoff, "prepared")
    else row.legacyHandoffReady = true
    await this.save(row)
    return true
  }

  private async resetUnreservedClaim(row: Row, outcome: "queued" | "stale"): Promise<boolean> {
    // The adapter proved that no machine launched and no workspace fence was acquired.
    row.claimed = false
    delete row.handoff
    if (outcome === "stale") await this.finishNotStarted(row, result(row.job, "finished", { nativeOutcome: "stale" }))
    else await this.save(row)
    return false
  }

  /** A private adapter may replay its stored bundle only after this durable issuance boundary. */
  async handoffReady(requestID: string, claim: NativeWriterHandoffIdentity): Promise<boolean> {
    return this.options.admission(async () => {
      const row = await this.load(requestID)
      return backend.turnNativeWriterHandoffReady({
        row: { claimed: row.claimed, result: row.result, handoff: row.handoff }, claim,
      })
    })
  }

  /** The cancelling phase is durable and can never transition to ready. This
   * read also works when the coordinator already owns the admission lock. */
  async cancellationFenced(requestID: string, claim: NativeWriterHandoffIdentity): Promise<boolean> {
    const row = await this.load(requestID)
    return backend.turnNativeWriterCancellationFenced({ row: { handoff: row.handoff }, claim })
  }

  private async callerJob(requestID: string, sessionID: string) {
    const [row, state] = await Promise.all([this.load(requestID), this.options.store.get()])
    const session = row.job.owner.sessionID === sessionID
    const active = session && state.sessionID === sessionID
    const turn = active && row.job.owner.turnID === state.turnID
    backend.turnNativeWriterAssert("owner", session, active, turn,
      turn && row.job.owner.operationID === state.budgetReservation?.reservationID)
    return row
  }

  async observe(requestID: string, sessionID: string, signal?: AbortSignal): Promise<Result> {
    signal?.throwIfAborted()
    return this.options.admission(async () => this.reconcileOwned(await this.callerJob(requestID, sessionID), signal))
  }

  /** Inspection never reconciles or dispatches a disposition. */
  async inspect(requestID: string, sessionID: string): Promise<NativeWriterCandidateInspection> {
    return this.options.admission(async () => {
      const row = await this.callerJob(requestID, sessionID)
      await this.assertInspectable(row)
      const summary = await this.options.host.inspect(row.job)
      if (summary.candidateRevision !== row.job.candidateRevision || summary.parentRevision !== row.job.inputRevision) {
        throw new Error("Native candidate changed")
      }
      const current = await this.callerJob(requestID, sessionID)
      if (JSON.stringify(current.job) !== JSON.stringify(row.job)) throw new Error("Native candidate changed")
      await this.assertInspectable(current)
      return summary
    })
  }

  private async assertInspectable({ job, decision, result }: Row) {
    if (result || !await this.authorized(job)) throw new Error("Native candidate inspection is no longer authorized")
    if (decision !== "publish") throw new Error("Native candidate inspection unavailable")
    const head = await this.options.source.head(job.binding)
    if (head.revisionID !== job.inputRevision && head.revisionID !== job.candidateRevision) {
      throw new Error("Native candidate superseded")
    }
  }

  /** Exact owner-keyed unresolved lookup for the terminal lifecycle fence. */
  async hasUnresolvedJob(requestID: string, owner: { turnID: string; sessionID: string; operationID: string }): Promise<boolean> {
    if (!backend.turnNativeWriterRequestIdValid({ id: requestID })) return false
    // Distinguish a genuinely absent row (preparation failed before issuance)
    // from a corrupt row stored under this exact key. load() intentionally
    // treats both an absent row and an embedded requestID mismatch as
    // unavailable, which is too permissive for a terminal ownership fence.
    const stored = await this.options.storage.get<unknown>(rowKey(requestID))
    if (stored === undefined) return false
    const result = backend.turnNativeWriterPinnedUnresolved<PinnedUnresolved>({ stored, requestID, owner })
    if (!result.ok) throw new Error(result.error)
    return result.unresolved
  }

  /** Called only by the trusted Stow host after storing a validated immutable collector proof. */
  async recordMachineUsage(requestID: string, proof: unknown, machineIdentitySHA256: string): Promise<void> {
    const row = await this.load(requestID)
    backend.turnNativeWriterAssert("usage", row.job.requestID === requestID)
    const sample = nativeWriterUsageSample(row.job, proof, machineIdentitySHA256)
    if (sample) await this.recordUsage(row.job, sample)
  }

  /** Allows a trusted collector to reconcile a stopped machine even after the owning turn ends. */
  async reconcile(requestID: string): Promise<Result> {
    return this.options.admission(async () => this.reconcileOwned(await this.load(requestID)))
  }

  async wait(requestID: string, sessionID: string, _call?: NativeToolCall, signal?: AbortSignal): Promise<Result> {
    const until = Date.now() + 25_000
    const first = await this.observe(requestID, sessionID, signal)
    if (!backend.turnNativeWriterPending(first.status === "queued", first.status === "running")) return first
    const { job } = await this.callerJob(requestID, sessionID)
    const poll = async (grant?: AbortSignal): Promise<Result> => {
      const active = signal && grant ? AbortSignal.any([signal, grant]) : grant ?? signal
      const next = async (): Promise<Result> => {
        active?.throwIfAborted()
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer)
            active?.removeEventListener("abort", done)
            resolve()
          }
          const timer = setTimeout(done, 250)
          active?.addEventListener("abort", done, { once: true })
        })
        const current = await this.observe(requestID, sessionID, active)
        if (!backend.turnNativeWriterPending(current.status === "queued", current.status === "running") || Date.now() >= until) return current
        return next()
      }
      return next()
    }
    return this.options.grants.whileGranted ? this.options.grants.whileGranted(job.owner, requestID, poll) : poll()
  }

  private async reconcileOwned(row: Row, signal?: AbortSignal): Promise<Result> {
    signal?.throwIfAborted()
    if (row.notStartedResult) return this.finishNotStarted(row, row.notStartedResult)
    if (row.result) return row.result
    const terminal = await this.reconcileHandoffFence(row)
    if (terminal) return terminal
    const isAuthorized = await this.authorized(row.job)
    if (backend.turnNativeWriterRevoke(!!row.claimed, isAuthorized)) return this.finishNotStarted(row, result(row.job, "finished", { nativeOutcome: "revoked" }))
    if (await this.reconcileRevokedPreparing(row, isAuthorized)) return row.result ?? result(row.job, "unknown")
    return this.reconcileObservation(row, signal)
  }

  private async reconcileHandoffFence(row: Row): Promise<Result | undefined> {
    if (row.handoff?.phase === "cancelled") return this.finishNotStarted(row, result(row.job, "finished", { nativeOutcome: "revoked" }))
    if (row.handoff?.phase !== "cancelling") return undefined
    await this.completeHandoffCancellation(row)
    return row.result ?? result(row.job, "unknown")
  }

  private async reconcileRevokedPreparing(row: Row, isAuthorized: boolean): Promise<boolean> {
    const preparing = row.handoff?.phase === "preparing"
    if (!backend.turnNativeWriterCancel(preparing, isAuthorized, preparing && !isAuthorized && !!row.decision)) return false
    await this.cancelPreparingHandoff(row)
    return true
  }

  private async reconcileObservation(row: Row, signal?: AbortSignal): Promise<Result> {
    const job = row.job
    const seen = await this.options.host.observe(job).catch((): NativeWriterObservation => ({ status: "unknown" }))
    signal?.throwIfAborted()
    if (this.hasUnidentifiedUncertainClaim(row, seen)) return result(job, "unknown")
    if (!row.claimed) return result(job, seen.status === "queued" ? "queued" : "unknown")
    if (seen.status === "settling") return this.finishAcceptedDecision(row, seen.decision)
    if (seen.status !== "stopped") return this.observed(row, seen)
    return this.settleStopped(row, seen.outcome, signal)
  }

  private hasUnidentifiedUncertainClaim(row: Row, seen: NativeWriterObservation): boolean {
    const claimed = !!row.claimed
    const handoff = claimed && !!row.handoff
    const legacy = claimed && !handoff && !!row.legacyHandoffReady
    const inspect = claimed && !handoff && !legacy
    const stopped = inspect && seen.status === "stopped"
    return backend.turnNativeWriterUncertain([claimed, handoff, legacy, stopped,
      inspect && !stopped && seen.status === "settling"])
  }

  private async settleStopped(row: Row, outcome: "passed" | "failed", signal?: AbortSignal) {
    const allowed = await this.authorized(row.job)
    signal?.throwIfAborted()
    const decision = backend.turnNativeWriterStoppedDecision({
      priorDecision: row.decision ?? null, allowed, outcome,
    }) as Row["decision"] & ("publish" | "failed" | "revoked")
    if (row.decision !== decision) { row.decision = decision; await this.save(row) }
    signal?.throwIfAborted()
    return this.settle(row, decision === "publish" ? "publish" : "discard")
  }

  private async finishAcceptedDecision(row: Row, decision: "publish" | "discard") {
    // The storage authority has accepted the exact fenced stop/output witness already.
    // Recovery may finish only that durable decision, including after a later revocation.
    const decided = !!row.decision
    if (!backend.turnNativeWriterAccepted(decided, decided && row.decision === "publish", decision === "publish")) {
      return result(row.job, "unknown")
    }
    return this.settle(row, decision)
  }

  private async settle(row: Row, decision: "publish" | "discard") {
    const settled = await this.options.host.settle(row.job, decision)
      .catch((): NativeWriterObservation => ({ status: "unknown" }))
    return this.observed(row, settled)
  }

  private async observed(row: Row, seen: NativeWriterObservation): Promise<Result> {
    const observed = backend.turnNativeWriterObserved<ObservedResult>({
      row: {
        job: {
          requestID: row.job.requestID,
          inputRevision: row.job.inputRevision,
          candidateRevision: row.job.candidateRevision,
        },
        decision: row.decision,
      },
      seen,
    })
    return observed.terminal ? this.finish(row, observed.result) : observed.result
  }

  private async authorized(job: NativeWriterJob): Promise<boolean> {
    try { await this.options.grants.assertWritePublication(job.owner, job.requestID, job.binding, job.paths); return true }
    catch (error) {
      const denied = error instanceof OperatorNativeCheckGrantDenied
      if (backend.turnNativeWriterDenied(denied,
        !denied && error instanceof Error && error.message === "WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT")) return false
      throw error
    }
  }

  private async load(id: string) {
    const row = await this.options.storage.get<Row>(rowKey(id))
    backend.turnNativeWriterAssert("load", !!row, !!row && row.job.requestID === id)
    return row as Row
  }

  private save(row: Row) { return this.options.storage.put(rowKey(row.job.requestID), row) }
  private recordUsage(job: NativeWriterJob, sample: NativeExecutionSample) {
    return this.options.usage?.record(job.owner, job.requestID, sample) ?? Promise.resolve()
  }
  private async finishNotStarted(row: Row, completed: Result) {
    row.notStartedResult = completed
    await this.save(row)
    await this.recordUsage(row.job, { state: "not_started" })
    delete row.notStartedResult
    return this.finish(row, completed)
  }
  private async finish(row: Row, completed: Result) {
    row.result = completed
    await this.save(row)
    return completed
  }
}
