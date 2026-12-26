import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspaceCheckRequestFrom, type WorkspaceCheckLocalReceipt, type WorkspaceCheckRequest } from "../../../src/workspace-check"
import { parseWorkspaceCheckCollectorClaim } from "../../../src/workspace-check-dispatch"
import { verifyWorkspaceCheckSnapshot, type VerifiedWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { interrupt, processes } from "./selected-check.mjs"
import { observeCheckContainment } from "../../../scripts/workspace-check-containment"
import { readWorkspaceCheckHandle, stopWorkspaceCheck, collectWorkspaceCheck, readLocalCheck, runDocker, sameHandle, type DockerRunner } from "../../../scripts/workspace-check-docker"
import { consumeWorkspaceCheckOutput, assertSnapshotIdentity, retainedCompletion } from "../../../scripts/workspace-check-runner"

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

// Hold the first acknowledgement while both streams flood, then reconnect
// using the saved offsets while the original process is still contained.
async function slowReader(directory: string, requestID: string): Promise<() => Promise<boolean>> {
  const handle = await readWorkspaceCheckHandle(directory)
  assert.equal(handle.requestID, requestID)
  const deadline = performance.now() + 12000
  const offsets = { stdout: 5, stderr: 9 }
  let empty: (() => Promise<boolean>) | undefined
  while (!empty && performance.now() < deadline) {
    await consumeWorkspaceCheckOutput(directory, handle, async segment => {
      if (segment.stdout.length < 5 || segment.stderr.length < 9) return { stdout: 0, stderr: 0 }
      const rows = await processes(handle.containerID)
      const sleeper = rows.find((row: { comm: string; pid: string }) => row.comm === "sleep")
      if (!sleeper) return { stdout: 0, stderr: 0 }
      empty = await observeCheckContainment(handle.containerID, Number(sleeper.pid))
      await Bun.sleep(1500)
      return offsets
    })
    if (!empty) await Bun.sleep(100)
  }
  assert.ok(empty)
  await assert.rejects(consumeWorkspaceCheckOutput(directory, { ...handle, requestID: crypto.randomUUID() },
    async segment => segment.cursors))
  const end = await consumeWorkspaceCheckOutput(directory, handle, async segment => {
    for (const key of ["stdout", "stderr"] as const) {
      assert.equal(segment[key].length, 65536 - offsets[key])
      assert.deepEqual(segment.streams[key], { truncation: "proven", eof: false })
    }
    return segment.cursors
  })
  assert.deepEqual(end, { stdout: 65536, stderr: 65536 })
  assert.equal(await empty(), false)
  return empty
}

async function verifyLogs(directory: string, receipt: WorkspaceCheckLocalReceipt,
  expected?: Partial<Record<"stdout" | "stderr", string>>) {
  for (const stream of ["stdout", "stderr"] as const) {
    const bytes = await readFile(join(directory, stream + ".log"))
    const record = receipt.logs[stream]
    assert.equal(record.sha256, digest(bytes), stream + " receipt digest")
    assert.equal(record.capturedBytes, bytes.byteLength, stream + " captured byte count")
    assert.ok(record.capturedBytes <= 65536)
    assert.equal(record.truncated, record.bytes > record.capturedBytes)
    if (expected?.[stream] !== undefined) {
      assert.equal(bytes.toString("utf8"), expected[stream], stream + " output")
      assert.equal(record.bytes, Buffer.byteLength(expected[stream]), stream + " observed byte count")
      assert.equal(record.truncated, false)
    }
    assert.equal(bytes.includes(Buffer.from("private-check-marker")), false, "private Work marker must not enter command receipts")
  }
}

async function runCommandMatrix(root: string, snapshot: VerifiedWorkspaceCheckSnapshot, workRequest: WorkspaceCheckRequest) {
  const cases: {
    name: string
    argv: string[]
    stdinPath?: string
    expected?: Partial<Record<"stdout" | "stderr", string>>
    outcome: WorkspaceCheckLocalReceipt["outcome"]
    exitCode: number | null
  }[] = [
    {
      name: "js-stdin",
      argv: ["bun", "-e", "const value=await Bun.stdin.text();if(value!==\"edited\")process.exit(3);process.stdout.write(\"js-stdin-ok\\n\")"],
      stdinPath: "input.txt",
      expected: { stdout: "js-stdin-ok\n", stderr: "" },
      outcome: "passed", exitCode: 0,
    },
    {
      name: "python3-stdin",
      argv: ["/usr/bin/python3", "-I", "-S", "-B", "-c", "import json, sys; value=sys.stdin.read(); assert json.loads(json.dumps(value)) == 'edited'; sys.stdout.write('python-stdin-ok\\n')"],
      stdinPath: "input.txt",
      expected: { stdout: "python-stdin-ok\n", stderr: "" },
      outcome: "passed", exitCode: 0,
    },
    {
      name: "bun-build",
      argv: ["bun", "build", "build-entry.js", "--outfile", "matrix-build.js"],
      outcome: "passed", exitCode: 0,
    },
    {
      name: "missing-executable",
      argv: ["/aboiteau-qualification/missing-executable"],
      expected: { stdout: "", stderr: "Checker preparation or command launch failed.\n" },
      outcome: "collector_error", exitCode: 125,
    },
    {
      name: "stale-before", argv: ["bun", "-e", "process.exit(3)"],
      expected: { stdout: "", stderr: "" }, outcome: "not_run", exitCode: null,
    },
  ]
  const evidence: Record<string, unknown>[] = []
  const matrixRoot = join(root, "command-matrix")
  await mkdir(matrixRoot, { mode: 0o700 })
  for (const item of cases) {
    const directory = join(matrixRoot, item.name)
    await mkdir(directory, { mode: 0o700 })
    const request: WorkspaceCheckRequest = {
      requestID: randomUUID(),
      expectedBindingID: snapshot.workspaceRepository.bindingID,
      commitOID: snapshot.commit,
      argv: [...item.argv],
      imageID: workRequest.imageID,
      timeoutMs: 30000,
      ...(item.stdinPath ? { stdinPath: item.stdinPath } : {}),
    }
    let starts = 0
    const docker: DockerRunner = (args, options) => {
      if (args[0] === "start") starts++
      return runDocker(args, options)
    }
    const before = item.outcome === "not_run" ? "stale" : "matched"
    const expectedStarts = before === "matched" ? 1 : 0
    const receipt = await collectWorkspaceCheck({
      directory, request, snapshot, before, after: async () => before, docker,
    })
    assert.deepEqual(receipt.request, request)
    assert.equal(receipt.outcome, item.outcome, item.name + " outcome")
    assert.equal(receipt.exitCode, item.exitCode, item.name + " exit")
    assert.equal(receipt.cleanupConfirmed, true, item.name + " cleanup")
    assert.equal(receipt.mode, "committed_only")
    assert.equal(receipt.freshness.before, before)
    assert.equal(receipt.freshness.after, before)
    assert.equal(receipt.baselineChecks, "not_run")
    assert.equal(receipt.testOrConfigChanges, "not_evaluated")
    assert.equal(starts, expectedStarts, item.name + " start count")
    await verifyLogs(directory, receipt, item.expected)

    await assert.rejects(collectWorkspaceCheck({
      directory, request, snapshot, before: "matched", after: async () => "matched", docker,
    }), /Existing evidence is never rerun/)
    assert.equal(starts, expectedStarts, item.name + " must not execute twice")
    evidence.push({
      case: item.name,
      outcome: receipt.outcome,
      exitCode: receipt.exitCode,
      starts,
      cleanup: receipt.cleanupConfirmed,
      stdout: { bytes: receipt.logs.stdout.bytes, capturedBytes: receipt.logs.stdout.capturedBytes, truncated: receipt.logs.stdout.truncated,
        sha256: receipt.logs.stdout.sha256.slice(0, 12) },
      stderr: { bytes: receipt.logs.stderr.bytes, capturedBytes: receipt.logs.stderr.capturedBytes, truncated: receipt.logs.stderr.truncated,
        sha256: receipt.logs.stderr.sha256.slice(0, 12) },
    })
  }

  console.error("Linux command matrix", JSON.stringify(evidence))
}

// The second message can only confirm cleanup for the original attempt.
const channel = createInterface({ input: process.stdin })
const messages = channel[Symbol.asyncIterator]()
const first = await messages.next()
assert.ok(!first.done)
const input = JSON.parse(first.value)
const claim = parseWorkspaceCheckCollectorClaim(input.claim)
const request = workspaceCheckRequestFrom(claim.workspaceCheck)
assert.equal(request.imageID, process.env.WORK_CHECK_IMAGE)
assert.deepEqual(request.argv, ["bun", "test"])
const snapshot = await verifyWorkspaceCheckSnapshot(input.source)
assertSnapshotIdentity(snapshot, claim.workspaceCheck)
const root = await mkdtemp(join(tmpdir(), "work-receipt-"))
const directory = join(root, "work")
const identity = { requestID: request.requestID, attemptID: claim.attemptID }
async function awaitCleanup() {
  const deadline = setTimeout(() => channel.close(), 20000)
  try {
    const command = await messages.next()
    assert.ok(!command.done)
    assert.deepEqual(JSON.parse(command.value), identity)
  } finally { clearTimeout(deadline) }
}
let needsRemoval = false
try {
  const scenario = process.env.WORK_CHECK_CASE ?? "passed"
  if (scenario === "collector-loss") {
    const proof = await interrupt(directory, snapshot, request.imageID, {
      request, async beforeRemoval() {
        console.log(JSON.stringify({ ...identity, lost: true }))
        await awaitCleanup()
      },
    })
    assert.deepEqual(proof, { requestID: identity.requestID, starts: 1, sameHandle: true, removed: true, emptyCgroup: true })
    console.error("Linux Work reconnect", JSON.stringify({
      ...identity, ...proof, signal: "SIGKILL", saved: { stdout: 5, stderr: 9 }, retainedPerStream: 65536,
      foreignRejected: true, eof: false, outcome: "unknown",
    }))
    console.log(JSON.stringify({ ...proof, attemptID: identity.attemptID }))
  } else await collect(scenario)
} finally {
  channel.close()
  if (needsRemoval) assert.ok(await stopWorkspaceCheck(directory, await readWorkspaceCheckHandle(directory)))
  await rm(root, { recursive: true, force: true })
}

async function collect(scenario: string) {
  await mkdir(directory, { mode: 0o700 })
  const ambiguousStop = scenario === "ambiguous-stop"
  const interrupted = ["timeout", "cancelled", "ambiguous-stop"].includes(scenario)
  const controller = new AbortController()
  let starts = 0
  let empty: (() => Promise<boolean>) | undefined
  const receipt = await collectWorkspaceCheck({
    directory, request, snapshot, before: "matched", after: async () => "unknown",
    ...(scenario === "cancelled" || ambiguousStop ? { signal: controller.signal } : {}),
    async docker(args, options) {
      // Lose the first removal request before Docker handles it. Keep the
      // running job available for observation until Work confirms its hold.
      if (ambiguousStop && args[0] === "rm") {
        needsRemoval = true
        throw new Error("Injected removal transport failure")
      }
      if (args[0] !== "start") return runDocker(args, options)
      assert.equal(++starts, 1)
      if (!interrupted) return runDocker(args, options)
      const execution = runDocker(args, options)
      const reader = slowReader(directory, request.requestID).then(witness => {
        empty = witness
        if (scenario === "cancelled" || ambiguousStop) controller.abort()
      })
      const [result, read] = await Promise.allSettled([execution, reader])
      if (read.status === "rejected") throw read.reason
      if (result.status === "rejected") throw result.reason
      return result.value
    },
  })
  assert.deepEqual((await readLocalCheck(directory)).receipt, receipt)
  assert.equal(starts, 1)
  assert.equal(receipt.request.requestID, request.requestID)
  assert.equal(receipt.cleanupConfirmed, !ambiguousStop)
  const expectedByScenario: Record<string, { outcome: WorkspaceCheckLocalReceipt["outcome"]; exitCode: number | null }> = {
    passed: { outcome: "passed", exitCode: 0 },
    failed: { outcome: "failed", exitCode: 1 },
    timeout: { outcome: "timeout", exitCode: null },
    cancelled: { outcome: "cancelled", exitCode: null },
    "ambiguous-stop": { outcome: "cleanup_unknown", exitCode: null },
  }
  const expected = expectedByScenario[scenario]
  assert.ok(expected)
  assert.equal(receipt.outcome, expected.outcome)
  assert.equal(receipt.exitCode, expected.exitCode)
  if (scenario === "passed") await runCommandMatrix(root, snapshot, request)
  const complete = await retainedCompletion(directory, claim, receipt)
  for (const stream of ["stdout", "stderr"] as const) {
    assert.equal(receipt.logs[stream].capturedBytes, 65536)
    assert.equal(receipt.logs[stream].truncated, true)
    assert.ok(Buffer.from(complete.logs[`${stream}Base64`], "base64").includes(Buffer.from("private-check-marker")))
  }
  if (ambiguousStop) {
    const handle = await readWorkspaceCheckHandle(directory)
    assert.ok(needsRemoval && empty)
    assert.equal(await empty(), false)
    console.log(JSON.stringify({ completion: complete }))
    await awaitCleanup()
    assert.equal(await empty(), false)
    needsRemoval = false
    assert.equal(await stopWorkspaceCheck(directory, handle), true)
    assert.ok(sameHandle(handle, JSON.parse(await readFile(join(directory, "removed.json"), "utf8"))))
  }
  if (interrupted) {
    assert.equal(await empty?.(), true)
    console.error("Linux Work containment", JSON.stringify({
      ...identity, starts, outcome: receipt.outcome, exitCode: receipt.exitCode,
      saved: { stdout: 5, stderr: 9 }, foreignRejected: true, emptyCgroup: true,
    }))
  }
  console.log(JSON.stringify(ambiguousStop
    ? { ...identity, starts, sameHandle: true, removed: true, emptyCgroup: true }
    : { completion: complete }))
}
