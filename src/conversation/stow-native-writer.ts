import { Buffer } from "node:buffer"
import { buildWorkspaceRevisionSnapshot } from "../workspace-revision-snapshot"
import { CHECK_UUID } from "../workspace-check-dispatch"
import { nativeWriterIntentSHA256 } from "../native-writer-intent"
import { verifyWorkspaceCheckSnapshot, type WorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import { inspectNativeWriterSettlement, nativeWriterUsageSample, reviewNativeWriterEdits, settleNativeWriterProof, validateNativeWriterProof } from "./native-writer-settlement"
import { nativeWriterTools } from "./native-check-tools"
import { readNativeWriterProof, saveNativeWriterProof, type NativeWriterProofRef } from "./native-writer-proof-store"
import type { KeyValueStorage } from "../state"
import type { EmbeddedNativeWriter, NativeWriterCandidateInspection, NativeWriterHandoffIdentity, NativeWriterJob, NativeWriterObservation, TurnNativeWriter } from "./turn-native-writer"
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
  return a.claimNonce === b.claimNonce && a.collectorID === b.collectorID && a.identityHash === b.identityHash
}
function matchesUnverifiedClaim(row: JobRow, claim: ClaimID | undefined, nonce: string, collectorID: string) {
  return Boolean(claim && claim.claimNonce === nonce && claim.collectorID === collectorID &&
    claim.identityHash === row.machineIdentityHash && row.claimIdentity && sameClaim(row.claimIdentity, claim))
}
function complete(observation: NativeWriterObservation) {
  return observation.status === "published" || observation.status === "discarded" || observation.status === "conflict"
}
function unresolvedObservation(row: JobRow): NativeWriterObservation | undefined {
  if (row.result) return row.result
  if (!row.proof) return row.outcomeUnknown ? { status: "unknown" } : { status: row.status === "queued" ? "queued" : "running" }
  if (!row.outcome) return { status: "running" }
  return undefined
}
function pinnedMachine(value: unknown, hash: string): value is Machine {
  return record(value) && value.schemaVersion === 1 && value.profile === "offline-qemu-arm64-v1" && value.accelerator === "hvf" &&
    typeof value.imageID === "string" && value.identityHash === hash
}
function reservationFor(job: NativeWriterJob, machine: string): Reservation {
  return { jobID: job.requestID, expectedRevision: job.inputRevision, candidateRevisionID: job.candidateRevision,
    intentSHA256: nativeWriterIntentSHA256({ expectedRevision: job.inputRevision, candidateRevisionID: job.candidateRevision,
      request: job.request, machine, snapshotSHA256: job.snapshotSHA256, allowedPaths: job.paths }) }
}
function parseOwner(slot: unknown, expected: Reservation): Owner {
  if (!record(slot) || slot.status !== "owner" || !record(slot.owner)) throw new Error("Workspace writer reservation is unavailable")
  const r = slot.owner
  if (r.kind !== "native" || typeof r.fence !== "number" || !Number.isSafeInteger(r.fence) || r.fence < 1 ||
    Object.entries(expected).some(([k, value]) => r[k] !== value)) throw new Error("Workspace writer fence differs from the issued job")
  return { ...expected, kind: "native", fence: r.fence }
}

function selectedCandidate(row: JobRow, job: NativeWriterJob) {
  const result = row.result
  if (!sameJob(row.job, job) || !result || (result.status !== "published" && result.status !== "conflict")) {
    throw new Error("Native candidate unresolved")
  }
  const selected = result.status === "published" ? result.revisionID : result.candidateRevision
  if (selected !== job.candidateRevision) throw new Error("Native candidate changed")
  return { selected, status: result.status }
}

function assertInputSnapshot(job: NativeWriterJob, verified: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>) {
  if (verified.snapshotSHA256 !== job.snapshotSHA256 || verified.tree !== job.treeOID || verified.commit !== job.request.commitOID) {
    throw new Error("Native writer snapshot changed")
  }
}

/** Tools receive start, result and bounded inspection only. These collector and Stow methods belong to the trusted host. */
export class StowNativeWriterHost implements EmbeddedNativeWriter {
  private port?: TurnNativeWriter
  constructor(private readonly options: StowNativeWriterOptions) {
    if (!CHECK_UUID.test(options.collectorID) || !/^[0-9a-f]{64}$/.test(options.machineIdentityHash)) throw new Error("Private writer collector is not configured")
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
    assertInputSnapshot(job, verified)
    return { job, snapshot }
  }

  async claim(id: string, identity: unknown, collectorID: unknown, claimNonce: unknown): Promise<ClaimResult> {
    if (collectorID !== this.options.collectorID || typeof claimNonce !== "string" || !/^[A-Za-z0-9_-]{24,96}$/.test(claimNonce)) {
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
    if (handoff.collectorID !== this.options.collectorID || !/^[A-Za-z0-9_-]{24,96}$/.test(handoff.claimNonce)) return undefined
    const claim = { ...handoff, identityHash: row.machineIdentityHash }
    if (row.cancelled) return row.claimIdentity && sameClaim(row.claimIdentity, claim) ? claim : undefined
    return claim
  }

  private canCancelPreparedRow(row: JobRow, claim: ClaimID): boolean {
    if (row.proof || row.result || row.claimIdentity && !sameClaim(row.claimIdentity, claim)) return false
    if (row.bundle) return row.status === "claimed" && sameClaim(row.bundle.claimIdentity, claim)
    return row.status === "queued"
  }

  private async postCancellation(job: NativeWriterJob, identityHash: string): Promise<boolean> {
    const response = await this.options.post("workspace-cancel-unissued-native-writer", reservationFor(job, identityHash))
    return record(response) && Object.keys(response).length === 1 && response.status === "cancelled"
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
    if (typeof claimNonce !== "string" || !/^[A-Za-z0-9_-]{24,96}$/.test(claimNonce)) {
      throw new Error("Native writer claim belongs to another collector")
    }
    return this.options.storage.transaction(tx => this.markUnverifiedRow(tx, id, claimNonce))
  }

  private async markUnverifiedRow(tx: KeyValueStorage, id: string, claimNonce: string): Promise<boolean> {
    const row = await tx.get<JobRow>(key(id))
    if (!row || row.job.requestID !== id) throw new Error("Native writer job is unavailable")
    if (row.cancelled || row.result || row.proof || row.outcome) return false
    const claim = row.bundle?.claimIdentity
    if (!matchesUnverifiedClaim(row, claim, claimNonce, this.options.collectorID)) {
      throw new Error("Native writer claim belongs to another collector")
    }
    if (!row.outcomeUnknown) await tx.put(key(id), { ...row, outcomeUnknown: true })
    return true
  }

  private matchesMachineReceipt(proof: unknown, bundle: Bundle) {
    if (!record(proof)) return false
    const facts = record(proof.facts) ? proof.facts : proof
    if (!record(facts.identity) || facts.identity.identityHash !== bundle.claimIdentity.identityHash) return false
    const report = proof.publication ?? proof.failure
    return record(report) && report.intentSHA256 === bundle.owner.intentSHA256 && report.fence === bundle.owner.fence
  }

  async observe(job: NativeWriterJob): Promise<NativeWriterObservation> {
    const row = await this.row(job.requestID)
    if (!sameJob(row.job, job)) throw new Error("Native writer observation identity changed")
    if (row.proof) await this.recordProofUsage(job, row)
    const unresolved = unresolvedObservation(row)
    if (unresolved) return unresolved
    if (!row.outcome) return { status: "running" }
    if (!row.decision) return { status: "stopped", outcome: row.outcome }
    const proof = await readNativeWriterProof(this.options.storage, job.requestID, row.proof)
    const seen = await inspectNativeWriterSettlement({ job, proof, decision: row.decision, post: this.options.post })
    if (complete(seen)) return this.finish(row, seen)
    // Once the decision is durable, a stopped receipt is not evidence that its
    // publication/abort did not happen. Preserve uncertainty so reconciliation
    // cannot choose and dispatch a second disposition; exact late receipts above
    // still settle the row.
    return seen.status === "stopped" ? { status: "unknown" } : seen
  }

  async settle(job: NativeWriterJob, decision: Decision): Promise<NativeWriterObservation> {
    const row = await this.row(job.requestID)
    if (row.cancelled) throw new Error("Native writer handoff was cancelled")
    if (!sameJob(row.job, job) || !row.proof) throw new Error("Native writer has no matching completion")
    await this.recordProofUsage(job, row)
    if (row.result) return row.result
    const proof = await readNativeWriterProof(this.options.storage, job.requestID, row.proof)
    if (validateNativeWriterProof(job, proof) !== row.outcome) throw new Error("Native outcome changed")
    // The durable decision is a dispatch claim. A stale stopped observation
    // cannot distinguish a lost reply from an outstanding publication.
    const claimed = await this.options.storage.transaction(async tx => {
      const current = await tx.get<JobRow>(key(job.requestID))
      if (!current || current.cancelled || current.decision || current.result ||
          current.proof?.sha256 !== row.proof?.sha256 || !sameJob(current.job, job)) return false
      await tx.put(key(job.requestID), { ...current, decision })
      return true
    })
    if (!claimed) {
      const observed = await this.observe(job)
      return complete(observed) ? observed : { status: "unknown" }
    }
    row.decision = decision
    const seen = await settleNativeWriterProof({ job, proof, decision, post: this.options.post })
    return complete(seen) ? this.finish(row, seen) : seen
  }

  /** Private read-only handoff. Rebuild the selected tree from the pinned
   * parent and certified edits; never substitute the current workspace head. */
  async review(job: NativeWriterJob) {
    const row = await this.row(job.requestID)
    const { selected, status } = selectedCandidate(row, job)
    const { base, actual, edits } = await this.reconstruct(job, row)
    return { status, inputRevision: job.inputRevision, selected, base: job.binding.baseCommit, inputCommit: base.commit,
      commit: actual.commit, tree: actual.tree, allowedPaths: [...job.paths], edits }
  }

  private async inspectionRow(job: NativeWriterJob) {
    const row = await this.row(job.requestID)
    if (!sameJob(row.job, job) || row.result || row.cancelled || row.decision !== "publish" || row.outcome !== "passed" || !row.proof) {
      throw new Error("Native candidate inspection unavailable")
    }
    return row
  }

  /** Return metadata only when the exact unresolved candidate reconstructs from its pinned proof. */
  async inspect(job: NativeWriterJob): Promise<NativeWriterCandidateInspection> {
    const row = await this.inspectionRow(job)
    const { base, edits } = await this.reconstruct(job, row)
    const changes: NativeWriterCandidateInspection["changes"] = edits.slice(0, 16).map(edit => {
      if ("delete" in edit) return { path: edit.path, change: "deleted" as const }
      const before = base.files.find(file => file.path === edit.path)
      const change = !before ? "added" : Number.parseInt(before.mode, 8) !== (edit.executable ? 0o755 : 0o644)
        ? "mode_changed" : "modified"
      return { path: edit.path, change, bytes: edit.data.byteLength }
    })
    return {
      status: "unverified", candidateRevision: job.candidateRevision, parentRevision: job.inputRevision,
      changes, omitted: edits.length - changes.length,
    }
  }

  private async reconstruct(job: NativeWriterJob, row: JobRow) {
    const selected = job.candidateRevision
    const [proof, base, actual] = await Promise.all([
      readNativeWriterProof(this.options.storage, job.requestID, row.proof),
      this.options.snapshot(job.inputRevision, job.binding).then(verifyWorkspaceCheckSnapshot),
      this.options.snapshot(selected, job.binding).then(verifyWorkspaceCheckSnapshot),
    ])
    assertInputSnapshot(job, base)
    const edits = reviewNativeWriterEdits(job, proof)
    const files = new Map(base.files.map(file => [file.path, {
      path: file.path, mode: Number.parseInt(file.mode, 8) & 0o777, data: Buffer.from(file.contentBase64, "base64"),
    }]))
    for (const edit of edits) {
      if ("delete" in edit) files.delete(edit.path)
      else files.set(edit.path, { path: edit.path, mode: edit.executable ? 0o755 : 0o644, data: Buffer.from(edit.data) })
    }
    const expected = await buildWorkspaceRevisionSnapshot(job.binding, base.commit, selected, [...files.values()])
    if (actual.commit !== expected.commit || actual.tree !== expected.tree) throw new Error("Native candidate changed")
    // The read may span many proof chunks. A settled or replaced candidate
    // must not be returned as an unresolved inspection after reconstruction.
    if (!row.result) {
      const current = await this.inspectionRow(job)
      if (current.proof?.sha256 !== row.proof?.sha256) throw new Error("Native candidate inspection changed")
    }
    return { base, actual, edits }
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
