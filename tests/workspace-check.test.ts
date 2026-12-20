import { expect, test } from "bun:test"
import { parseWorkspaceCheckIntent, parseWorkspaceCheckLocalReceipt, parseWorkspaceCheckRequest, sameWorkspaceCheckRequest, workspaceCheckObservation, workspaceCheckRequestFrom, workspaceCheckRequestSHA256, type WorkspaceCheckMachineExecution } from "../src/workspace-check"
import { checkBinding, checkRequest } from "./fixtures/workspace-check"

test("check requests strictly bind bounded argv, full object ID, image and idempotency identity", async () => {
  const request = await checkRequest()
  expect(parseWorkspaceCheckRequest(request)).toEqual(request)
  const mutations = [{ ...request, commitOID: "main" }, { ...request, commitOID: "-" + "a".repeat(39) }, { ...request, imageID: "checker:latest" }, { ...request, timeoutMs: 120001 }, { ...request, timeoutMs: 0 }, { ...request, timeoutMs: 1.5 }, { ...request, argv: [] }, { ...request, argv: ["--eval", "x"] }, { ...request, argv: ["bun", "SECRET\n"] }, { ...request, argv: ["bun", ...Array(65).fill("a")] }, { ...request, argv: Array(6).fill("x".repeat(2048)) }, { ...request, token: "SECRET" }]
  for (const input of mutations) expect(() => parseWorkspaceCheckRequest(input)).toThrow("invalid or unsupported")
  // Explicit shell commands remain explicit argv; there is no implicit shell.
  expect(parseWorkspaceCheckRequest({ ...request, argv: ["/bin/sh", "-c", "exit 0"] }).argv).toEqual(["/bin/sh", "-c", "exit 0"])
  expect(sameWorkspaceCheckRequest(request, { ...request, argv: ["bun", "other.ts"] })).toBe(false)
  expect(await workspaceCheckRequestSHA256(request)).toBe(await workspaceCheckRequestSHA256({ ...request }))
  expect(await workspaceCheckRequestSHA256(request)).not.toBe(await workspaceCheckRequestSHA256({ ...request, timeoutMs: 2 }))
  const legacySerialization = JSON.stringify({ requestID: request.requestID, expectedBindingID: request.expectedBindingID,
    commitOID: request.commitOID, argv: request.argv, imageID: request.imageID, timeoutMs: request.timeoutMs })
  const legacyDigest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(legacySerialization))),
    byte => byte.toString(16).padStart(2, "0")).join("")
  expect(await workspaceCheckRequestSHA256(request)).toBe(legacyDigest)
  for (const target of ["head", "BASE", null, 1, {}]) {
    expect(() => parseWorkspaceCheckRequest({ ...request, target })).toThrow("invalid or unsupported")
  }
})

test("bound-base target is identity-bearing and must name the recorded base commit", async () => {
  const request = await checkRequest()
  const boundBase = { ...request, commitOID: checkBinding.baseCommit, target: "bound_base" as const }
  const { target: _target, ...legacyHead } = boundBase
  expect(parseWorkspaceCheckRequest(boundBase)).toEqual(boundBase)
  expect(sameWorkspaceCheckRequest(boundBase, legacyHead)).toBe(false)
  expect(await workspaceCheckRequestSHA256(boundBase)).not.toBe(await workspaceCheckRequestSHA256(legacyHead))

  const intent = { ...boundBase, schemaVersion: 1, mode: "committed_only", binding: checkBinding,
    status: "requested", createdAt: 10, source: null, checksNotRun: true, worktreeChanges: "unverified" }
  expect(parseWorkspaceCheckIntent(intent).target).toBe("bound_base")
  expect(workspaceCheckRequestFrom(parseWorkspaceCheckIntent(intent))).toEqual(boundBase)
  expect(() => parseWorkspaceCheckIntent({ ...intent, commitOID: request.commitOID })).toThrow("invalid or unsupported")

  const log = { sha256: "a".repeat(64), bytes: 0, capturedBytes: 0, truncated: false }
  const receipt = { schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request: boundBase,
    binding: checkBinding, treeOID: "b".repeat(40), sourceSHA256: "c".repeat(64), platform: "linux/amd64",
    startedAt: 10, finishedAt: 20, outcome: "passed", exitCode: 0, cleanupConfirmed: true,
    freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified", baselineChecks: "not_run",
    testOrConfigChanges: "not_evaluated", logs: { stdout: log, stderr: log } }
  expect(parseWorkspaceCheckLocalReceipt(receipt).request.target).toBe("bound_base")
  expect(() => parseWorkspaceCheckLocalReceipt({ ...receipt, request: { ...request, target: "bound_base" } }))
    .toThrow("invalid or unsupported")
})

test("server intents cannot claim execution or misbind export identity", async () => {
  const request = await checkRequest()
  const intent = { ...request, schemaVersion: 1, mode: "committed_only", binding: checkBinding, status: "requested", createdAt: 10, source: null, checksNotRun: true, worktreeChanges: "unverified" }
  expect(parseWorkspaceCheckIntent(intent).status).toBe("requested")
  expect(sameWorkspaceCheckRequest(request, parseWorkspaceCheckIntent(intent))).toBe(true)
  expect(await workspaceCheckRequestSHA256(parseWorkspaceCheckIntent(intent))).toBe(await workspaceCheckRequestSHA256(request))
  for (const input of [{ ...intent, status: "passed" }, { ...intent, checksNotRun: false }, { ...intent, source: { treeOID: "c".repeat(40), sourceSHA256: "d".repeat(64) } }, { ...intent, status: "exported" }, { ...intent, expectedBindingID: "33333333-3333-4333-8333-333333333333" }]) expect(() => parseWorkspaceCheckIntent(input)).toThrow()
})

test("local receipt validator never upgrades incomplete cleanup or relabels provenance", async () => {
  const request = await checkRequest()
  const log = { sha256: "a".repeat(64), bytes: 0, capturedBytes: 0, truncated: false }
  const receipt = { schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding: checkBinding, treeOID: "b".repeat(40), sourceSHA256: "c".repeat(64), platform: "linux/amd64", startedAt: 10, finishedAt: 20, outcome: "passed", exitCode: 0, cleanupConfirmed: true, freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: log, stderr: log } }
  expect(parseWorkspaceCheckLocalReceipt(receipt).outcome).toBe("passed")
  expect(parseWorkspaceCheckLocalReceipt(receipt).machineExecution).toBeUndefined()
  expect(workspaceCheckObservation(receipt)).toEqual({
    request: { requestID: request.requestID, bindingID: request.expectedBindingID, commitOID: request.commitOID },
    outcome: "passed", exitCode: 0, cleanup: "confirmed",
    streams: { stdout: { bytes: 0, capturedBytes: 0, truncated: false }, stderr: { bytes: 0, capturedBytes: 0, truncated: false } },
    argv: "withheld", output: "redacted",
  })
  expect(workspaceCheckObservation({ ...receipt, outcome: "cleanup_unknown", cleanupConfirmed: false, exitCode: null }))
    .toMatchObject({ outcome: "cleanup_unknown", cleanup: "unknown", exitCode: null })
  const observation = JSON.stringify(workspaceCheckObservation({ ...receipt, logs: { stdout: { ...log, bytes: 100000, capturedBytes: 65536, truncated: true }, stderr: log } }))
  expect(observation).toContain('"bytes":100000')
  expect(observation).toContain('"truncated":true')
  for (const secret of [request.argv[0], receipt.sourceSHA256, log.sha256, "stdout.log", '"logs"']) expect(observation).not.toContain(secret)
  expect(() => workspaceCheckObservation({ ...receipt, outcome: "passed", exitCode: null })).toThrow("invalid or unsupported")
  const machineExecution: WorkspaceCheckMachineExecution = { state: "measured", startedAt: 10, stoppedAt: 20, machineIdentitySHA256: "e".repeat(64), receiptSHA256: "f".repeat(64) }
  expect(parseWorkspaceCheckLocalReceipt({ ...receipt, machineExecution }).machineExecution).toEqual(machineExecution)
  const notStarted: WorkspaceCheckMachineExecution = { state: "not_started", machineIdentitySHA256: "e".repeat(64) }
  expect(parseWorkspaceCheckLocalReceipt({ ...receipt, outcome: "not_run", exitCode: null, freshness: { before: "unknown", after: "unknown" }, machineExecution: notStarted }).machineExecution).toEqual(notStarted)
  for (const machine of [
    { ...machineExecution, startedAt: -1 },
    { ...machineExecution, stoppedAt: 1021 },
    { ...machineExecution, receiptSHA256: "bad" },
    { state: "not_started", machineIdentitySHA256: "e".repeat(64), extra: true },
  ]) expect(() => parseWorkspaceCheckLocalReceipt({ ...receipt, machineExecution: machine })).toThrow()
  for (const input of [{ ...receipt, provenance: "server" }, { ...receipt, exitCode: 1 }, { ...receipt, cleanupConfirmed: false }, { ...receipt, baselineChecks: "passed" }, { ...receipt, testOrConfigChanges: "none" }, { ...receipt, finishedAt: 9 }, { ...receipt, logs: { stdout: { ...log, bytes: 1 }, stderr: log } }]) expect(() => parseWorkspaceCheckLocalReceipt(input)).toThrow()
})
