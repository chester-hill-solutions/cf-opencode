import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { inlineWasmAssets } from "../../../scripts/lib/inline-wasm.ts"

/** Restore a real prepared checkout into the packaged launcher's layout, with no Git credential installed. */
export async function verifyPackagedImportRecovery({ repo, temporary, host, workspace, service, imported, laterRevision }) {
  const operator = await mkdtemp(join(temporary, "restored-peer-"))
  const root = join(operator, "scope"), packageDir = join(operator, "package")
  await mkdir(packageDir)
  const build = await Bun.build({ entrypoints: [join(repo, "scripts/serve-workspace-import.ts")], target: "bun", outdir: packageDir })
  assert.ok(build.success, "expected a standalone Bun build")
  const { entry: bundle, source } = await inlineWasmAssets(build.outputs)
  await writeFile(bundle.path, source)
  const sha256 = createHash("sha256").update(new TextEncoder().encode(source)).digest("hex")
  const tenantID = "private-import-proof", conversationID = "restored-workspace"
  const selectionFile = join(operator, "selection.json"), readyFile = join(operator, "ready.json")
  await Promise.all([
    writeFile(selectionFile, JSON.stringify({ workspaceRepository: { ...imported.binding, status: "pending", baseCommit: null } }), { mode: 0o600 }),
    writeFile(readyFile, JSON.stringify(service.ready), { mode: 0o600 }),
  ])
  const initialize = () => Bun.spawnSync([process.execPath, "--no-install", bundle.path, "init", root, tenantID, conversationID,
    conversationID, "repo", selectionFile, readyFile], { cwd: packageDir, env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "inherit" })
  const firstInstall = initialize()
  assert.equal(firstInstall.exitCode, 0)
  assert.deepEqual(JSON.parse(firstInstall.stdout.toString()), { status: "installed" })
  const peer = (await readFile(join(root, "peer-token"), "utf8")).trim()
  await Promise.all([
    cp(workspace, join(root, "checkout"), { recursive: true }),
    cp(host.stateRoot, join(root, "state"), { recursive: true }),
    cp(host.runDir, join(root, "run"), { recursive: true }),
  ])
  const repeatedInstall = initialize()
  assert.equal(repeatedInstall.exitCode, 0)
  assert.deepEqual(JSON.parse(repeatedInstall.stdout.toString()), { status: "existing" })
  assert.equal((await readFile(join(root, "peer-token"), "utf8")).trim(), peer)
  await Promise.all([chmod(join(root, "state"), 0o700), chmod(join(root, "run"), 0o700)])
  const child = Bun.spawn([process.execPath, "--no-install", bundle.path, root, "0"], {
    cwd: packageDir, env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "inherit", stdin: "ignore",
  })
  try {
    const lines = child.stdout.getReader()
    const first = await lines.read()
    lines.releaseLock()
    assert.equal(first.done, false, "restored packaged importer did not start")
    const url = new URL("/workspace/repository/import", JSON.parse(new TextDecoder().decode(first.value)).listening)
    assert.equal(url.hostname, "127.0.0.1")
    const request = binding => fetch(url, { method: "POST", headers: { authorization: `Bearer ${peer}`, "content-type": "application/json" },
      body: JSON.stringify({ schemaVersion: 1, tenantID, conversationID, binding }), signal: AbortSignal.timeout(15_000) })
    const mismatchedBase = await request({ ...imported.binding, baseCommit: "0".repeat(imported.binding.baseCommit.length) })
    assert.equal(mismatchedBase.status, 404)
    const result = await request(imported.binding)
    assert.equal(result.status, 200, "packaged host did not recover the selected private repository")
    const receipt = await result.json()
    assert.equal(receipt.reused, true)
    assert.equal(receipt.revisionID, imported.revisionID)
    assert.equal(receipt.tree, imported.tree)
    assert.equal(receipt.snapshotSHA256, imported.snapshotSHA256)
    assert.equal((await service.api("workspace-head")).revisionID, laterRevision)
    return { provisionedFromPendingSelection: true, mismatchedBaseHTTP: mismatchedBase.status, reinstallPreservedPeer: true,
      bundleSHA256: sha256, receiptStatus: result.status, reused: true, recoveredRevision: receipt.revisionID,
      githubTokenFilePresent: false, liveHeadPreserved: laterRevision, fixtureGitRequests: 0 }
  } finally {
    child.kill("SIGTERM")
    await child.exited
  }
}
