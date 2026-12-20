import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspaceCheckRequestFrom } from "../../../src/workspace-check"
import { parseWorkspaceCheckCollectorClaim } from "../../../src/workspace-check-dispatch"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { processes } from "./selected-check.mjs"
import { observeCheckContainment } from "../../../scripts/workspace-check-containment"
import { readWorkspaceCheckHandle, collectWorkspaceCheck, readLocalCheck, runDocker } from "../../../scripts/workspace-check-docker"
import { consumeWorkspaceCheckOutput, assertSnapshotIdentity, retainedCompletion } from "../../../scripts/workspace-check-runner"

// Hold the first acknowledgement while both streams flood, then reconnect
// using the saved offsets while the original process is still contained.
async function slowReader(directory: string, requestID: string) {
  const handle = await readWorkspaceCheckHandle(directory)
  assert.equal(handle.requestID, requestID)
  const deadline = performance.now() + 12000
  const offsets = { stdout: 5, stderr: 9 }
  let empty: (() => Promise<boolean>) | undefined
  while (!empty && performance.now() < deadline) {
    await consumeWorkspaceCheckOutput(directory, handle, async segment => {
      if (segment.stdout.length < 5 || segment.stderr.length < 9) return { stdout: 0, stderr: 0 }
      const rows = await processes(handle.containerID)
      const sleeper = rows.find((row: { comm: string }) => row.comm === "sleep")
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

// One test-only Miniflare service call. Never accept a caller-selected image or command.
const input = await Bun.stdin.json()
const claim = parseWorkspaceCheckCollectorClaim(input.claim)
const request = workspaceCheckRequestFrom(claim.workspaceCheck)
assert.equal(request.imageID, process.env.WORK_CHECK_IMAGE)
assert.deepEqual(request.argv, ["bun", "test"])
const snapshot = await verifyWorkspaceCheckSnapshot(input.source)
assertSnapshotIdentity(snapshot, claim.workspaceCheck)
const directory = await mkdtemp(join(tmpdir(), "work-receipt-"))
try {
  const timeout = process.env.WORK_CHECK_CASE === "timeout"
  let starts = 0
  let empty: (() => Promise<boolean>) | undefined
  await collectWorkspaceCheck({ directory, request, snapshot, before: "matched", after: async () => "unknown",
    async docker(args, options) {
      if (args[0] !== "start") return runDocker(args, options)
      assert.equal(++starts, 1)
      if (!timeout) return runDocker(args, options)
      const execution = runDocker(args, options)
      const reader = slowReader(directory, request.requestID).then(witness => { empty = witness })
      const [result, read] = await Promise.allSettled([execution, reader])
      if (read.status === "rejected") throw read.reason
      if (result.status === "rejected") throw result.reason
      return result.value
    },
  })
  const { receipt } = await readLocalCheck(directory)
  assert.ok(receipt?.cleanupConfirmed)
  assert.equal(receipt.outcome, timeout ? "timeout" : "passed")
  assert.equal(receipt.exitCode, timeout ? null : 0)
  if (timeout) {
    assert.equal(await empty?.(), true)
    console.error("Linux Work containment", JSON.stringify({ requestID: request.requestID, starts,
      saved: { stdout: 5, stderr: 9 }, foreignRejected: true, emptyCgroup: true }))
  }
  assert.equal(starts, 1)
  const completion = await retainedCompletion(directory, claim, receipt)
  for (const stream of ["stdout", "stderr"] as const) {
    assert.equal(receipt.logs[stream].capturedBytes, 65536)
    assert.equal(receipt.logs[stream].truncated, true)
    assert.ok(Buffer.from(completion.logs[`${stream}Base64`], "base64").includes("private-check-marker"))
  }
  process.stdout.write(JSON.stringify(completion))
} finally {
  await rm(directory, { recursive: true, force: true })
}
