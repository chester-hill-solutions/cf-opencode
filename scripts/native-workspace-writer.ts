import { createHash } from "node:crypto"
import { parseWorkspaceCheckRequest, type WorkspaceCheckRequest } from "../src/workspace-check"
import { nativeWriterIntentSHA256 } from "../src/native-writer-intent"
import { verifyWorkspaceCheckSnapshot, type VerifiedWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { validateWorkspaceRevisionPath } from "../src/workspace-revision-snapshot"
import { normalizeNativeWriterEdits, type NormalizedNativeWriterEdit } from "../src/native-writer-edits"
import { verifyOfflineMachineResult, verifyOfflineWriterFailure } from "./workspace-check-machine"
import { PINNED_CHECKER_IMAGE, runOfflineQemuCheck, verifyOfflineQemuWorkspaceEdits, type OfflineQemuIdentity, type VMCheckResult } from "../bench/hybrid/vm/run"

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface NativeWriterReservation {
  jobID: string
  expectedRevision: string
  candidateRevisionID: string
  intentSHA256: string
}
export interface NativeWriterOwner extends NativeWriterReservation {
  kind: "native"
  fence: number
}
export interface NativeWorkspaceWriterInput {
  request: unknown
  snapshot: unknown
  identity: OfflineQemuIdentity
  grant: { allowedPaths: string[] }
  owner: NativeWriterOwner
  reservation: NativeWriterReservation
}
export interface NativeWorkspaceWriterReservationInput {
  request: unknown
  snapshot: unknown
  identity: OfflineQemuIdentity
  grant: { allowedPaths: string[] }
  expectedRevision: string
  candidateRevisionID: string
}
export interface NativeWorkspaceWriterVerifiedInput extends NativeWorkspaceWriterInput {
  request: WorkspaceCheckRequest
  snapshot: VerifiedWorkspaceCheckSnapshot
}
export type NativeWriterRefusalReason =
  | "missing_workspace_delta"
  | "path_outside_grant"
  | "escaped_path"
  | "unsupported_metadata"
  | "symlink_not_supported"
  | "size_limit"
  | "invalid_workspace_delta"
  | "workspace_export_refused"
  | "failed"
  | "timed_out"
  | "discarded_by_current_writer_policy"
export type NativeWorkspaceWriterSettlement =
  | { status: "publish"; facts: WriterFacts; publication: NativeWriterPublication; changesSHA256: string }
  | { status: "failed"; facts: WriterFacts; reason: NativeWriterRefusalReason; failure: NativeWriterFailure }
  | { status: "discarded"; facts: WriterFacts; reason: NativeWriterRefusalReason; failure: NativeWriterFailure }
export interface NativeWriterPublication extends NativeWriterReservation {
  fence: number
  edits: Array<{ path: string; delete: true } | { path: string; data: number[]; executable: boolean }>
  editsSHA256: string
  verifiedStopEvidence: VerifiedStopEvidence
}
export interface NativeWriterFailure extends NativeWriterReservation {
  fence: number
  outcome: "failed"
  verifiedStopEvidence: VerifiedStopEvidence
}
export interface VerifiedStopEvidence {
  verified: true
  jobID: string
  expectedRevision: string
  candidateRevisionID: string
  fence: number
  vmStarted: true
  qemuStopped: true
  cleanupConfirmed: true
  identitySHA256: string
}
export interface WriterFacts {
  identity: OfflineQemuIdentity
  inputTree: string
  snapshotSHA256: string
  startedAt: string | null
  stoppedAt: string | null
}

function validateGrant(grant: NativeWorkspaceWriterInput["grant"]) {
  if (!grant || !Array.isArray(grant.allowedPaths) || grant.allowedPaths.length > 64) throw new Error("Native workspace path grant is invalid")
  const paths = grant.allowedPaths.map(validateWorkspaceRevisionPath)
  const folded = paths.map(path => path.toLowerCase())
  if (new Set(paths).size !== paths.length || new Set(folded).size !== folded.length) throw new Error("Native workspace path grant contains aliases")
  return paths
}

function assertPinnedRequest(request: WorkspaceCheckRequest, identity: OfflineQemuIdentity) {
  if (request.imageID !== PINNED_CHECKER_IMAGE || request.imageID !== identity.imageID || request.argv.join("\0") !== "bun\0test" ||
    identity.schemaVersion !== 1 || identity.profile !== "offline-qemu-arm64-v1" || identity.accelerator !== "hvf") {
    throw new Error("Native writer request is not the pinned offline bun test")
  }
  const { identityHash, ...identityValues } = identity
  if (![identity.qemuSHA256, identity.kernelSHA256, identity.runnerSHA256, identity.guestInitSHA256,
    identity.rootfsPreparerSHA256, identity.rootfsSHA256, identity.initramfsSHA256].every(value => /^[0-9a-f]{64}$/.test(value)) ||
    identityHash !== sha256(JSON.stringify(identityValues))) throw new Error("Native writer machine identity is malformed")
}

export async function prepareNativeWorkspaceWriterReservation(input: NativeWorkspaceWriterReservationInput) {
  const request = parseWorkspaceCheckRequest(input.request)
  assertPinnedRequest(request, input.identity)
  const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot)
  const paths = validateGrant(input.grant)
  if (!uuid.test(request.requestID) || !uuid.test(input.expectedRevision) || !uuid.test(input.candidateRevisionID) ||
    input.expectedRevision === input.candidateRevisionID || snapshot.workspaceRepository.bindingID !== request.expectedBindingID ||
    snapshot.commit !== request.commitOID) throw new Error("Native writer request and immutable snapshot differ")
  const intentSHA256 = nativeWriterIntentSHA256({ expectedRevision: input.expectedRevision,
    candidateRevisionID: input.candidateRevisionID, request, machine: input.identity.identityHash,
    snapshotSHA256: snapshot.snapshotSHA256, allowedPaths: paths })
  const reservation = { jobID: request.requestID, expectedRevision: input.expectedRevision,
    candidateRevisionID: input.candidateRevisionID, intentSHA256 }
  return { reservation, intentSHA256 }
}

function sameReservation(input: NativeWorkspaceWriterInput, request: WorkspaceCheckRequest) {
  const { reservation } = input
  return uuid.test(request.requestID) && uuid.test(reservation.jobID) &&
    uuid.test(reservation.expectedRevision) && uuid.test(reservation.candidateRevisionID) &&
    reservation.expectedRevision !== reservation.candidateRevisionID && request.requestID === reservation.jobID
}

function sameOwner(input: NativeWorkspaceWriterInput) {
  const { reservation, owner } = input
  return owner.kind === "native" && Number.isSafeInteger(owner.fence) && owner.fence >= 1 &&
    owner.jobID === reservation.jobID && owner.expectedRevision === reservation.expectedRevision &&
    owner.candidateRevisionID === reservation.candidateRevisionID && owner.intentSHA256 === reservation.intentSHA256
}

function assertWriterOwner(input: NativeWorkspaceWriterInput, request: WorkspaceCheckRequest, intentSHA256: string) {
  if (!(sameReservation(input, request) && sameOwner(input)) || input.reservation.intentSHA256 !== intentSHA256) {
    throw new Error("Native writer ownership or immutable intent differs from the pinned input")
  }
}

export async function assertNativeWorkspaceWriterIntent(input: NativeWorkspaceWriterInput): Promise<NativeWorkspaceWriterVerifiedInput> {
  const request = parseWorkspaceCheckRequest(input.request)
  assertPinnedRequest(request, input.identity)
  const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot)
  const paths = validateGrant(input.grant)
  const intentSHA256 = nativeWriterIntentSHA256({ expectedRevision: input.reservation.expectedRevision,
    candidateRevisionID: input.reservation.candidateRevisionID, request, machine: input.identity.identityHash,
    snapshotSHA256: snapshot.snapshotSHA256, allowedPaths: paths })
  assertWriterOwner(input, request, intentSHA256)
  if (snapshot.workspaceRepository.bindingID !== request.expectedBindingID || snapshot.commit !== request.commitOID) {
    throw new Error("Native writer ownership or immutable intent differs from the pinned input")
  }
  return { ...input, request, snapshot }
}

export async function runNativeWorkspaceWriterCheck(input: NativeWorkspaceWriterInput): Promise<VMCheckResult> {
  const verified = await assertNativeWorkspaceWriterIntent(input)
  return runOfflineQemuCheck({ request: verified.request, snapshot: JSON.parse(verified.snapshot.canonicalJSON) }, {
    accelerator: verified.identity.accelerator,
    expectedIdentity: verified.identity,
    captureWorkspaceChanges: true,
  })
}

function stopEvidence(input: NativeWorkspaceWriterVerifiedInput, result: VMCheckResult): VerifiedStopEvidence {
  if (!result.vmStarted || !result.qemuStopped || !result.cleanupConfirmed) throw new Error("Native writer has no verified stopped executor evidence")
  return {
    verified: true,
    jobID: input.reservation.jobID,
    expectedRevision: input.reservation.expectedRevision,
    candidateRevisionID: input.reservation.candidateRevisionID,
    fence: input.owner.fence,
    vmStarted: true,
    qemuStopped: true,
    cleanupConfirmed: true,
    identitySHA256: sha256(JSON.stringify(result)),
  }
}

function facts(input: NativeWorkspaceWriterVerifiedInput, result: VMCheckResult): WriterFacts {
  return {
    identity: input.identity,
    inputTree: input.snapshot.tree,
    snapshotSHA256: input.snapshot.snapshotSHA256,
    startedAt: result.qemuStartedAt,
    stoppedAt: result.qemuFinishedAt,
  }
}

function failure(input: NativeWorkspaceWriterVerifiedInput, result: VMCheckResult, reason: NativeWriterRefusalReason): Extract<NativeWorkspaceWriterSettlement, { status: "failed" }> {
  const failure: NativeWriterFailure = {
    ...input.reservation,
    fence: input.owner.fence,
    outcome: "failed",
    verifiedStopEvidence: stopEvidence(input, result),
  }
  return { status: "failed", facts: facts(input, result), reason, failure }
}

function requireSuccessfulCommand(result: VMCheckResult) {
  if (result.commandExitCode !== 0 || result.commandSignal || result.outputExceeded || result.timedOut || result.status !== "completed") {
    throw new Error("Native writer publication requires a successful bounded bun test")
  }
}

type RefusalReason = "path_outside_grant" | "escaped_path" | "unsupported_metadata" | "symlink_not_supported" | "size_limit" | "invalid_workspace_delta"
type GrantedChanges = { status: "ok"; edits: NormalizedNativeWriterEdit[]; editsSHA256: string; changesSHA256: string } |
  { status: "rejected"; reason: "missing_workspace_delta" | RefusalReason }

const EDIT_REFUSALS = new Set(["path_outside_grant", "escaped_path", "unsupported_metadata", "size_limit"])
const POLICY_REFUSALS = new Set(["path_outside_grant", "escaped_path", "unsupported_metadata", "symlink_not_supported", "size_limit"])

function errorField(error: unknown, field: "reason" | "code"): string | undefined {
  if (!error || typeof error !== "object" || !(field in error)) return undefined
  const value = (error as Record<string, unknown>)[field]
  return typeof value === "string" ? value : undefined
}

function verifiedRefusal(error: unknown): RefusalReason {
  const reason = errorField(error, "reason")
  if (reason && EDIT_REFUSALS.has(reason)) return reason as RefusalReason
  const code = errorField(error, "code")
  if (code && POLICY_REFUSALS.has(code)) return code as RefusalReason
  return "invalid_workspace_delta"
}

async function grantedChanges(input: NativeWorkspaceWriterVerifiedInput, result: VMCheckResult): Promise<GrantedChanges> {
  if (!result.workspaceEdits) return { status: "rejected", reason: "missing_workspace_delta" }
  try {
    const verified = await verifyOfflineQemuWorkspaceEdits(input.request, JSON.parse(input.snapshot.canonicalJSON), result.workspaceEdits)
    const allowed = validateGrant(input.grant)
    if (verified.changes.some(change => !allowed.includes(change.path))) return { status: "rejected", reason: "path_outside_grant" }
    const proposed = verified.changes.map(change => {
      return change.action === "delete" ? { path: change.path, delete: true as const } :
        { path: change.path, data: [...Buffer.from(change.dataBase64, "base64")], executable: change.mode === "100755" }
    })
    const normalized = normalizeNativeWriterEdits(allowed, proposed)
    return { status: "ok", edits: normalized.edits, editsSHA256: normalized.editsSHA256, changesSHA256: verified.changesSHA256 }
  } catch (error) {
    return { status: "rejected", reason: verifiedRefusal(error) }
  }
}

export async function verifyNativeWorkspaceWriterResult(input: NativeWorkspaceWriterInput & { result: VMCheckResult; disposition?: "publish" | "discard" }): Promise<NativeWorkspaceWriterSettlement> {
  const verified = await assertNativeWorkspaceWriterIntent(input)
  const { result } = input
  const resultInput = { request: verified.request, snapshot: verified.snapshot }
  if (result.commandOutcome !== "passed") {
    const rawReason = verifyOfflineWriterFailure(resultInput, verified.identity, result)
    const reason: NativeWriterRefusalReason = rawReason === "failed" && result.status === "vm_error" &&
      result.error === "workspace export failed closed" ? "workspace_export_refused" : rawReason
    return failure(verified, result, reason)
  }
  verifyOfflineMachineResult(resultInput, verified.identity, result)
  requireSuccessfulCommand(result)
  if (input.disposition === "discard") {
    const discarded = failure(verified, result, "discarded_by_current_writer_policy")
    return { ...discarded, status: "discarded" }
  }
  const checked = await grantedChanges(verified, result)
  if (checked.status === "rejected") return failure(verified, result, checked.reason)
  const edits = checked.edits.map(edit => "delete" in edit ? { path: edit.path, delete: true as const } :
    { path: edit.path, data: [...edit.data], executable: edit.executable })
  return {
    status: "publish",
    facts: facts(verified, result),
    changesSHA256: checked.changesSHA256,
    publication: {
      ...verified.reservation,
      fence: verified.owner.fence,
      edits,
      editsSHA256: checked.editsSHA256,
      verifiedStopEvidence: stopEvidence(verified, result),
    },
  }
}
