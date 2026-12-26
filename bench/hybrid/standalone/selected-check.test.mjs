import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyWorkspaceEdits, createWorkspace, publishWorkspaceCheck, readWorkspaceHead, readWorkspaceRevision } from "../../../runtime/stow/workspace.mjs"
import { exportWorkspaceObjects, readWorkspaceCheckpoint, restoreWorkspaceObjects } from "../storage/backup.mjs"
import { buildWorkspaceRevisionSnapshot } from "../../../src/workspace-revision-snapshot.ts"
import { parseWorkspaceRepositoryReceipt } from "../../../src/workspace-repository.ts"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot.ts"
import { checkRequest, fakeCheckDocker } from "../../../tests/fixtures/workspace-check.ts"
import { collectWorkspaceCheck } from "../../../scripts/workspace-check-docker.ts"
import { checkSource, selectedCheck, reviewSelection } from "./selected-check.mjs"
import { memoryApi } from "../storage/workspace-test-helpers.mjs"

async function fixture() {
  const api = memoryApi()
  const workspaceID = crypto.randomUUID()
  const baseRevision = crypto.randomUUID()
  const imported = parseWorkspaceRepositoryReceipt({ schemaVersion: 1, repository: "https://github.com/example/selected-check",
    baseBranch: "main", workingBranch: "work/selected-check", bindingID: crypto.randomUUID(), status: "bound", baseCommit: "a".repeat(40) })
  const baseFiles = [{ path: "README.md", data: new TextEncoder().encode("base\n"), mode: 0o644 },
    { path: "bin/tool", data: new TextEncoder().encode("tool\n"), mode: 0o755 }]
  const root = await buildWorkspaceRevisionSnapshot(imported, imported.baseCommit, baseRevision, baseFiles)
  const binding = { ...imported, baseCommit: root.commit }
  const snapshot = await verifyWorkspaceCheckSnapshot({ ...root, workspaceRepository: binding })
  const base = { workspaceID, snapshot }
  assert.equal((await createWorkspace(api, baseFiles.map(({ path, data, mode }) => ({ path, data, executable: mode === 0o755 })), baseRevision)).status, "committed")
  const selected = await applyWorkspaceEdits(api, baseRevision, [{ path: "README.md", data: "selected\n" }], crypto.randomUUID())
  assert.equal(selected.status, "committed")
  return { api, base, baseRevision, selected: selected.revisionID }
}

test("same bytes, modes, and tree under a different live revision is refused by the integration gate before execution", async () => {
  const f = await fixture()
  const selectedRevision = await readWorkspaceRevision(f.api, f.selected)
  // A Stow check child differs only in revision identity, even its Git commit is unchanged.
  const restoredContent = await publishWorkspaceCheck(f.api, { requestID: crypto.randomUUID(),
    inputRevision: f.selected, completionSHA256: "a".repeat(64) })
  assert.equal(restoredContent.status, "committed")
  const laterRevision = await readWorkspaceRevision(f.api, restoredContent.revisionID)
  assert.deepEqual(laterRevision.files.map(file => [file.path, file.mode, Buffer.from(file.data)]),
    selectedRevision.files.map(file => [file.path, file.mode, Buffer.from(file.data)]))

  const source = checkSource(f.api, f.base, f.baseRevision)
  const selectedSnapshot = await verifyWorkspaceCheckSnapshot(await source.snapshot(f.selected, f.base.snapshot.workspaceRepository))
  const laterSnapshot = await verifyWorkspaceCheckSnapshot(await source.snapshot(restoredContent.revisionID, f.base.snapshot.workspaceRepository))
  assert.equal(laterSnapshot.tree, selectedSnapshot.tree, "independently reconstructed Git tree is byte-identical")
  assert.equal(laterSnapshot.commit, selectedSnapshot.commit)
  assert.deepEqual(await source.head(f.base.snapshot.workspaceRepository), {
    revisionID: restoredContent.revisionID, commit: laterSnapshot.commit, tree: selectedSnapshot.tree,
  })

  const directory = await mkdtemp(join(tmpdir(), "selected-check-gate-"))
  try {
    await assert.rejects(selectedCheck({ api: f.api, base: f.base, baseRevision: f.baseRevision,
      selected: f.selected, directory }), error => error instanceof assert.AssertionError && error.message.includes("revisionID"))
    assert.deepEqual(await readdir(directory), [], "refusal precedes interrupted or successful check execution")
    assert.deepEqual(await readWorkspaceHead(f.api), { revisionID: restoredContent.revisionID }, "the later head is untouched")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Stow backup and restore preserve the selected revision, ancestry, file bytes, and executable mode", async () => {
  const f = await fixture()
  const checkpoint = await readWorkspaceCheckpoint(f.api, f.base.workspaceID)
  assert.equal(checkpoint.revisionID, f.selected)
  const archive = await exportWorkspaceObjects(f.api, f.selected, f.base.workspaceID)
  const restored = memoryApi()
  restored.create = async () => {}
  restored.list = async () => ({ keys: [...restored.objects.keys()] })
  const result = await restoreWorkspaceObjects(restored, archive, checkpoint)
  assert.ok(result.restoredObjects > 0)
  const source = checkSource(restored, f.base, f.baseRevision)
  const binding = f.base.snapshot.workspaceRepository
  const originalHead = await checkSource(f.api, f.base, f.baseRevision).head(binding)
  assert.deepEqual(await source.head(binding), originalHead)
  const [original, copy] = await Promise.all([readWorkspaceRevision(f.api, f.selected), readWorkspaceRevision(restored, f.selected)])
  assert.equal(copy.parentRevision, f.baseRevision)
  assert.deepEqual(copy.files.map(file => [file.path, file.mode, Buffer.from(file.data)]),
    original.files.map(file => [file.path, file.mode, Buffer.from(file.data)]))
  assert.equal((await verifyWorkspaceCheckSnapshot(await source.snapshot(f.selected, binding))).canonicalJSON,
    (await verifyWorkspaceCheckSnapshot(await checkSource(f.api, f.base, f.baseRevision).snapshot(f.selected, binding))).canonicalJSON)
})

test("Review requires the exact retained receipt, successful exit and fresh selection", async () => {
  const f = await fixture()
  const source = checkSource(f.api, f.base, f.baseRevision)
  const binding = f.base.snapshot.workspaceRepository
  const identity = await source.head(binding)
  const snapshot = await verifyWorkspaceCheckSnapshot(await source.snapshot(f.selected, binding))
  const request = { ...await checkRequest(), expectedBindingID: binding.bindingID, commitOID: identity.commit }
  const intent = { ...request, binding, status: "exported", source: { treeOID: identity.tree, sourceSHA256: snapshot.snapshotSHA256 } }
  const root = await mkdtemp(join(tmpdir(), "selected-review-"))
  try {
    await assert.rejects(reviewSelection(source, identity, intent, root), /missing selected check receipt/)
    // Exercise the real collector journal and Review projection with a simulated process only.
    for (const [name, exitCode, after] of [["failed", 1, "matched"], ["stale", 0, "stale"], ["fresh", 0, "matched"]]) {
      const directory = await mkdtemp(join(root, name))
      const docker = fakeCheckDocker({ exitCode })
      await collectWorkspaceCheck({ directory, request, snapshot, before: "matched", after: async () => after, docker: docker.runner })
      if (name === "fresh") {
        assert.equal((await reviewSelection(source, identity, intent, directory)).comparison, "matches")
        const wrong = { ...intent, requestID: crypto.randomUUID() }
        await assert.rejects(reviewSelection(source, identity, wrong, directory), /does not match its intent/)
      } else {
        await assert.rejects(reviewSelection(source, identity, intent, directory), /failed execution|stale/)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
