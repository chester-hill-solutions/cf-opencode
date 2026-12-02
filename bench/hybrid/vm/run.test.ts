import { afterAll, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { fixtureFiles } from "../../comparison/fixtures"
import { buildWorkspaceRevisionSnapshot } from "../../../src/workspace-revision-snapshot"
import { parseWorkspaceRepositoryReceipt } from "../../../src/workspace-repository"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { getOfflineQemuIdentity, PINNED_CHECKER_IMAGE, runOfflineQemuCheck, verifyOfflineQemuWorkspaceEdits, type OfflineQemuInput, type OfflineQemuOptions, type OfflineQemuWorkspaceChange } from "./run"

const hasFixture = Boolean(process.env.ABOITEAU_VM_INTENT && process.env.ABOITEAU_VM_SNAPSHOT)
const vmTest = hasFixture ? test : test.skip
const vmOptions: OfflineQemuOptions = { accelerator: "hvf", timeoutGraceMs: 12_000 }
const runEvidence: Array<Record<string, unknown>> = []

function saveRunEvidence(scenario: string, result: Awaited<ReturnType<typeof runOfflineQemuCheck>>) {
  runEvidence.push({
    scenario, requestID: result.requestID, commitOID: result.commitOID, treeOID: result.treeOID, snapshotSHA256: result.snapshotSHA256,
    status: result.status, accelerator: result.accelerator, invocationCount: result.invocation.filter(value => value === "-accel").length,
    vmStarted: result.vmStarted, qemuStopped: result.qemuStopped, qemuExitCode: result.qemuExitCode, qemuSignal: result.qemuSignal,
    qemuStartedAt: result.qemuStartedAt, qemuFinishedAt: result.qemuFinishedAt,
    commandOutcome: result.commandOutcome, commandExitCode: result.commandExitCode, commandSignal: result.commandSignal,
    timedOut: result.timedOut, outputExceeded: result.outputExceeded, cleanupConfirmed: result.cleanupConfirmed,
    rootfsCacheHit: result.rootfsCacheHit,
    qemuSHA256: result.qemuSHA256, kernelSHA256: result.kernelSHA256, runnerSHA256: result.runnerSHA256,
    guestInitSHA256: result.guestInitSHA256, rootfsPreparerSHA256: result.rootfsPreparerSHA256,
    rootfsSHA256: result.rootfsSHA256, initramfsSHA256: result.initramfsSHA256, error: result.error,
    ...(result.workspaceEdits ? { workspaceEdits: result.workspaceEdits } : {}),
    stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes, stdoutSHA256: result.stdoutSHA256, stderrSHA256: result.stderrSHA256,
  })
}

afterAll(async () => {
  const outputPath = process.env.ABOITEAU_VM_EVIDENCE
  if (!outputPath || runEvidence.length === 0) return
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, `${JSON.stringify({ schemaVersion: 1, profile: "offline-qemu-arm64-v1", platform: process.platform, arch: process.arch, imageID: "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2", runs: runEvidence }, null, 2)}\n`)
})

async function loadFixture(): Promise<OfflineQemuInput & { intent: { request: Record<string, unknown>; snapshotSHA256: string } }> {
  const intentPath = process.env.ABOITEAU_VM_INTENT
  const snapshotPath = process.env.ABOITEAU_VM_SNAPSHOT
  if (!intentPath || !snapshotPath) throw new Error("Set the verified fixture paths to run guest tests")
  return {
    intent: JSON.parse(await readFile(intentPath, "utf8")),
    request: JSON.parse(await readFile(intentPath, "utf8")).request,
    snapshot: JSON.parse(await readFile(snapshotPath, "utf8")),
  } as OfflineQemuInput & { intent: { request: Record<string, unknown>; snapshotSHA256: string } }
}

async function changedFixture(content: string, timeoutMs: number): Promise<OfflineQemuInput> {
  const fixture = await loadFixture()
  const verified = await verifyWorkspaceCheckSnapshot(fixture.snapshot)
  const files = verified.files.map(file => ({
    path: file.path,
    mode: file.mode === "100755" ? 0o755 : 0o644,
    data: Buffer.from(file.contentBase64, "base64"),
  }))
  const target = files.find(file => file.path === "test/basic.test.ts")
  if (!target) throw new Error("Pinned fixture is missing test/basic.test.ts")
  target.data = Buffer.from(content)
  const revision = await buildWorkspaceRevisionSnapshot(
    verified.workspaceRepository, verified.commit, randomUUID(), files,
  )
  return {
    request: { ...fixture.request, requestID: randomUUID(), commitOID: revision.commit, timeoutMs },
    snapshot: revision,
  }
}

async function workspaceEditEnvelope(input: OfflineQemuInput, finalFiles: Array<{ path: string; mode: "100644" | "100755"; bytes: number; sha256: string }>, changes: OfflineQemuWorkspaceChange[]) {
  const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot), hash = (value: string) => createHash("sha256").update(value).digest("hex")
  const base = {
    schemaVersion: 1 as const, status: "verified" as const,
    requestID: (input.request as { requestID: string }).requestID,
    inputCommitOID: snapshot.commit, inputTreeOID: snapshot.tree, inputSnapshotSHA256: snapshot.snapshotSHA256,
    finalFiles, finalFilesSHA256: hash(JSON.stringify(finalFiles)), changes,
  }
  return { ...base, changesSHA256: hash(JSON.stringify(base)) }
}

async function workspaceChangeFixture(upsertBytes = Buffer.from([0, 255, 16, 128])) {
  const input = await localEditFixture(), snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot)
  const original = snapshot.files.find(file => file.path === "src/cli.ts")
  if (!original) throw new Error("Fixture lacks src/cli.ts")
  const upsert = { path: original.path, action: "upsert" as const, mode: "100755" as const,
    dataBase64: upsertBytes.toString("base64"), bytes: upsertBytes.length,
    sha256: createHash("sha256").update(upsertBytes).digest("hex") }
  const deletedPath = "src/index.ts"
  const changed = snapshot.files.filter(file => file.path !== deletedPath && file.path !== original.path)
    .map(file => {
      const bytes = Buffer.from(file.contentBase64, "base64")
      return { path: file.path, mode: file.mode, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
    })
  changed.push({ path: original.path, mode: "100755", bytes: upsert.bytes, sha256: upsert.sha256 })
  changed.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  const deleted = { path: deletedPath, action: "delete" as const }
  const envelope = await workspaceEditEnvelope(input, changed, [upsert, deleted].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return { input, envelope, upsert }
}

async function localEditFixture(): Promise<OfflineQemuInput> {
  const binding = parseWorkspaceRepositoryReceipt({ schemaVersion: 1, bindingID: randomUUID(), repository: "https://github.com/example/offline-vm-fixture",
    baseBranch: "main", workingBranch: "offline/vm-check", status: "bound", baseCommit: "a".repeat(40) })
  const files = Object.entries(fixtureFiles.ledger).map(([path, content]) => ({ path, mode: 0o644, data: Buffer.from(content) }))
  const snapshot = await buildWorkspaceRevisionSnapshot(binding, binding.baseCommit, randomUUID(), files)
  return { request: { requestID: randomUUID(), expectedBindingID: binding.bindingID, commitOID: snapshot.commit,
    argv: ["bun", "test"], imageID: PINNED_CHECKER_IMAGE, timeoutMs: 30_000 }, snapshot }
}

function expectSingleLaunchAndCleanExit(result: Awaited<ReturnType<typeof runOfflineQemuCheck>>) {
  expect(result.vmStarted).toBe(true)
  expect(result.qemuStopped).toBe(true)
  expect(result.cleanupConfirmed).toBe(true)
  expect(result.qemuExitCode).toBe(0)
  expect(result.qemuSignal).toBeNull()
  expect(result.invocation.filter((value, index) => value === "-accel" && index + 1 < result.invocation.length).length).toBe(1)
  expect(result.accelerator).toBe("hvf")
}

test("rejects invalid requests and missing accelerator selection", async () => {
  await expect(runOfflineQemuCheck({ request: {}, snapshot: {} }, { accelerator: "hvf" })).rejects.toThrow()
  await expect(runOfflineQemuCheck({ request: {}, snapshot: {} }, {} as OfflineQemuOptions)).rejects.toThrow("explicitly")
})

test("revalidates exact binary edits and deletions against the pinned snapshot", async () => {
  const fixture = await workspaceChangeFixture()
  const verified = await verifyOfflineQemuWorkspaceEdits(fixture.input.request, fixture.input.snapshot, fixture.envelope)
  expect(verified.status).toBe("verified")
  expect(verified.changes.map(change => [change.path, change.action])).toEqual([
    ["src/cli.ts", "upsert"], ["src/index.ts", "delete"],
  ])
  const upsert = verified.changes[0]
  if (!upsert || upsert.action !== "upsert") throw new Error("binary file update was not exported")
  expect(Buffer.from(upsert.dataBase64, "base64")).toEqual(Buffer.from([0, 255, 16, 128]))
})

test("rejects omitted deletions, tampered bytes, and edits beyond repository bounds", async () => {
  const fixture = await workspaceChangeFixture()
  const missingDelete = await workspaceEditEnvelope(fixture.input, fixture.envelope.finalFiles, [fixture.upsert])
  await expect(verifyOfflineQemuWorkspaceEdits(fixture.input.request, fixture.input.snapshot, missingDelete)).rejects.toThrow("omitted a deletion")
  const tampered = structuredClone(fixture.envelope)
  const first = tampered.changes[0]
  if (!first || first.action !== "upsert") throw new Error("binary file update was not exported")
  first.dataBase64 = Buffer.from([1, 2, 3]).toString("base64")
  await expect(verifyOfflineQemuWorkspaceEdits(fixture.input.request, fixture.input.snapshot, tampered)).rejects.toThrow("bytes do not match")
  const oversized = await workspaceChangeFixture(Buffer.alloc(256 * 1024 + 1, 23))
  await expect(verifyOfflineQemuWorkspaceEdits(oversized.input.request, oversized.input.snapshot, oversized.envelope)).rejects.toThrow("malformed")
})

vmTest("refuses a changed pre-claim identity before launching QEMU", async () => {
  const fixture = await loadFixture()
  const identity = await getOfflineQemuIdentity("hvf")
  await expect(runOfflineQemuCheck(fixture, {
    ...vmOptions,
    expectedIdentity: { ...identity, rootfsSHA256: "0".repeat(64) },
  })).rejects.toThrow("refusing to launch QEMU")
}, 180_000)

vmTest("runs the verified pinned snapshot in a disposable arm64 guest", async () => {
  const fixture = await loadFixture()
  const expectedIdentity = await getOfflineQemuIdentity("hvf")
  const result = await runOfflineQemuCheck(fixture, { ...vmOptions, expectedIdentity })
  saveRunEvidence("passed", result)
  expect(result.status).toBe("completed")
  expect(result.commandExitCode).toBe(0)
  expect(result.commandSignal).toBeNull()
  expect(result.commandOutcome).toBe("passed")
  expect(result.timedOut).toBe(false)
  expect(result.snapshotSHA256).toBe(fixture.intent.snapshotSHA256)
  expect(result.rootfsCacheHit).toBe(true)
  expect(result.rootfsSHA256).toMatch(/^[0-9a-f]{64}$/)
  expect(result.kernelSHA256).toMatch(/^[0-9a-f]{64}$/)
  expectSingleLaunchAndCleanExit(result)
}, 180_000)

vmTest("exports exact bounded binary writes, mode changes and deletions after a real VM test", async () => {
  const input = await changedFixture(
    'import { test } from "bun:test"\nimport { chmod, rm, writeFile } from "node:fs/promises"\ntest("creates a controlled native edit", async () => { const bytes = new Uint8Array([0, 255, 16, 128]); await writeFile("src/cli.ts", bytes); await chmod("src/cli.ts", 0o755); await writeFile("test/native-capture.bin", bytes); await rm("src/index.ts") })\n',
    30_000,
  )
  const expectedIdentity = await getOfflineQemuIdentity("hvf")
  const result = await runOfflineQemuCheck(input, { ...vmOptions, expectedIdentity, captureWorkspaceChanges: true })
  saveRunEvidence("workspace-edit-export", result)
  expect(result.status).toBe("completed")
  expect(result.commandOutcome).toBe("passed")
  expect(result.workspaceEdits?.status).toBe("verified")
  const validated = await verifyOfflineQemuWorkspaceEdits(input.request, input.snapshot, result.workspaceEdits)
  expect(validated.changes.map(change => [change.path, change.action])).toEqual([
    ["src/cli.ts", "upsert"], ["src/index.ts", "delete"], ["test/native-capture.bin", "upsert"],
  ])
  const changedScript = validated.changes[0], addedBinary = validated.changes[2]
  if (!changedScript || changedScript.action !== "upsert" || !addedBinary || addedBinary.action !== "upsert") throw new Error("VM edit export omitted expected upsert")
  expect(changedScript.mode).toBe("100755")
  expect(Buffer.from(addedBinary.dataBase64, "base64")).toEqual(Buffer.from([0, 255, 16, 128]))
  expectSingleLaunchAndCleanExit(result)
}, 180_000)

vmTest("fails closed when a passing guest leaves an unsupported symlink", async () => {
  const input = await changedFixture(
    'import { test } from "bun:test"\nimport { symlink } from "node:fs/promises"\ntest("creates an unsupported link", async () => { await symlink("src/cli.ts", "test/unsupported-link") })\n',
    30_000,
  )
  const expectedIdentity = await getOfflineQemuIdentity("hvf")
  const result = await runOfflineQemuCheck(input, { ...vmOptions, expectedIdentity, captureWorkspaceChanges: true })
  saveRunEvidence("unsupported-symlink", result)
  expect(result.status).toBe("vm_error")
  expect(result.commandOutcome).toBe("guest_error")
  expect(result.error).toBe("workspace export failed closed")
  expect(result.workspaceEdits).toBeUndefined()
  expectSingleLaunchAndCleanExit(result)
}, 180_000)

vmTest("preserves a real nonzero test exit distinctly from VM cleanup", async () => {
  const input = await changedFixture(
    'import { expect, test } from "bun:test"\ntest("expected failure", () => { expect(1).toBe(2) })\n',
    20_000,
  )
  const expectedIdentity = await getOfflineQemuIdentity("hvf")
  const result = await runOfflineQemuCheck(input, { ...vmOptions, expectedIdentity })
  saveRunEvidence("failed-test", result)
  expect(result.status).toBe("completed")
  expect(result.commandExitCode).toBe(1)
  expect(result.commandSignal).toBeNull()
  expect(result.commandOutcome).toBe("failed")
  expect(result.timedOut).toBe(false)
  expect(result.rootfsCacheHit).toBe(true)
  expectSingleLaunchAndCleanExit(result)
}, 180_000)

vmTest("bounds a real hanging test and records timeout plus cleanup", async () => {
  const input = await changedFixture(
    'import { test } from "bun:test"\ntest("never settles", async () => await new Promise<void>(() => {}))\n',
    1_500,
  )
  const expectedIdentity = await getOfflineQemuIdentity("hvf")
  const result = await runOfflineQemuCheck(input, { ...vmOptions, expectedIdentity })
  saveRunEvidence("timed-out-test", result)
  expect(result.status).toBe("timed_out")
  expect(result.commandOutcome).toBe("timeout")
  expect(result.timedOut).toBe(true)
  expect(result.commandSignal).not.toBeNull()
  expect(result.rootfsCacheHit).toBe(true)
  expectSingleLaunchAndCleanExit(result)
}, 180_000)
