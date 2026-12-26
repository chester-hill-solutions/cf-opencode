import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, appendFile } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { startNativeWorkspaceStore } from "../storage/native-service.mjs"
import { parseWorkspaceCheckIntent } from "../../../src/workspace-check.ts"
import { readReview } from "../../../src/conversation/workspace-review.ts"
import { matchesReviewHead } from "../../../src/conversation/workspace-review-selection.ts"
import { readWorkspaceHead, readWorkspaceRevision } from "../../../runtime/stow/workspace.mjs"
import { exportWorkspaceObjects, readWorkspaceCheckpoint, restoreWorkspaceObjects } from "../storage/backup.mjs"
import { StowWorkspaceCheckSource } from "../../../src/stow-workspace-check-source.ts"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot.ts"
import { consumeWorkspaceCheckOutput } from "../../../scripts/workspace-check-runner.ts"
import { observeCheckContainment } from "../../../scripts/workspace-check-containment.ts"
import { stopWorkspaceCheck, readWorkspaceCheckHandle, collectWorkspaceCheck, observeWorkspaceCheck, readLocalCheck, removeOwned, runDocker } from "../../../scripts/workspace-check-docker.ts"

// Only create the sleeper after the actual staged edit and offline profile have been checked.
export const executable = { path: 'verify.sh', executable: true, data: '#!/bin/sh\necho selected\n' }
const verifyFiles = `import assert from "node:assert/strict";
assert.equal(await Bun.file("README.md").text(),"standalone seeded base\\nedited by standalone OpenCode\\n");
assert.equal(process.getuid(),65532);
assert.deepEqual(Object.keys(require("node:os").networkInterfaces()).filter(n=>n!=="lo"),[]);
assert.equal(await Bun.file("verify.sh").text(),${JSON.stringify(executable.data)});
assert.equal(require("node:fs").statSync("verify.sh").mode & 0o777,0o755);`.replaceAll("\n", " ")
const output = { stdout: "O".repeat(65536), stderr: "E".repeat(65536) }
const offsets = { stdout: 5, stderr: 9 }
// The descendant inherits ignored TERM through exec; validate that in /proc.
// A new short sleep appears only after both writes succeeded. Comparing two
// such PIDs *after* collector loss avoids relying on host/container clock sync.
const writer = 'set -e; i=0; while [ "$i" -lt 45 ]; do sleep 1; printf "late-out-$i"; printf "late-err-$i" >&2; i=$((i+1)); done'
const command = verifyFiles + `process.stdout.write("O".repeat(131072));process.stderr.write("E".repeat(131072));` +
  `const child=Bun.spawn(["/bin/sh","-c",'trap "" TERM; exec /bin/sleep 90']);` +
  `const writer=Bun.spawn(["/bin/sh","-c",${JSON.stringify(writer)}],{stdout:"inherit",stderr:"inherit"});` +
  `await Promise.all([child.exited,writer.exited])`

async function replay(directory, handle, hashes) {
  const wrong = { ...handle, collectorID: randomUUID() }
  let exposed = false
  await assert.rejects(consumeWorkspaceCheckOutput(directory, wrong, async segment => {
    exposed = true
    return segment.cursors
  }))
  assert.equal(exposed, false)
  const end = await consumeWorkspaceCheckOutput(directory, handle, async segment => {
    for (const key of ["stdout", "stderr"]) {
      assert.deepEqual(segment.streams[key], { truncation: "proven", eof: false })
      const suffix = Buffer.from(segment[key])
      if (hashes) assert.equal(createHash("sha256").update(suffix).digest("hex"), hashes[key])
      else assert.equal(suffix.toString(), output[key].slice(offsets[key]))
    }
    return segment.cursors
  })
  assert.deepEqual(end, { stdout: output.stdout.length, stderr: output.stderr.length })
}

async function savePrefixes(directory, handle, work) {
  let delayed = false
  const hashes = {}
  const deadline = performance.now() + 5000
  for (;;) {
    const saved = await consumeWorkspaceCheckOutput(directory, handle, async segment => {
      if (work && !delayed && segment.stdout.length >= offsets.stdout && segment.stderr.length >= offsets.stderr) {
        delayed = true
        await Bun.sleep(1500)
        return { stdout: 0, stderr: 0 }
      }
      if (segment.streams.stdout.truncation !== "proven" || segment.streams.stderr.truncation !== "proven" ||
          segment.stdout.length < output.stdout.length || segment.stderr.length < output.stderr.length) {
        return { stdout: 0, stderr: 0 }
      }
      for (const key of ["stdout", "stderr"]) {
        const bytes = Buffer.from(segment[key])
        if (work) {
          assert.ok(bytes.includes(Buffer.from("private-check-marker")))
          hashes[key] = createHash("sha256").update(bytes.subarray(offsets[key])).digest("hex")
        } else assert.equal(bytes.toString(), output[key])
      }
      return offsets
    })
    if (saved.stdout) return work ? hashes : undefined
    assert.ok(performance.now() < deadline, "checker output not retained")
    await Bun.sleep(25)
  }
}


if (import.meta.main) {
  const { directory, request, raw, handle, hashes } = await Bun.stdin.json()
  if (handle) {
    await replay(directory, handle, hashes)
    process.exit(0)
  }
  const snapshot = await verifyWorkspaceCheckSnapshot(raw)
  await collectWorkspaceCheck({ directory, request, snapshot, before: "matched", after: async () => "unknown",
    async docker(args, options) {
      if (args[0] === "start") await appendFile(join(directory, "starts"), args.at(-1) + "\n")
      return runDocker(args, options)
    },
  })
  throw new Error("Collector exited before interruption")
}

export async function processes(name) {
  const result = await runDocker(["top", name, "-eo", "pid,ppid,comm"], { timeoutMs: 5000 })
  assert.equal(result.exitCode, 0)
  assert.ok(!result.timedOut && !result.outputExceeded)
  const rows = Buffer.from(result.stdout).toString().trim().split("\n").slice(1)
  return rows.map(row => {
    const [pid, parent, comm] = row.trim().split(/\s+/)
    assert.match(pid, /^\d+$/)
    return { pid, parent, comm }
  })
}

async function waitForChild(directory, collector, work) {
  const deadline = performance.now() + 30_000
  while (performance.now() < deadline && collector.exitCode === null) {
    const { journal } = await readLocalCheck(directory)
    if (journal?.phase === "start_requested" && (await observeWorkspaceCheck(directory)).status === "running") {
      const rows = await processes(journal.containerName)
      const writer = rows.find(row => row.comm === "sh" && rows.some(child => child.parent === row.pid && child.comm === "sleep"))
      const sleeper = rows.find(row => row.comm === "sleep" && rows.some(parent => parent.pid === row.parent && parent.comm === "bun"))
      if (work && sleeper) return { journal, rows }
      if (writer && sleeper && writer.parent === sleeper.parent) return { journal, rows: rows.filter(row => row.parent !== writer.pid) }
    }
    await Bun.sleep(100)
  }
  throw new Error("No live checker descendant witnessed")
}

async function witnessLateWrites(handle, stable) {
  const writer = stable.find(row => row.comm === "sh")
  assert.ok(writer)
  const deadline = performance.now() + 8000
  let prior
  while (performance.now() < deadline) {
    const rows = await processes(handle.containerID)
    assert.deepEqual(rows.filter(row => row.parent !== writer.pid), stable)
    const tick = rows.find(row => row.parent === writer.pid && row.comm === "sleep")
    if (tick && prior && tick.pid !== prior) return rows
    if (tick) prior = tick.pid
    await Bun.sleep(100)
  }
  throw new Error("No successful write pair observed after collector loss")
}

/** @param {{request: import("../../../src/workspace-check").WorkspaceCheckRequest, beforeRemoval: () => Promise<void>}} [work] */
export async function interrupt(directory, snapshot, imageID, work) {
  await mkdir(directory, { mode: 0o700 })
  const request = work?.request ?? { requestID: randomUUID(), expectedBindingID: snapshot.workspaceRepository.bindingID,
    commitOID: snapshot.commit, imageID, timeoutMs: 60_000, argv: ["bun", "-e", command] }
  const input = JSON.stringify({ directory, request, raw: JSON.parse(snapshot.canonicalJSON) })
  const collector = Bun.spawn([process.execPath, "--no-env-file", "--no-install", import.meta.path], {
    stdin: new Blob([input]), stdout: "ignore", stderr: "inherit", env: { PATH: process.env.PATH },
  })
  try {
    const { journal, rows } = await waitForChild(directory, collector, work)
    assert.deepEqual(journal.request, request)
    assert.equal(journal.sourceSHA256, snapshot.snapshotSHA256)
    for (const { pid } of rows) await readFile(`/proc/${pid}/stat`)
    const handle = await readWorkspaceCheckHandle(directory)
    assert.equal(handle.requestID, request.requestID)
    assert.equal(handle.collectorID, journal.collectorID)
    const sleeper = rows.find(row => row.comm === "sleep")
    const mask = /^SigIgn:\s+([0-9a-f]+)$/mi.exec(await readFile(`/proc/${sleeper.pid}/status`, "utf8"))
    assert.ok(mask && (BigInt("0x" + mask[1]) & (1n << 14n)), "descendant must ignore SIGTERM")
    const empty = await observeCheckContainment(handle.containerID, Number(sleeper.pid))
    const hashes = await savePrefixes(directory, handle, work)
    collector.kill("SIGKILL")
    await collector.exited
    assert.equal(collector.signalCode, "SIGKILL")
    assert.deepEqual(await observeWorkspaceCheck(directory), { status: "running", requestID: request.requestID, executionRetried: false })
    const witnessed = work ? rows : await witnessLateWrites(handle, rows)
    const reader = Bun.spawn([process.execPath, "--no-env-file", "--no-install", import.meta.path], {
      stdin: new Blob([JSON.stringify({ directory, handle, hashes })]), stdout: "ignore", stderr: "inherit",
      env: { PATH: process.env.PATH }, timeout: 10000,
    })
    assert.equal(await reader.exited, 0)
    if (work) await work.beforeRemoval()
    const finalRows = await processes(handle.containerID)
    for (const row of rows) assert.ok(finalRows.some(current => isDeepStrictEqual(current, row)))
    assert.equal(await empty(), false)
    assert.equal((await readFile(join(directory, "snapshot.json"), "utf8")), snapshot.canonicalJSON)
    assert.ok(await stopWorkspaceCheck(directory, handle))
    assert.equal(await empty(), true, "owned cgroup must be empty after removal")
    for (const { pid } of [...witnessed, ...finalRows]) await assert.rejects(readFile(`/proc/${pid}/stat`), { code: "ENOENT" })
    assert.deepEqual(await observeWorkspaceCheck(directory), { status: "unknown", requestID: request.requestID, executionRetried: false })
    assert.deepEqual((await readLocalCheck(directory)).journal, journal)
    assert.equal(await readFile(join(directory, "starts"), "utf8"), handle.containerID + "\n")
    if (work) return { requestID: request.requestID, starts: 1, sameHandle: true, removed: true, emptyCgroup: true }
    return { requestID: request.requestID, imageID, reconnected: "running", lateWritesObserved: true, truncation: "both", eof: false, removedProcesses: finalRows.length, emptyCgroup: true, saved: offsets, retainedPerStream: 65536, replayed: true, outcome: "unknown" }
  } finally {
    if (collector.exitCode === null && !collector.signalCode) collector.kill("SIGKILL")
    await collector.exited
    const { journal } = await readLocalCheck(directory)
    if (journal && !await Bun.file(join(directory, "removed.json")).exists()) await removeOwned(runDocker, journal.containerName, request.requestID, journal.containerID ? journal : journal.collectorID)
  }
}

export async function selectedCheck({ api, base, baseRevision, selected, directory, imageID }) {
  const source = checkSource(api, base, baseRevision)
  const project = async () => verifyWorkspaceCheckSnapshot(await source.snapshot(selected, base.snapshot.workspaceRepository))
  const snapshot = await project()
  const identity = { revisionID: selected, commit: snapshot.commit, tree: snapshot.tree }
  assert.deepEqual(await source.head(base.snapshot.workspaceRepository), identity)
  const selectedRevision = await readWorkspaceRevision(api, selected)
  assert.equal(selectedRevision.revisionID, selected, "the selected revision must exist exactly")
  assert.equal(selectedRevision.parentRevision, baseRevision, "selected edit is not a direct child of its approved base")
  assert.notEqual(snapshot.tree, base.snapshot.tree)
  if (imageID !== undefined) assert.match(imageID, /^sha256:[0-9a-f]{64}$/)
  await mkdir(directory, { mode: 0o700 })
  const processCheck = imageID ? await interrupt(join(directory, "interrupted"), snapshot, imageID) : undefined
  const interruptedEvidence = processCheck ? await readLocalCheck(join(directory, "interrupted")) : undefined
  const first = imageID ? await boundedCheck(source, identity, snapshot, join(directory, "selected"), imageID) : undefined
  const { restore, restoredCheck } = await restoreSelection(api, base, baseRevision, identity, snapshot, directory, imageID)
  if (imageID) assert.equal(new Set([processCheck.requestID, first.requestID, restoredCheck.requestID]).size, 3)
  return async () => {
    assert.deepEqual(await source.head(base.snapshot.workspaceRepository), identity)
    assert.equal((await project()).canonicalJSON, snapshot.canonicalJSON)
    if (interruptedEvidence) {
      assert.deepEqual(await readLocalCheck(join(directory, "interrupted")), interruptedEvidence,
        "the interrupted request remains unknown and is never retried")
      assert.deepEqual(await observeWorkspaceCheck(join(directory, "interrupted")),
        { status: "unknown", requestID: processCheck.requestID, executionRetried: false })
    }
    return { ...identity, bindingID: snapshot.workspaceRepository.bindingID, snapshotSHA256: snapshot.snapshotSHA256,
      processCheck, selectedCheck: first, restore, restoredCheck, offlineChecks: imageID ? "passed" : "unverified" }
  }
}

// Exercise Review with the retained local receipt; no server dispatch or independent custody is implied.
export async function reviewSelection(source, identity, intent, directory) {
  const { receipt } = await readLocalCheck(directory)
  assert.ok(receipt, "missing selected check receipt")
  assert.deepEqual(receipt.freshness, { before: "matched", after: "matched" })
  const review = await readReview(intent.binding, {
    reviewHead: async binding => {
      const head = await source.head(binding)
      assert.deepEqual(head, identity, "review selection changed")
      return { commit: head.commit, tree: head.tree, observedAt: Date.now() }
    },
    list: async () => [intent],
  }, { get: async requestID => ({ requestID, status: "completed", receipt }) })
  assert.equal(matchesReviewHead(review.head, identity), true)
  assert.equal(review.repository?.bindingID, intent.binding.bindingID)
  const [check] = review.checks
  assert.equal(check.comparison, "matches")
  assert.equal(check.result?.cleanup, "confirmed")
  assert.equal(check.result.outcome, "passed", "failed execution is not a passing check")
  assert.equal(check.result.exitCode, 0)
  assert.equal(review.coverage.worktree, "unverified")
  return { revisionID: identity.revisionID, requestID: check.requestID, outcome: check.result.outcome, comparison: check.comparison,
    commit: check.commit, tree: check.tree, snapshotSHA256: receipt.sourceSHA256, provenance: check.result.provenance }
}

async function boundedCheck(source, identity, snapshot, directory, imageID) {
  const binding = snapshot.workspaceRepository
  const request = { requestID: randomUUID(), expectedBindingID: binding.bindingID, commitOID: snapshot.commit,
    imageID, timeoutMs: 30_000, argv: ["bun", "-e", verifyFiles] }
  const intent = parseWorkspaceCheckIntent({ ...request, schemaVersion: 1, mode: "committed_only", binding,
    status: "exported", checksNotRun: true, worktreeChanges: "unverified", createdAt: Date.now(),
    source: { treeOID: snapshot.tree, sourceSHA256: snapshot.snapshotSHA256 } })
  await mkdir(directory, { mode: 0o700 })
  assert.deepEqual(await source.head(binding), identity, "selected revision changed before execution")
  await collectWorkspaceCheck({ directory, request, snapshot, before: "matched",
    after: async () => isDeepStrictEqual(await source.head(binding), identity) ? "matched" : "stale" })
  return reviewSelection(source, identity, intent, directory)
}

async function restoreSelection(api, base, baseRevision, identity, snapshot, directory, imageID) {
  const checkpoint = await readWorkspaceCheckpoint(api, base.workspaceID)
  assert.equal(checkpoint.revisionID, identity.revisionID)
  const backup = await exportWorkspaceObjects(api, identity.revisionID, base.workspaceID)
  const destination = await startNativeWorkspaceStore({ cacheRoot: join(import.meta.dir, "../storage"),
    dataDir: join(directory, "data"), cacheDir: join(directory, "cache") })
  try {
    const restored = await restoreWorkspaceObjects(destination.objects, backup, checkpoint)
    const source = checkSource(destination.objects, base, baseRevision)
    const binding = snapshot.workspaceRepository
    assert.deepEqual(await source.head(binding), identity, "restored selection changed")
    const revision = await readWorkspaceRevision(destination.objects, identity.revisionID)
    assert.equal(revision.parentRevision, baseRevision)
    const copy = await verifyWorkspaceCheckSnapshot(await source.snapshot(revision.revisionID, binding))
    assert.equal(copy.canonicalJSON, snapshot.canonicalJSON, "restored snapshot changed")
    const tool = revision.files.find(file => file.path === executable.path)
    assert.equal(tool?.mode, 0o755)
    assert.equal(Buffer.from(tool.data).toString("hex"), Buffer.from(executable.data).toString("hex"))
    const executableSHA256 = createHash("sha256").update(tool.data).digest("hex")
    const restoredCheck = imageID ? await boundedCheck(source, identity, copy, join(directory, "restored"), imageID) : undefined
    return { restore: { ...checkpoint, ...restored, parentRevision: revision.parentRevision,
      commit: copy.commit, tree: copy.tree, snapshotSHA256: copy.snapshotSHA256, executableSHA256, mode: tool.mode }, restoredCheck }
  } finally {
    const stop = await destination.stop()
    assert.ok(!stop.timedOut, "restored store did not stop")
  }
}

export function checkSource(api, base, baseRevision) {
  return new StowWorkspaceCheckSource({
    head: async () => (await readWorkspaceHead(api)).revisionID,
    async read(id) {
      const revision = await readWorkspaceRevision(api, id)
      return { ...revision, files: revision.files.map(({ path, mode, data }) => ({ path, mode, data })) }
    },
    base: async () => ({ revisionID: baseRevision, snapshot: JSON.parse(base.snapshot.canonicalJSON) }),
  })
}
