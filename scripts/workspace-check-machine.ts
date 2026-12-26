import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { open, rename } from "node:fs/promises"
import { join } from "node:path"
import { parseWorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceCheckCollectorClaim } from "../src/workspace-check-dispatch"
import type { WorkspaceCheckLocalReceipt, WorkspaceCheckMachineExecution, WorkspaceCheckRequest } from "../src/workspace-check"
import type { VerifiedWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { saveWorkspaceCheckOutput, type Freshness } from "./workspace-check-docker"
import { runOfflineQemuCheck, type OfflineQemuIdentity, type VMCheckResult } from "../bench/hybrid/vm/run"

const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex")
const MAX_LOG = 65536

export interface WorkspaceCheckMachineInput {
  directory: string
  request: WorkspaceCheckRequest
  snapshot: VerifiedWorkspaceCheckSnapshot
  before: Freshness
  after: () => Promise<Freshness>
  identityHash: string
}

/** A machine backend must durably journal its result and validate it again on recovery. */
export interface WorkspaceCheckMachineBackend {
  identityHash: string
  identityJSON: string
  collect(input: WorkspaceCheckMachineInput): Promise<WorkspaceCheckLocalReceipt>
  recover?(input: Omit<WorkspaceCheckMachineInput, "before">): Promise<WorkspaceCheckLocalReceipt | undefined>
  validateReceipt(input: { directory: string; receipt: WorkspaceCheckLocalReceipt; claim: WorkspaceCheckCollectorClaim; identityHash: string }): Promise<boolean>
}

function identityJSON(identity: OfflineQemuIdentity) {
  const { identityHash: helperHash, ...values } = identity
  if (identity.schemaVersion !== 1 || identity.profile !== "offline-qemu-arm64-v1" ||
    identity.accelerator !== "hvf" || !/^sha256:[0-9a-f]{64}$/.test(identity.imageID) ||
    ![identity.qemuSHA256, identity.kernelSHA256, identity.runnerSHA256, identity.guestInitSHA256,
      identity.rootfsPreparerSHA256, identity.rootfsSHA256, identity.initramfsSHA256].every(value => /^[0-9a-f]{64}$/.test(value)) ||
    helperHash !== sha256(JSON.stringify(values))) throw new Error("Invalid offline QEMU identity")
  return JSON.stringify(identity)
}

function sameIdentity(identity: OfflineQemuIdentity, result: VMCheckResult) {
  return result.imageID === identity.imageID && result.qemuSHA256 === identity.qemuSHA256 &&
    result.kernelSHA256 === identity.kernelSHA256 && result.rootfsSHA256 === identity.rootfsSHA256 &&
    result.initramfsSHA256 === identity.initramfsSHA256 && result.accelerator === identity.accelerator && result.runnerSHA256 === identity.runnerSHA256 &&
    result.guestInitSHA256 === identity.guestInitSHA256 && result.rootfsPreparerSHA256 === identity.rootfsPreparerSHA256
}

function decodeLog(encoded: string, bytes: number, digest: string | null) {
  const value = Buffer.from(encoded, "base64")
  if (value.toString("base64") !== encoded || value.length > MAX_LOG || bytes < value.length || !digest || sha256(value) !== digest) {
    throw new Error("Offline VM log identity mismatch")
  }
  return value
}

async function writeResult(directory: string, value: unknown) {
  const path = join(directory, "machine-result.json"), temp = join(directory, ".machine-result-" + crypto.randomUUID())
  const fd = await open(temp, "wx", 0o600)
  try { await fd.writeFile(JSON.stringify(value) + "\n"); await fd.sync() } finally { await fd.close() }
  await rename(temp, path)
  const dir = await open(directory, "r")
  try { await dir.sync() } finally { await dir.close() }
}

type SavedMachineResult = { identityHash: string; startedAt: number; finishedAt: number; state: "not_run"; result: null } |
  { identityHash: string; startedAt: number; finishedAt: number; state: "completed"; result: VMCheckResult }

async function readResult(directory: string): Promise<SavedMachineResult | undefined> {
  let fd
  try {
    fd = await open(join(directory, "machine-result.json"), constants.O_RDONLY | constants.O_NOFOLLOW)
    return await parseSavedResult(fd)
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
    throw error
  } finally { await fd?.close() }
}

async function parseSavedResult(fd: Awaited<ReturnType<typeof open>>) {
  const stat = await fd.stat()
  if (!safeResultFile(stat)) throw new Error("Unsafe offline VM result")
  const value = JSON.parse(await fd.readFile("utf8")) as { identityHash?: unknown; startedAt?: unknown; finishedAt?: unknown; state?: unknown; result?: unknown }
  if (!safeResultEnvelope(value)) {
    throw new Error("Invalid offline VM result")
  }
  if (value.state === "not_run" && value.result === null) return { identityHash: String(value.identityHash), startedAt: Number(value.startedAt), finishedAt: Number(value.finishedAt), state: "not_run" as const, result: null }
  if (value.state === "completed" && value.result && typeof value.result === "object") {
    return { identityHash: String(value.identityHash), startedAt: Number(value.startedAt), finishedAt: Number(value.finishedAt), state: "completed" as const, result: value.result as VMCheckResult }
  }
  throw new Error("Invalid offline VM result")
}
function safeResultFile(stat: Stats) {
  return stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 200000
}
function safeResultEnvelope(value: { identityHash?: unknown; startedAt?: unknown; finishedAt?: unknown }) {
  return typeof value.identityHash === "string" && /^[0-9a-f]{64}$/.test(value.identityHash) &&
    Number.isSafeInteger(value.startedAt) && Number.isSafeInteger(value.finishedAt) &&
    Number(value.finishedAt) >= Number(value.startedAt)
}

function assertInputIdentity(input: Pick<WorkspaceCheckMachineInput, "request" | "snapshot">, identity: OfflineQemuIdentity, result: VMCheckResult) {
  const sameRequest = result.requestID === input.request.requestID && result.imageID === input.request.imageID
  const sameSource = result.commitOID === input.request.commitOID && result.treeOID === input.snapshot.tree &&
    result.snapshotSHA256 === input.snapshot.snapshotSHA256
  if (!sameRequest || !sameSource || !sameIdentity(identity, result)) throw new Error("Offline VM input identity mismatch")
}

function assertVMSettled(result: VMCheckResult) {
  if (result.status !== "completed") throw new Error("Offline VM execution is uncertain; receipt withheld")
  assertMachineStopped(result)
}
function assertMachineStopped(result: VMCheckResult) {
  if (!result.vmStarted || !result.qemuStopped || !result.cleanupConfirmed) throw new Error("Offline VM execution is uncertain; receipt withheld")
  if (result.qemuExitCode !== 0 || result.qemuSignal !== null) throw new Error("QEMU process did not exit cleanly")
  assertQemuDates(result)
  assertCommandExit(result.commandExitCode)
  assertLogOutput(result)
}
function assertQemuDates(result: VMCheckResult) {
  const started = Date.parse(result.qemuStartedAt ?? ""), finished = Date.parse(result.qemuFinishedAt ?? "")
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) throw new Error("QEMU start/stop evidence is invalid")
}
function assertCommandExit(exitCode: number | null) {
  if ((!Number.isSafeInteger(exitCode) && exitCode !== null) || (exitCode !== null && (exitCode < 0 || exitCode > 255))) {
    throw new Error("Invalid offline VM exit code")
  }
}
function assertLogOutput(result: VMCheckResult) {
  decodeLog(result.stdout, result.stdoutBytes, result.stdoutSHA256)
  decodeLog(result.stderr, result.stderrBytes, result.stderrSHA256)
}

function assertQemuTimes(result: VMCheckResult, startedAt: number, finishedAt: number) {
  const qemuStarted = Date.parse(result.qemuStartedAt ?? ""), qemuFinished = Date.parse(result.qemuFinishedAt ?? "")
  if (qemuStarted < startedAt - 1000 || qemuFinished > finishedAt + 1000) throw new Error("QEMU execution timestamps exceed runner interval")
}

function machineExecution(result: VMCheckResult, machineIdentitySHA256: string): WorkspaceCheckMachineExecution {
  const startedAt = Date.parse(result.qemuStartedAt ?? ""), stoppedAt = Date.parse(result.qemuFinishedAt ?? "")
  assertQemuDates(result)
  return { state: "measured", startedAt, stoppedAt, machineIdentitySHA256, receiptSHA256: sha256(JSON.stringify(result)) }
}

export function verifyOfflineMachineResult(input: Pick<WorkspaceCheckMachineInput, "request" | "snapshot">, identity: OfflineQemuIdentity, result: VMCheckResult) {
  assertInputIdentity(input, identity, result)
  assertVMSettled(result)
}

/** A known, stopped failure may release a writer without publishing any file. */
export function verifyOfflineWriterFailure(input: Pick<WorkspaceCheckMachineInput, "request" | "snapshot">, identity: OfflineQemuIdentity, result: VMCheckResult) {
  assertInputIdentity(input, identity, result)
  assertMachineStopped(result)
  if (result.workspaceEdits !== undefined) throw new Error("Failed writer has unexpected publishable output")
  if (result.status === "completed" && result.commandOutcome === "failed" && Number(result.commandExitCode) > 0) return "failed" as const
  if (result.status === "timed_out" && result.commandOutcome === "timeout" && result.timedOut) return "timed_out" as const
  if (result.status === "vm_error" && result.commandOutcome === "guest_error") return "failed" as const
  throw new Error("Writer outcome is unknown")
}

function matchesClaim(result: VMCheckResult, claim: WorkspaceCheckCollectorClaim) {
  return result.requestID === claim.workspaceCheck.requestID && result.imageID === claim.workspaceCheck.imageID &&
    result.commitOID === claim.workspaceCheck.commitOID && result.treeOID === claim.workspaceCheck.source?.treeOID &&
    result.snapshotSHA256 === claim.workspaceCheck.source?.sourceSHA256
}

function matchesReceipt(verified: WorkspaceCheckLocalReceipt, result: VMCheckResult, stdout: Uint8Array, stderr: Uint8Array) {
  const sameInput = verified.request.requestID === result.requestID && verified.request.commitOID === result.commitOID &&
    verified.treeOID === result.treeOID && verified.sourceSHA256 === result.snapshotSHA256
  return sameInput && verified.cleanupConfirmed && logsMatch(verified, result, stdout, stderr) &&
    verified.exitCode === result.commandExitCode && verified.outcome === resultOutcome(result)
}
function logsMatch(verified: WorkspaceCheckLocalReceipt, result: VMCheckResult, stdout: Uint8Array, stderr: Uint8Array) {
  const stdoutLog = verified.logs.stdout, stderrLog = verified.logs.stderr
  return stdoutLog.sha256 === sha256(stdout) && stderrLog.sha256 === sha256(stderr) &&
    stdoutLog.bytes === result.stdoutBytes && stderrLog.bytes === result.stderrBytes &&
    stdoutLog.capturedBytes === stdout.byteLength && stderrLog.capturedBytes === stderr.byteLength &&
    stdoutLog.truncated === (result.stdoutBytes > stdout.byteLength) && stderrLog.truncated === (result.stderrBytes > stderr.byteLength)
}

function resultOutcome(result: VMCheckResult): WorkspaceCheckLocalReceipt["outcome"] {
  return result.timedOut ? "timeout" : result.commandOutcome === "passed" && result.commandExitCode === 0 ? "passed" :
    result.commandExitCode === null ? "collector_error" : "failed"
}

function receiptValue(input: WorkspaceCheckMachineInput, result: VMCheckResult, freshnessAfter: Freshness,
  times: { startedAt: number; finishedAt: number; machineIdentitySHA256: string }) {
  const outcome = resultOutcome(result)
  return {
    schemaVersion: 1 as const, mode: "committed_only" as const, provenance: "local_operator" as const,
    request: input.request, binding: input.snapshot.workspaceRepository, treeOID: input.snapshot.tree,
    sourceSHA256: input.snapshot.snapshotSHA256, platform: "linux/arm64", startedAt: times.startedAt,
    finishedAt: times.finishedAt, outcome, exitCode: result.commandExitCode, cleanupConfirmed: result.cleanupConfirmed,
    freshness: { before: input.before, after: freshnessAfter }, worktreeChanges: "unverified" as const,
    baselineChecks: "not_run" as const, testOrConfigChanges: "not_evaluated" as const,
    machineExecution: machineExecution(result, times.machineIdentitySHA256),
  }
}

/** Build a non-retrying VM backend. Its immutable identity is persisted before the collector claim. */
export function offlineQemuBackend(identity: OfflineQemuIdentity, execute = runOfflineQemuCheck): WorkspaceCheckMachineBackend {
  const descriptor = identityJSON(identity), identityHash = sha256(descriptor)
  return {
    identityJSON: descriptor,
    identityHash,
    async collect(input) {
      if (input.identityHash !== identityHash || input.request.imageID !== identity.imageID ||
        input.request.stdinPath !== undefined || input.request.argv.join("\0") !== "bun\0test") throw new Error("Offline VM request is not eligible")
      if (input.before !== "matched") return saveNotRun(input, identityHash, identity.identityHash)
      const startedAt = Date.now()
      const result = await execute({ request: input.request, snapshot: JSON.parse(input.snapshot.canonicalJSON) }, {
        accelerator: identity.accelerator,
        expectedIdentity: identity,
      })
      const finishedAt = Date.now()
      await writeResult(input.directory, { identityHash, startedAt, finishedAt, state: "completed", result })
      verifyOfflineMachineResult(input, identity, result)
      assertQemuTimes(result, startedAt, finishedAt)
      const stdout = decodeLog(result.stdout, result.stdoutBytes, result.stdoutSHA256)
      const stderr = decodeLog(result.stderr, result.stderrBytes, result.stderrSHA256)
      return saveWorkspaceCheckOutput(input.directory, receiptValue(input, result, await input.after(), { startedAt, finishedAt, machineIdentitySHA256: identity.identityHash }), {
        stdout, stderr, stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes,
      })
    },
    async recover(input) {
      const saved = await recoverableMachineResult(input, identity, identityHash)
      if (!saved) return undefined
      const result = saved.result
      const stdout = decodeLog(result.stdout, result.stdoutBytes, result.stdoutSHA256)
      const stderr = decodeLog(result.stderr, result.stderrBytes, result.stderrSHA256)
      const receipt = receiptValue({ ...input, before: "matched" }, result, await input.after(), { ...saved, machineIdentitySHA256: identity.identityHash })
      return saveWorkspaceCheckOutput(input.directory, receipt, {
        stdout, stderr, stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes,
      })
    },
    async validateReceipt(input) {
      return validateSavedReceipt(input, identityHash, identity)
    },
  }
}

async function recoverableMachineResult(input: Omit<WorkspaceCheckMachineInput, "before">,
  identity: OfflineQemuIdentity, identityHash: string): Promise<Extract<SavedMachineResult, { state: "completed" }> | undefined> {
  if (input.identityHash !== identityHash || input.request.imageID !== identity.imageID || input.request.stdinPath !== undefined || input.request.argv.join("\0") !== "bun\0test") return undefined
  const saved = await readResult(input.directory)
  if (!saved || saved.identityHash !== identityHash || saved.state !== "completed" || !matchesRecoveredInput(input, identity, saved.result)) return undefined
  assertVMSettled(saved.result)
  assertQemuTimes(saved.result, saved.startedAt, saved.finishedAt)
  return saved
}
function matchesRecoveredInput(input: Omit<WorkspaceCheckMachineInput, "before">, identity: OfflineQemuIdentity, result: VMCheckResult) {
  return result.requestID === input.request.requestID && result.imageID === input.request.imageID &&
    result.commitOID === input.request.commitOID && result.treeOID === input.snapshot.tree &&
    result.snapshotSHA256 === input.snapshot.snapshotSHA256 && sameIdentity(identity, result)
}

async function validateSavedReceipt(input: Parameters<WorkspaceCheckMachineBackend["validateReceipt"]>[0],
  identityHash: string, identity: OfflineQemuIdentity) {
  const { directory, receipt, claim, identityHash: recordedIdentity } = input
  const saved = await readResult(directory)
  if (!saved || !validSavedIdentity(saved, recordedIdentity, identityHash)) return false
  const verified = parseWorkspaceCheckLocalReceipt(receipt)
  if (saved.state === "not_run") return matchesNotRun(saved, verified, claim, identity.identityHash)
  return matchesCompleted(saved, verified, claim, identity)
}
function matchesNotRun(saved: Extract<SavedMachineResult, { state: "not_run" }>, verified: WorkspaceCheckLocalReceipt, claim: WorkspaceCheckCollectorClaim, machineIdentitySHA256: string) {
  const noExecution = verified.outcome === "not_run" && verified.exitCode === null && verified.cleanupConfirmed && verified.freshness.before !== "matched"
  return noExecution && sameClaimReceipt(verified, claim) && saved.startedAt === verified.startedAt && saved.finishedAt === verified.finishedAt &&
    (!verified.machineExecution || (verified.machineExecution.state === "not_started" && verified.machineExecution.machineIdentitySHA256 === machineIdentitySHA256))
}
function sameClaimReceipt(verified: WorkspaceCheckLocalReceipt, claim: WorkspaceCheckCollectorClaim) {
  return verified.request.requestID === claim.workspaceCheck.requestID && verified.request.commitOID === claim.workspaceCheck.commitOID &&
    verified.treeOID === claim.workspaceCheck.source?.treeOID && verified.sourceSHA256 === claim.workspaceCheck.source?.sourceSHA256
}
function matchesCompleted(saved: Extract<SavedMachineResult, { state: "completed" }>, verified: WorkspaceCheckLocalReceipt,
  claim: WorkspaceCheckCollectorClaim, identity: OfflineQemuIdentity) {
  const { result } = saved
  if (!matchesClaim(result, claim) || !sameIdentity(identity, result) || !result.vmStarted || !result.cleanupConfirmed || result.status !== "completed") return false
  assertVMSettled(result); assertQemuTimes(result, saved.startedAt, saved.finishedAt)
  const stdout = decodeLog(result.stdout, result.stdoutBytes, result.stdoutSHA256)
  const stderr = decodeLog(result.stderr, result.stderrBytes, result.stderrSHA256)
  return saved.startedAt === verified.startedAt && saved.finishedAt === verified.finishedAt &&
    (!verified.machineExecution || matchesMachineExecution(verified.machineExecution, result, identity.identityHash)) &&
    matchesReceipt(verified, result, stdout, stderr)
}

function matchesMachineExecution(evidence: WorkspaceCheckMachineExecution, result: VMCheckResult, identityHash: string): boolean {
  return evidence.state === "measured" && JSON.stringify(evidence) === JSON.stringify(machineExecution(result, identityHash))
}

async function saveNotRun(input: WorkspaceCheckMachineInput, identityHash: string, machineIdentitySHA256: string) {
  const startedAt = Date.now(), after = await input.after(), finishedAt = Date.now()
  await writeResult(input.directory, { identityHash, startedAt, finishedAt, state: "not_run", result: null })
  return saveWorkspaceCheckOutput(input.directory, {
    schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request: input.request,
    binding: input.snapshot.workspaceRepository, treeOID: input.snapshot.tree, sourceSHA256: input.snapshot.snapshotSHA256,
    platform: "linux/arm64", startedAt, finishedAt, outcome: "not_run", exitCode: null, cleanupConfirmed: true,
    freshness: { before: input.before, after }, worktreeChanges: "unverified", baselineChecks: "not_run",
    testOrConfigChanges: "not_evaluated", machineExecution: { state: "not_started", machineIdentitySHA256 },
  }, { stdout: new Uint8Array(), stderr: new Uint8Array(), stdoutBytes: 0, stderrBytes: 0 })
}
function validSavedIdentity(saved: { identityHash: string }, recordedIdentity: string, identityHash: string) {
  return recordedIdentity === identityHash && saved.identityHash === identityHash
}
