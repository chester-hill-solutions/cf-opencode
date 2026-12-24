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
  if (!CHECK_UUID.test(id)) throw new Error("Invalid native writer request")
  return PREFIX + id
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
    if (!backend.stowNativeWriterConfigValid({
      collectorID: options.collectorID, machineIdentityHash: options.machineIdentityHash,
    })) throw new Error("Private writer collector is not configured")
  }
  connect(port: TurnNativeWriter) { this.port = port }
  private coordinator() {
    if (!this.port) throw new Error("Native writer coordinator is unavailable")
    return this.port
  }
  tools() { return nativeWriterTools(() => this.coordinator(), this.options.onToolError) }
  listJobs(limit = 64) { return this.options.storage.list<JobRow>({ prefix: PREFIX, limit }) }
  private async row(id: string) {
    const row = await this.options.storage.get<JobRow>(key(id))
    if (!row || row.job.requestID !== id) throw new Error("Native writer job is unavailable")
    return row
  }
  async start(job: NativeWriterJob) {
    await this.options.storage.transaction(async tx => {
      const prior = await tx.get<JobRow>(key(job.requestID))
      if (prior && !sameJob(prior.job, job)) throw new Error("Native writer job identity changed")
      if (!prior) await tx.put(key(job.requestID), { job, machineIdentityHash: this.options.machineIdentityHash, status: "queued" })
    })
  }

  async input(id: string) {
    const { job } = await this.row(id)
    const snapshot = await this.options.snapshot(job.inputRevision, job.binding)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot)
    if (verified.snapshotSHA256 !== job.snapshotSHA256 || verified.tree !== job.treeOID || verified.commit !== job.request.commitOID) {
      throw new Error("Native writer snapshot changed")
    }
    return { job, snapshot }
  }

  async claim(id: string, identity: unknown, collectorID: unknown, claimNonce: unknown): Promise<ClaimResult> {
    if (collectorID !== this.options.collectorID || typeof claimNonce !== "string" ||
      !backend.stowNativeWriterValidNonce({ value: claimNonce })) {
      throw new Error("Native writer claim belongs to another collector")
    }
    if (!pinnedMachine(identity, this.options.machineIdentityHash)) throw new Error("Native writer machine differs from the trusted profile")
    const claim = { collectorID: this.options.collectorID, claimNonce, identityHash: identity.identityHash }
    const row = await this.row(id)
    if (row.cancelled) return { claimed: false }
    this.assertPinnedProfile(row, identity)
    if (row.claimIdentity && !sameClaim(row.claimIdentity, claim)) throw new Error("Native writer claim belongs to another collector")
    const accepted = await this.coordinator().claim(id, job => this.prepareClaim(job, identity, claim), claim)
    return this.handoffResponse(id, claim, accepted)
  }

  private async persistClaimIdentity(row: JobRow, claim: ClaimID): Promise<void> {
    if (row.claimIdentity) return
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(row.job.requestID))
      if (!current || !sameJob(current.job, row.job) || current.cancelled || current.bundle) {
        throw new Error("Native writer claim is no longer available")
      }
      if (current.claimIdentity && !sameClaim(current.claimIdentity, claim)) throw new Error("Native writer claim belongs to another collector")
      if (!current.claimIdentity) await tx.put(key(row.job.requestID), { ...current, claimIdentity: claim })
    })
  }

  private assertPinnedProfile(row: JobRow, identity: Machine) {
    if (identity.imageID !== row.job.request.imageID || identity.identityHash !== row.machineIdentityHash) {
      throw new Error("Native writer checker profile changed after admission")
    }
  }

  private async handoffResponse(id: string, claim: ClaimID, accepted: boolean): Promise<ClaimResult> {
    const saved = await this.row(id)
    if (saved.cancelled) return { claimed: false }
    if (saved.bundle && sameClaim(saved.bundle.claimIdentity, claim)) {
      const issued = accepted || await this.coordinator().handoffReady(id, claim)
      if (issued) return { claimed: true, replayed: !accepted, bundle: saved.bundle }
    }
    if (!accepted) await this.captureUnstarted(saved)
    return { claimed: false }
  }

  private async prepareClaim(job: NativeWriterJob, identity: Machine, claim: ClaimID): Promise<void | "queued" | "stale"> {
    const row = await this.row(job.requestID)
    if (row.cancelled) throw new Error("Native writer handoff was cancelled")
    if (!sameJob(row.job, job) || row.claimIdentity && !sameClaim(row.claimIdentity, claim)) throw new Error("Native writer claim identity changed")
    if (row.bundle) return
    const reservation = reservationFor(job, identity.identityHash)
    const slot = await this.options.post("workspace-try-native-writer", reservation)
    if (record(slot) && slot.status === "busy") return "queued"
    if (record(slot) && slot.status === "conflict") return "stale"
    const owner = parseOwner(slot, reservation)
    const bundle = { job, identity, claimIdentity: claim, reservation, owner }
    // One atomic row commits the handoff. A repeated nonce recovers these exact instructions.
    await this.options.storage.put(key(job.requestID), { ...row, claimIdentity: claim, bundle, status: "claimed" })
  }

  async cancelUnissued(job: NativeWriterJob, handoff: NativeWriterHandoffIdentity): Promise<boolean> {
    const row = await this.row(job.requestID)
    if (!sameJob(row.job, job)) throw new Error("Native writer cancellation identity changed")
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
      if (!current || !sameJob(current.job, job) || !current.claimIdentity || !sameClaim(current.claimIdentity, claim)) {
        throw new Error("Native writer cancellation state changed")
      }
      if (current.cancelled) return
      if (!this.canCancelPreparedRow(current, claim)) throw new Error("Native writer is no longer unissued")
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
      if (current?.status === "queued" && !current.result) {
        await tx.put(key(row.job.requestID), { ...current, status: "settled", result: { status: "discarded" } })
      }
    })
  }

  async submitProof(id: string, nonce: string, proof: unknown) {
    const row = await this.row(id)
    const bundle = row.bundle
    if (row.cancelled) throw new Error("Native writer handoff was cancelled")
    if (!bundle || bundle.claimIdentity.claimNonce !== nonce || !this.matchesMachineReceipt(proof, bundle)) {
      throw new Error("Native writer proof belongs to another claim")
    }
    if (!row.proof && !await this.coordinator().handoffReady(id, bundle.claimIdentity)) {
      throw new Error("Native writer handoff was never issued")
    }
    const outcome = validateNativeWriterProof(row.job, proof)
    nativeWriterUsageSample(row.job, proof, bundle.claimIdentity.identityHash)
    const ref = await saveNativeWriterProof(this.options.storage, id, proof)
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(id))
      if (!current?.bundle || !sameClaim(current.bundle.claimIdentity, bundle.claimIdentity)) throw new Error("Native writer claim changed")
      if (current.proof) {
        if (JSON.stringify(current.proof) !== JSON.stringify(ref)) throw new Error("Native writer completion changed")
        return
      }
      const completed = { ...current, proof: ref, outcome, status: "stopped" as const }
      delete completed.outcomeUnknown
      await tx.put(key(id), completed)
    })
    await this.coordinator().recordMachineUsage(id, proof, bundle.claimIdentity.identityHash)
  }

  /** Persist an issued claim as unverified when its private collector cannot recover a result. */
  async markUnverified(id: string, claimNonce: string): Promise<boolean> {
    if (!backend.stowNativeWriterValidNonce({ value: claimNonce })) {
      throw new Error("Native writer claim belongs to another collector")
    }
    return this.options.storage.transaction(tx => this.markUnverifiedRow(tx, id, claimNonce))
  }

  private async markUnverifiedRow(tx: KeyValueStorage, id: string, claimNonce: string): Promise<boolean> {
    const row = await tx.get<JobRow>(key(id))
    if (!row || row.job.requestID !== id) throw new Error("Native writer job is unavailable")
    if (row.cancelled || row.result || row.proof || row.outcome) return false
    const claim = row.bundle?.claimIdentity
    const matches = backend.stowNativeWriterMatchesUnverifiedClaim({
      row: { machineIdentityHash: row.machineIdentityHash, claimIdentity: row.claimIdentity },
      claim, nonce: claimNonce, collectorID: this.options.collectorID,
    })
    if (!matches) {
      throw new Error("Native writer claim belongs to another collector")
    }
    if (!row.outcomeUnknown) await tx.put(key(id), { ...row, outcomeUnknown: true })
    return true
  }

  private matchesMachineReceipt(proof: unknown, bundle: Bundle) {
    return backend.stowNativeWriterMatchesMachineReceipt({ proof, bundle })
  }

  async observe(job: NativeWriterJob): Promise<NativeWriterObservation> {
    const row = await this.row(job.requestID)
    if (!sameJob(row.job, job)) throw new Error("Native writer observation identity changed")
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
    if (row.cancelled) throw new Error("Native writer handoff was cancelled")
    if (!sameJob(row.job, job) || !row.proof) throw new Error("Native writer has no matching completion")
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
