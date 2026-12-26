import { requireStow, stowPlan } from "../blood/api-stow-native-writer"
import { backend } from "../blood/backend"
import { CHECK_UUID } from "../workspace-check-dispatch"
import { WorkspaceCheckValidationError } from "../workspace-check"
import { verifyWorkspaceCheckSnapshot, type WorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import { inspectNativeWriterSettlement, nativeWriterUsageSample, settleNativeWriterProof, validateNativeWriterProof } from "./native-writer-settlement"
import { nativeWriterTools } from "./native-check-tools"
import { readNativeWriterProof, saveNativeWriterProof, type NativeWriterProofRef } from "./native-writer-proof-store"
import type { KeyValueStorage } from "../state"
import type { EmbeddedNativeWriter, NativeWriterHandoffIdentity, NativeWriterJob, NativeWriterObservation, TurnNativeWriter } from "./turn-native-writer"
import type { ConversationTransactionStorage } from "./mutation"

export interface StowNativeWriterStorage extends ConversationTransactionStorage {
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

type Decision = "publish" | "discard"
type Post = (operation: string, input: Record<string, unknown>) => Promise<unknown>
type Machine = Record<string, unknown> & { imageID: string; identityHash: string }
type ClaimID = { collectorID: string; claimNonce: string; identityHash: string }
type Reservation = { jobID: string; expectedRevision: string; candidateRevisionID: string; intentSHA256: string }
type Owner = Reservation & { kind: "native"; fence: number }
type Bundle = { job: NativeWriterJob; identity: Machine; reservation: Reservation; owner: Owner; claimIdentity: ClaimID }
type ClaimResult = { claimed: boolean; replayed?: boolean; bundle?: Bundle }
interface JobRow {
  job: NativeWriterJob
  machineIdentityHash: string
  status: "queued" | "claimed" | "stopped" | "settled"
  claimIdentity?: ClaimID
  bundle?: Bundle
  proof?: NativeWriterProofRef
  outcome?: "passed" | "failed"
  outcomeUnknown?: true
  decision?: Decision
  result?: NativeWriterObservation
  cancelled?: true
}

export interface StowNativeWriterOptions {
  storage: StowNativeWriterStorage
  snapshot(revision: string, binding: NativeWriterJob["binding"]): Promise<WorkspaceCheckSnapshot>
  post: Post
  /** Authenticated private collector, configured by the host. */
  collectorID: string
  machineIdentityHash: string
  onToolError?(error: unknown): Promise<void>
}

const PREFIX = "nativeWriterHost:v1:"
function key(id: string) {
  requireStow("request", CHECK_UUID.test(id))
  return PREFIX + id
}
function checkedRow(row: JobRow | undefined, id: string): JobRow {
  requireStow("row", row && row.job.requestID === id)
  return row
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) }
function sameJob(a: NativeWriterJob, b: NativeWriterJob) { return JSON.stringify(a) === JSON.stringify(b) }
function sameClaim(a: ClaimID, b: ClaimID) {
  return backend.stowNativeWriterSameClaim({ left: a, right: b })
}
type ReservationResult = { ok: true; reservation: Reservation } | { ok: false }
type OwnerResult = { ok: true; owner: Owner } | { ok: false; error: string }
function pinnedMachine(value: unknown, hash: string): value is Machine {
  return backend.stowNativeWriterPinnedMachine({ value, hash })
}
function reservationFor(job: NativeWriterJob, machine: string): Reservation {
  const result = backend.stowNativeWriterReservation<ReservationResult>({ job, machine })
  if (!result.ok) throw new WorkspaceCheckValidationError()
  return result.reservation
}
function parseOwner(slot: unknown, expected: Reservation): Owner {
  const result = backend.stowNativeWriterParseOwner<OwnerResult>({ slot, expected })
  if (!result.ok) throw new Error(result.error)
  return result.owner
}

/** The public tools receive only start/result. These collector and Stow methods belong to the trusted host. */
export class StowNativeWriterHost implements EmbeddedNativeWriter {
  private port?: TurnNativeWriter
  constructor(private readonly options: StowNativeWriterOptions) {
    requireStow("config", backend.stowNativeWriterConfigValid({
      collectorID: options.collectorID, machineIdentityHash: options.machineIdentityHash,
    }))
  }
  connect(port: TurnNativeWriter) { this.port = port }
  private coordinator() {
    requireStow("coordinator", this.port)
    return this.port
  }
  tools() { return nativeWriterTools(() => this.coordinator(), this.options.onToolError) }
  listJobs(limit = 64) { return this.options.storage.list<JobRow>({ prefix: PREFIX, limit }) }
  private async row(id: string) {
    return checkedRow(await this.options.storage.get<JobRow>(key(id)), id)
  }
  async start(job: NativeWriterJob) {
    await this.options.storage.transaction(async tx => {
      const prior = await tx.get<JobRow>(key(job.requestID))
      const action = stowPlan("start", { exists: !!prior, sameJob: !!prior && sameJob(prior.job, job) })
      if (action === "enqueue") await tx.put(key(job.requestID), { job, machineIdentityHash: this.options.machineIdentityHash, status: "queued" })
    })
  }

  async input(id: string) {
    const { job } = await this.row(id)
    const snapshot = await this.options.snapshot(job.inputRevision, job.binding)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot)
    const digest = verified.snapshotSHA256 === job.snapshotSHA256
    const tree = digest && verified.tree === job.treeOID
    stowPlan("snapshot", { digest, tree, commit: tree && verified.commit === job.request.commitOID })
    return { job, snapshot }
  }

  async claim(id: string, identity: unknown, collectorID: unknown, claimNonce: unknown): Promise<ClaimResult> {
    requireStow("collector", collectorID === this.options.collectorID && typeof claimNonce === "string" &&
      backend.stowNativeWriterValidNonce({ value: claimNonce }))
    requireStow("machine", pinnedMachine(identity, this.options.machineIdentityHash))
    const claim = { collectorID: this.options.collectorID, claimNonce, identityHash: identity.identityHash }
    const row = await this.row(id)
    if (row.cancelled) return { claimed: false }
    this.assertPinnedProfile(row, identity)
    requireStow("collector", !row.claimIdentity || sameClaim(row.claimIdentity, claim))
    const accepted = await this.coordinator().claim(id, job => this.prepareClaim(job, identity, claim), claim)
    return this.handoffResponse(id, claim, accepted)
  }

  private async persistClaimIdentity(row: JobRow, claim: ClaimID): Promise<void> {
    if (row.claimIdentity) return
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(row.job.requestID))
      requireStow("persist", current && sameJob(current.job, row.job) && !current.cancelled && !current.bundle)
      requireStow("collector", !current.claimIdentity || sameClaim(current.claimIdentity, claim))
      if (!current.claimIdentity) await tx.put(key(row.job.requestID), { ...current, claimIdentity: claim })
    })
  }

  private assertPinnedProfile(row: JobRow, identity: Machine) {
    const image = identity.imageID === row.job.request.imageID
    stowPlan("profile", { image, hash: image && identity.identityHash === row.machineIdentityHash })
  }

  private async handoffResponse(id: string, claim: ClaimID, accepted: boolean): Promise<ClaimResult> {
    const saved = await this.row(id)
    const cancelled = !!saved.cancelled
    const matchingBundle = !cancelled && !!saved.bundle && sameClaim(saved.bundle.claimIdentity, claim)
    const action = stowPlan("handoff", { cancelled, matchingBundle, accepted })
    if (action === "issue") return { claimed: true, replayed: false, bundle: saved.bundle }
    if (action === "check" && await this.coordinator().handoffReady(id, claim)) {
      return { claimed: true, replayed: true, bundle: saved.bundle }
    }
    if (action !== "decline") await this.captureUnstarted(saved)
    return { claimed: false }
  }

  private async prepareClaim(job: NativeWriterJob, identity: Machine, claim: ClaimID): Promise<void | "queued" | "stale"> {
    const row = await this.row(job.requestID)
    requireStow("active", !row.cancelled)
    const matches = sameJob(row.job, job)
    const claimChanged = matches && !!row.claimIdentity && !sameClaim(row.claimIdentity, claim)
    if (stowPlan("prepare", {
      sameJob: matches, claimChanged, bundled: matches && !claimChanged && !!row.bundle,
    }) === "skip") return
    const reservation = reservationFor(job, identity.identityHash)
    const slot = await this.options.post("workspace-try-native-writer", reservation)
    const busy = record(slot) && slot.status === "busy"
    const action = stowPlan("slot", { busy, conflict: !busy && record(slot) && slot.status === "conflict" })
    if (action !== "owner") return action
    const owner = parseOwner(slot, reservation)
    const bundle = { job, identity, claimIdentity: claim, reservation, owner }
    // One atomic row commits the handoff. A repeated nonce recovers these exact instructions.
    await this.options.storage.put(key(job.requestID), { ...row, claimIdentity: claim, bundle, status: "claimed" })
  }

  async cancelUnissued(job: NativeWriterJob, handoff: NativeWriterHandoffIdentity): Promise<boolean> {
    const row = await this.row(job.requestID)
    requireStow("cancelJob", sameJob(row.job, job))
    const claim = this.cancellationClaim(row, handoff)
    if (!claim) return false
    if (row.cancelled) return true
    if (!this.canCancelPreparedRow(row, claim) || !await this.coordinator().cancellationFenced(job.requestID, claim)) return false
    if (!row.claimIdentity) await this.persistClaimIdentity(row, claim)
    if (!await this.postCancellation(job, row.machineIdentityHash)) return false
    return this.recordCancellation(job, claim)
  }

  private cancellationClaim(row: JobRow, handoff: NativeWriterHandoffIdentity): ClaimID | undefined {
    return backend.stowNativeWriterCancellationClaim<ClaimID>({
      row: { machineIdentityHash: row.machineIdentityHash, cancelled: row.cancelled, claimIdentity: row.claimIdentity },
      handoff, collectorID: this.options.collectorID,
    }) ?? undefined
  }

  private canCancelPreparedRow(row: JobRow, claim: ClaimID): boolean {
    return backend.stowNativeWriterCanCancelPrepared({
      row: {
        proof: row.proof, result: row.result, claimIdentity: row.claimIdentity,
        bundle: row.bundle ? { claimIdentity: row.bundle.claimIdentity } : undefined, status: row.status,
      },
      claim,
    })
  }

  private async postCancellation(job: NativeWriterJob, identityHash: string): Promise<boolean> {
    const response = await this.options.post("workspace-cancel-unissued-native-writer", reservationFor(job, identityHash))
    return backend.stowNativeWriterCancelledPost({ response })
  }

  private async recordCancellation(job: NativeWriterJob, claim: ClaimID): Promise<boolean> {
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(job.requestID))
      requireStow("cancelState", current && sameJob(current.job, job) &&
        current.claimIdentity && sameClaim(current.claimIdentity, claim))
      if (current.cancelled) return
      requireStow("unissued", this.canCancelPreparedRow(current, claim))
      delete current.bundle
      await tx.put(key(job.requestID), { ...current, cancelled: true, status: "settled", result: { status: "discarded" } })
    })
    return true
  }

  private async captureUnstarted(row: JobRow) {
    if (row.status !== "queued") return
    const observed = await this.coordinator().reconcile(row.job.requestID)
    if (observed.status !== "finished") return
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(row.job.requestID))
      const queued = current?.status === "queued"
      if (stowPlan("capture", { queued, hasResult: queued && !!current.result }) === "capture") {
        await tx.put(key(row.job.requestID), { ...current, status: "settled", result: { status: "discarded" } })
      }
    })
  }

  async submitProof(id: string, nonce: string, proof: unknown) {
    const row = await this.row(id)
    const bundle = row.bundle
    requireStow("active", !row.cancelled)
    requireStow("proof", bundle && bundle.claimIdentity.claimNonce === nonce && this.matchesMachineReceipt(proof, bundle))
    if (!row.proof) requireStow("issued", await this.coordinator().handoffReady(id, bundle.claimIdentity))
    const outcome = validateNativeWriterProof(row.job, proof)
    nativeWriterUsageSample(row.job, proof, bundle.claimIdentity.identityHash)
    const ref = await saveNativeWriterProof(this.options.storage, id, proof)
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(id))
      requireStow("proofClaim", current?.bundle && sameClaim(current.bundle.claimIdentity, bundle.claimIdentity))
      const hasProof = !!current.proof
      if (stowPlan("completion", {
        hasProof, sameProof: hasProof && JSON.stringify(current.proof) === JSON.stringify(ref),
      }) === "skip") return
      const completed = { ...current, proof: ref, outcome, status: "stopped" as const }
      delete completed.outcomeUnknown
      await tx.put(key(id), completed)
    })
    await this.coordinator().recordMachineUsage(id, proof, bundle.claimIdentity.identityHash)
  }

  /** Persist an issued claim as unverified when its private collector cannot recover a result. */
  async markUnverified(id: string, claimNonce: string): Promise<boolean> {
    requireStow("collector", backend.stowNativeWriterValidNonce({ value: claimNonce }))
    return this.options.storage.transaction(tx => this.markUnverifiedRow(tx, id, claimNonce))
  }

  private async markUnverifiedRow(tx: KeyValueStorage, id: string, claimNonce: string): Promise<boolean> {
    const row = checkedRow(await tx.get<JobRow>(key(id)), id)
    const cancelled = !!row.cancelled
    const hasResult = !cancelled && !!row.result
    const hasProof = !cancelled && !hasResult && !!row.proof
    if (stowPlan("unverified", {
      cancelled, hasResult, hasProof, hasOutcome: !cancelled && !hasResult && !hasProof && !!row.outcome,
    }) === "skip") return false
    const claim = row.bundle?.claimIdentity
    const matches = backend.stowNativeWriterMatchesUnverifiedClaim({
      row: { machineIdentityHash: row.machineIdentityHash, claimIdentity: row.claimIdentity },
      claim, nonce: claimNonce, collectorID: this.options.collectorID,
    })
    requireStow("collector", matches)
    if (!row.outcomeUnknown) await tx.put(key(id), { ...row, outcomeUnknown: true })
    return true
  }

  private matchesMachineReceipt(proof: unknown, bundle: Bundle) {
    return backend.stowNativeWriterMatchesMachineReceipt({ proof, bundle })
  }

  async observe(job: NativeWriterJob): Promise<NativeWriterObservation> {
    const row = await this.row(job.requestID)
    requireStow("observe", sameJob(row.job, job))
    if (row.proof) await this.recordProofUsage(job, row)
    const unresolved = backend.stowNativeWriterUnresolved<NativeWriterObservation>({ row })
    if (unresolved) return unresolved
    if (!row.outcome) return { status: "running" }
    if (!row.decision) return { status: "stopped", outcome: row.outcome }
    const proof = await readNativeWriterProof(this.options.storage, job.requestID, row.proof)
    const seen = await inspectNativeWriterSettlement({ job, proof, decision: row.decision, post: this.options.post })
    return backend.stowNativeWriterComplete({ observation: seen }) ? this.finish(row, seen) : seen
  }

  async settle(job: NativeWriterJob, decision: Decision): Promise<NativeWriterObservation> {
    const row = await this.row(job.requestID)
    requireStow("active", !row.cancelled)
    const matches = sameJob(row.job, job)
    stowPlan("settle", { sameJob: matches, hasProof: matches && !!row.proof })
    await this.recordProofUsage(job, row)
    if (row.result) return row.result
    const proof = await readNativeWriterProof(this.options.storage, job.requestID, row.proof)
    if (row.decision) {
      const previously = await inspectNativeWriterSettlement({ job, proof, decision: row.decision, post: this.options.post })
      if (backend.stowNativeWriterComplete({ observation: previously })) return this.finish(row, previously)
      if (!this.canSettle(previously, decision)) return { status: "unknown" }
    }
    if (decision !== row.decision) {
      row.decision = decision
      await this.options.storage.put(key(job.requestID), row)
    }
    const seen = await settleNativeWriterProof({ job, proof, decision, post: this.options.post })
    return backend.stowNativeWriterComplete({ observation: seen }) ? this.finish(row, seen) : seen
  }

  private canSettle(observation: NativeWriterObservation, decision: Decision) {
    return backend.stowNativeWriterCanSettle({ observation, decision })
  }

  private async finish(row: JobRow, result: NativeWriterObservation) {
    await this.options.storage.put(key(row.job.requestID), { ...row, status: "settled", result })
    return result
  }

  private async recordProofUsage(job: NativeWriterJob, row: JobRow) {
    if (!row.proof || !row.bundle) return
    const proof = await readNativeWriterProof(this.options.storage, job.requestID, row.proof)
    await this.coordinator().recordMachineUsage(job.requestID, proof, row.bundle.claimIdentity.identityHash)
  }
}
