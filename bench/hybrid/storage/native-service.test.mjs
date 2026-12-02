import assert from "node:assert/strict"
import test from "node:test"
import { qualifyNativeService } from "./native-service.mjs"

const cacheRoot = process.env.STOW_FIXTURE_CACHE
const sourceRoot = process.env.STOW_FIXTURE_SOURCE

test("standalone native Stow persists the workspace contract across abrupt process restarts", {
  skip: !cacheRoot && "Set STOW_FIXTURE_CACHE to the parent directory containing the pinned 0.4.4 node_modules.",
  timeout: 120_000,
}, async () => {
  const proof = await qualifyNativeService(cacheRoot, sourceRoot)
  assert.equal(proof.stow, "0.4.4")
  assert.equal(proof.native.status, "passed")
  assert.equal(proof.native.generations.length, 5)
  assert.equal(proof.native.abruptStops.length, 5)
  assert.equal(proof.native.abruptStops.filter(stop => stop.signal === "SIGKILL").length, 5)
  assert.ok(proof.native.inventory.objects > 0 && proof.native.inventory.objects <= proof.limits.objects)
  assert.ok(proof.native.inventory.payloadBytes <= proof.limits.bytes)
  assert.ok(proof.embeddedUsage.chunks > 0 && proof.embeddedUsage.records > 0)
  const testedPaths = new Set(proof.source.files.map(file => file.path))
  for (const required of ["runtime/stow/workspace.mjs", "runtime/stow/workspace-core.mjs", "runtime/stow/workspace-format.mjs", "runtime/stow/workspace-writers.mjs"]) {
    assert.ok(testedPaths.has(required), `source proof omitted ${required}`)
  }
  assert.ok(proof.source.files.every(file => /^[0-9a-f]{64}$/.test(file.sha256)))
  assert.deepEqual(proof.comparison, {
    sameGitTree: true,
    sameFilesAndModes: true,
    nativeGitTree: proof.native.gitTree,
    embeddedGitTree: proof.embedded.gitTree,
  })
})
