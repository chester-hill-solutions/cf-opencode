import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { readWorkspaceHead, readWorkspaceRevision } from "../../../runtime/stow/workspace.mjs"
import { StowWorkspaceCheckSource } from "../../../src/stow-workspace-check-source.ts"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot.ts"
import { collectWorkspaceCheck, observeWorkspaceCheck, readLocalCheck, removeOwned, runDocker } from "../../../scripts/workspace-check-docker.ts"

// Only create the sleeper after the actual staged edit and offline profile have been checked.
const command = `import assert from "node:assert/strict";
assert.equal(await Bun.file("README.md").text(),"standalone seeded base\\nedited by standalone OpenCode\\n");
assert.equal(process.getuid(),65532);
assert.deepEqual(Object.keys(require("node:os").networkInterfaces()).filter(n=>n!=="lo"),[]);
await Bun.spawn(["/bin/sleep","90"]).exited`.replaceAll("\n", " ")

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
  assert.notEqual(snapshot.tree, base.snapshot.tree)
  if (imageID !== undefined) assert.match(imageID, /^sha256:[0-9a-f]{64}$/)
  const processCheck = imageID ? await interrupt(directory, snapshot, imageID) : undefined
  return async () => {
    assert.deepEqual(await source.head(base.snapshot.workspaceRepository), identity)
    assert.equal((await project()).canonicalJSON, snapshot.canonicalJSON)
    return { ...identity, snapshotSHA256: snapshot.snapshotSHA256, processCheck }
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
