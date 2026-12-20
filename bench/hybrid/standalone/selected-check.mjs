import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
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
import { collectWorkspaceCheck, observeWorkspaceCheck, readLocalCheck, removeOwned, runDocker } from "../../../scripts/workspace-check-docker.ts"

// Only create the sleeper after the actual staged edit and offline profile have been checked.
export const executable = { path: 'verify.sh', executable: true, data: '#!/bin/sh\necho selected\n' }
const verifyFiles = `import assert from "node:assert/strict";
assert.equal(await Bun.file("README.md").text(),"standalone seeded base\\nedited by standalone OpenCode\\n");
assert.equal(process.getuid(),65532);
assert.deepEqual(Object.keys(require("node:os").networkInterfaces()).filter(n=>n!=="lo"),[]);
assert.equal(await Bun.file("verify.sh").text(),${JSON.stringify(executable.data)});
assert.equal(require("node:fs").statSync("verify.sh").mode & 0o777,0o755);`.replaceAll("\n", " ")
const command = verifyFiles + 'await Bun.spawn(["/bin/sleep","90"]).exited'

if (import.meta.main) {
  const { directory, request, raw } = await Bun.stdin.json()
  const snapshot = await verifyWorkspaceCheckSnapshot(raw)
  await collectWorkspaceCheck({ directory, request, snapshot, before: "matched", after: async () => "unknown" })
  throw new Error("Collector exited before interruption")
}

async function processes(name) {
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

async function waitForChild(directory, collector) {
  const deadline = performance.now() + 30_000
  while (performance.now() < deadline && collector.exitCode === null) {
    const { journal } = await readLocalCheck(directory)
    if (journal?.phase === "start_requested" && (await observeWorkspaceCheck(directory)).status === "running") {
      const rows = await processes(journal.containerName)
      const child = rows.find(row => row.comm === "sleep")
      if (child && rows.some(row => row.pid === child.parent && row.comm === "bun")) return { journal, rows }
    }
    await Bun.sleep(100)
  }
  throw new Error("No live checker descendant witnessed")
}

async function interrupt(directory, snapshot, imageID) {
  await mkdir(directory, { mode: 0o700 })
  const request = { requestID: randomUUID(), expectedBindingID: snapshot.workspaceRepository.bindingID,
    commitOID: snapshot.commit, imageID, timeoutMs: 60_000, argv: ["bun", "-e", command] }
  const input = JSON.stringify({ directory, request, raw: JSON.parse(snapshot.canonicalJSON) })
  const collector = Bun.spawn([process.execPath, "--no-env-file", "--no-install", import.meta.path], {
    stdin: new Blob([input]), stdout: "ignore", stderr: "inherit", env: { PATH: process.env.PATH },
  })
  try {
    const { journal, rows } = await waitForChild(directory, collector)
    assert.deepEqual(journal.request, request)
    assert.equal(journal.sourceSHA256, snapshot.snapshotSHA256)
    for (const { pid } of rows) await readFile(`/proc/${pid}/stat`)
    collector.kill("SIGKILL")
    await collector.exited
    assert.equal(collector.signalCode, "SIGKILL")
    assert.deepEqual(await observeWorkspaceCheck(directory), { status: "running", requestID: request.requestID, executionRetried: false })
    assert.deepEqual(await processes(journal.containerName), rows)
    assert.equal((await readFile(join(directory, "snapshot.json"), "utf8")), snapshot.canonicalJSON)
    assert.ok(await removeOwned(runDocker, journal.containerName, request.requestID, journal.collectorID))
    for (const { pid } of rows) await assert.rejects(readFile(`/proc/${pid}/stat`), { code: "ENOENT" })
    assert.deepEqual(await observeWorkspaceCheck(directory), { status: "unknown", requestID: request.requestID, executionRetried: false })
    assert.deepEqual((await readLocalCheck(directory)).journal, journal)
    return { requestID: request.requestID, imageID, reconnected: "running", removedProcesses: rows.length, outcome: "unknown" }
  } finally {
    if (collector.exitCode === null && !collector.signalCode) collector.kill("SIGKILL")
    await collector.exited
    const { journal } = await readLocalCheck(directory)
    if (journal) assert.ok(await removeOwned(runDocker, journal.containerName, request.requestID, journal.collectorID))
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
