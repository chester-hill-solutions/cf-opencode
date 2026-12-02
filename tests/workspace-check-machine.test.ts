import { createHash } from "node:crypto"
import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { offlineQemuBackend, verifyOfflineWriterFailure } from "../scripts/workspace-check-machine"
import type { OfflineQemuIdentity, VMCheckResult } from "../bench/hybrid/vm/run"
import { checkBinding, checkRequest, checkSnapshot } from "./fixtures/workspace-check"
import { parseWorkspaceCheckCollectorClaim } from "../src/workspace-check-dispatch"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex")
const imageID = "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2"

async function machineFixture(overrides: Partial<VMCheckResult> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-machine-test-")); directories.push(directory)
  const snapshot = await checkSnapshot(), original = await checkRequest()
  const request = { ...original, imageID, argv: ["bun", "test"] }
  const values = {
    schemaVersion: 1 as const, profile: "offline-qemu-arm64-v1" as const, imageID, accelerator: "hvf" as const,
    qemuSHA256: "a".repeat(64), kernelSHA256: "b".repeat(64), runnerSHA256: "c".repeat(64),
    guestInitSHA256: "d".repeat(64), rootfsPreparerSHA256: "e".repeat(64),
    rootfsSHA256: "f".repeat(64), initramfsSHA256: "1".repeat(64),
  }
  const identity: OfflineQemuIdentity = { ...values, identityHash: hash(JSON.stringify(values)) }
  const stdout = Buffer.from("2 pass 0 fail")
  const stderr = Buffer.alloc(0)
  const result: VMCheckResult = {
    status: "completed", requestID: request.requestID, commitOID: request.commitOID,
    treeOID: snapshot.tree, snapshotSHA256: snapshot.snapshotSHA256,
    ...values, accelerator: "hvf", invocation: ["/local/qemu-system-aarch64", "-accel", "hvf"],
    vmStarted: true, qemuStopped: true, commandExitCode: 0, commandSignal: null, commandOutcome: "passed", timedOut: false,
    qemuExitCode: 0, qemuSignal: null,
    outputExceeded: false, stdout: stdout.toString("base64"), stderr: stderr.toString("base64"),
    stdoutBytes: stdout.length, stderrBytes: stderr.length, stdoutSHA256: hash(stdout.toString()), stderrSHA256: hash(stderr),
    cleanupConfirmed: true, rootfsCacheHit: true, qemuStartedAt: new Date().toISOString(), qemuFinishedAt: new Date().toISOString(),
    ...overrides,
  }
  let executions = 0
  const backend = offlineQemuBackend(identity, async () => { executions++; return result })
  const input = { directory, request, snapshot, before: "matched" as const, after: async () => "matched" as const, identityHash: backend.identityHash }
  const intent = {
    ...request, schemaVersion: 1, mode: "committed_only", binding: checkBinding, status: "exported",
    checksNotRun: true, createdAt: 1, source: { treeOID: snapshot.tree, sourceSHA256: snapshot.snapshotSHA256 },
    worktreeChanges: "unverified",
  }
  const claim = parseWorkspaceCheckCollectorClaim({
    collectorID: "33333333-3333-4333-8333-333333333333",
    claimRequestID: "44444444-4444-4444-8444-444444444444",
    attemptID: "55555555-5555-4555-8555-555555555555", conversationKey: "channel:thread", imageID, workspaceCheck: intent,
  })
  return { backend, identity, input, claim, result, get executions() { return executions } }
}

test("offline machine receipt is derived from identity-matched VM output and validates during recovery", async () => {
  const f = await machineFixture()
  const receipt = await f.backend.collect(f.input)
  expect(receipt.outcome).toBe("passed")
  expect(receipt.cleanupConfirmed).toBe(true)
  expect(receipt.machineExecution).toMatchObject({ state: "measured", machineIdentitySHA256: f.identity.identityHash })
  if (receipt.machineExecution?.state !== "measured") throw new Error("missing QEMU execution evidence")
  const qemuStartedAt = f.result.qemuStartedAt, qemuFinishedAt = f.result.qemuFinishedAt
  if (!qemuStartedAt || !qemuFinishedAt) throw new Error("fixture is missing QEMU timestamps")
  expect(receipt.machineExecution.startedAt).toBe(Date.parse(qemuStartedAt))
  expect(receipt.machineExecution.stoppedAt).toBe(Date.parse(qemuFinishedAt))
  expect(receipt.machineExecution.receiptSHA256).toBe(hash(JSON.stringify(f.result)))
  expect(await f.backend.validateReceipt({ directory: f.input.directory, receipt, claim: f.claim, identityHash: f.backend.identityHash })).toBe(true)
  expect(await f.backend.validateReceipt({
    directory: f.input.directory, receipt: { ...receipt, outcome: "failed" }, claim: f.claim, identityHash: f.backend.identityHash,
  })).toBe(false)
  const tamperedEvidence = { ...receipt, machineExecution: { ...receipt.machineExecution, receiptSHA256: "0".repeat(64) } }
  expect(await f.backend.validateReceipt({ directory: f.input.directory, receipt: tamperedEvidence, claim: f.claim, identityHash: f.backend.identityHash })).toBe(false)
  const wrongPin = { ...receipt, machineExecution: { ...receipt.machineExecution, machineIdentitySHA256: "0".repeat(64) } }
  expect(await f.backend.validateReceipt({ directory: f.input.directory, receipt: wrongPin, claim: f.claim, identityHash: f.backend.identityHash })).toBe(false)
})

test("unsettled QEMU output is journaled but cannot produce a local receipt", async () => {
  const f = await machineFixture({ status: "vm_error", vmStarted: false, cleanupConfirmed: true })
  await expect(f.backend.collect(f.input)).rejects.toThrow("Offline VM execution is uncertain")
  expect(await Bun.file(join(f.input.directory, "machine-result.json")).exists()).toBe(true)
  expect(await Bun.file(join(f.input.directory, "receipt.json")).exists()).toBe(false)
})

test("a writer may be released only from a verified stopped failure for its pinned input", async () => {
  const { input, identity, result } = await machineFixture({ commandOutcome: "failed", commandExitCode: 1 })
  const verify = (overrides: Partial<VMCheckResult>) => verifyOfflineWriterFailure(input, identity, { ...result, ...overrides })
  expect(verify({})).toBe("failed")
  expect(verify({ status: "timed_out", commandOutcome: "timeout", timedOut: true })).toBe("timed_out")
  expect(verify({ status: "vm_error", commandOutcome: "guest_error" })).toBe("failed")
  expect(() => verify({ commandOutcome: null })).toThrow("unknown")
  expect(() => verify({ commandOutcome: "passed", commandExitCode: 0 })).toThrow("unknown")
  expect(() => verify({ qemuStopped: false })).toThrow("uncertain")
  expect(() => verify({ cleanupConfirmed: false })).toThrow("uncertain")
  expect(() => verify({ requestID: crypto.randomUUID() })).toThrow("identity mismatch")
  expect(() => verify({ stderrSHA256: "0".repeat(64) })).toThrow("log identity")
})

test("result-only crash recovery rebuilds the original receipt without another VM invocation", async () => {
  const f = await machineFixture()
  await f.backend.collect(f.input)
  expect(f.executions).toBe(1)
  await Promise.all(["receipt.json", "stdout.log", "stderr.log"].map(name => unlink(join(f.input.directory, name))))
  const recover = f.backend.recover
  if (!recover) throw new Error("machine backend has no result-only recovery")
  const recovered = await recover({
    directory: f.input.directory, request: f.input.request, snapshot: f.input.snapshot,
    after: async () => "unknown", identityHash: f.backend.identityHash,
  })
  expect(recovered?.outcome).toBe("passed")
  expect(recovered?.freshness).toEqual({ before: "matched", after: "unknown" })
  if (!recovered) throw new Error("machine result did not reconstruct receipt")
  expect(await f.backend.validateReceipt({ directory: f.input.directory, receipt: recovered, claim: f.claim, identityHash: f.backend.identityHash })).toBe(true)
  expect(f.executions).toBe(1)
})

test("result-only recovery refuses a conflicting saved identity", async () => {
  const f = await machineFixture()
  await f.backend.collect(f.input)
  const path = join(f.input.directory, "machine-result.json")
  const saved = JSON.parse(await readFile(path, "utf8")) as { identityHash: string }
  await writeFile(path, JSON.stringify({ ...saved, identityHash: "0".repeat(64) }), { mode: 0o600 })
  await Promise.all(["receipt.json", "stdout.log", "stderr.log"].map(name => unlink(join(f.input.directory, name))))
  const recover = f.backend.recover
  if (!recover) throw new Error("machine backend has no result-only recovery")
  expect(await recover({
    directory: f.input.directory, request: f.input.request, snapshot: f.input.snapshot,
    after: async () => "matched", identityHash: f.backend.identityHash,
  })).toBeUndefined()
  expect(f.executions).toBe(1)
  expect(await Bun.file(join(f.input.directory, "receipt.json")).exists()).toBe(false)
})

test("stale or unknown machine freshness is recorded as not-run without starting QEMU", async () => {
  const f = await machineFixture()
  const receipt = await f.backend.collect({ ...f.input, before: "unknown", after: async () => "unknown" })
  expect(receipt.outcome).toBe("not_run")
  expect(receipt.machineExecution).toEqual({ state: "not_started", machineIdentitySHA256: f.identity.identityHash })
  expect(receipt.freshness).toEqual({ before: "unknown", after: "unknown" })
  expect(f.executions).toBe(0)
  expect(await f.backend.validateReceipt({ directory: f.input.directory, receipt, claim: f.claim, identityHash: f.backend.identityHash })).toBe(true)
  const result = JSON.parse(await Bun.file(join(f.input.directory, "machine-result.json")).text())
  expect(result.state).toBe("not_run")
  expect(result.result).toBeNull()
})
