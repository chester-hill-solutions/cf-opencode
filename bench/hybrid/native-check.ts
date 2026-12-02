#!/usr/bin/env bun
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile, open } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fixtureFiles } from "../comparison/fixtures.ts"
import { boundedDockerRunner, collectWorkspaceCheck, observeWorkspaceCheck, readLocalCheck, type DockerOptions, type DockerResult, type DockerRunner, type Freshness } from "../../scripts/workspace-check-docker"
import { parseWorkspaceCheckLocalReceipt, parseWorkspaceCheckRequest } from "../../src/workspace-check"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import { verifyWorkspaceCheckSnapshot } from "../../src/workspace-check-snapshot"
import { expectedLedgerFiles } from "./harness/workspace-fixture.ts"
import { readWorkspaceCheckSnapshot } from "../../workspace-check-snapshot"

const sharedVerifierPath: string = "./harness/product-workspace-verify.mjs"
const { assertExactCommittedFiles } = await import(sharedVerifierPath) as unknown as {
  assertExactCommittedFiles(files: unknown[]): void
}

type ProductIdentity = { stowRevisionID: string; sessionID: string; operationID: string }
type LocalIntent = {
  schemaVersion: 1
  provenance: "local_operator"
  request: ReturnType<typeof parseWorkspaceCheckRequest>
  binding: WorkspaceRepositoryReceipt
  stowRevisionID: string
  sessionID: string
  operationID: string
  commitOID: string
  treeOID: string
  snapshotSHA256: string
}

const imagePattern = /^sha256:[0-9a-f]{64}$/
const allowedFiles = expectedLedgerFiles()
const originalFiles = fixtureFiles.ledger

function object(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`)
  return value as Record<string, unknown>
}

export async function readProductReport(path: string): Promise<{ workspace: Record<string, unknown>; identity: ProductIdentity }> {
  const info = await lstat(path)
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 4 * 1024 * 1024, "Product report must be a bounded regular file")
  const report = object(JSON.parse(await readFile(path, "utf8")), "Product report")
  const workspace = object(report.workspace, "Product workspace result")
  const committed = object(workspace.committed, "committed workspace inspection")
  const snapshot = object(committed.workspace ?? committed, "committed workspace")
  assertProductReplay(workspace, committed, snapshot)
  assert.ok(Array.isArray(snapshot.files), "committed Product file list is required")
  assertExactCommittedFiles(snapshot.files)
  const settled = object(workspace.settled, "settled workspace turn")
  const admitted = object(workspace.admitted, "admitted workspace turn")
  return {
    workspace,
    identity: {
      stowRevisionID: String(snapshot.revisionID),
      sessionID: String(admitted.sessionID),
      operationID: String(settled.reservationID),
    },
  }
}

function assertProductReplay(workspace: Record<string, unknown>, committed: Record<string, unknown>, snapshot: Record<string, unknown>) {
  const settled = object(workspace.settled, "settled workspace turn")
  const admitted = object(workspace.admitted, "admitted workspace turn")
  const replay = object(workspace.replay, "workspace replay")
  const afterRestart = object(workspace.afterRestart, "post-restart inspection")
  const result = object(settled.result, "workspace result")
  const execution = object(settled.execution, "workspace execution")
  const terminal = object(settled.terminal, "workspace terminal")
  const retirement = object(settled.retirement, "workspace reservation retirement")
  const admittedTurn = object(admitted.turn, "admitted turn")
  const replayTurn = object(replay.turn, "replay turn")
  assert.equal(result.status, "done")
  assert.equal(execution.terminalOutcome, "succeeded")
  assert.ok(Number(execution.terminalSeq) > Number(terminal.seq))
  assert.equal(settled.reservationAfterRelease, null)
  assert.equal(retirement.reason, "released")
  assert.equal(retirement.released, true)
  assert.equal(retirement.reservationID, settled.reservationID)
  assert.equal(retirement.conversationID, settled.conversationID)
  assert.equal(result.operationId, settled.reservationID)
  assert.equal(settled.turnID, admittedTurn.id)
  assert.equal(replay.replayed, true)
  assert.equal(replay.sessionID, admitted.sessionID)
  assert.equal(replayTurn.id, admittedTurn.id)
  assert.equal(replayTurn.state, "completed")
  assert.equal(afterRestart.modelCalls, 2)
  assert.equal(afterRestart.nativeBinding, false)
  assert.deepEqual(afterRestart.effects, committed.effects)
  const restartedWorkspace = object(afterRestart.workspace, "restarted workspace")
  assert.deepEqual(restartedWorkspace.files, snapshot.files)
  assert.equal(typeof snapshot.revisionID, "string")
  assert.equal(typeof admitted.sessionID, "string")
  const effects = committed.effects
  assert.ok(Array.isArray(snapshot.files))
  assert.ok(Array.isArray(effects))
  assert.equal(effects.length, 1)
  const effect = object(effects[0], "workspace effect")
  assert.equal(effect.operationID, settled.reservationID)
  assert.equal(effect.sessionID, admitted.sessionID)
  const effectResult = object(effect.result, "workspace effect result")
  assert.equal(effectResult.status, "committed")
  assert.equal(effectResult.revisionID, snapshot.revisionID)
  assert.equal(typeof effectResult.parentRevision, "string")
  const programResult = JSON.parse(String(result.text)) as Record<string, unknown>
  assert.deepEqual(programResult, { revisionID: snapshot.revisionID, sourceVerified: true, testVerified: true })
  assert.equal(effectResult.revisionID, programResult.revisionID)
  assert.equal(afterRestart.fixtureReads, 0)
  assert.deepEqual(afterRestart.today, committed.today)
  assert.deepEqual(effects, afterRestart.effects)
}

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  }
}

function git(repository: string, home: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", repository, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    env: gitEnv(home), stdout: "pipe", stderr: "pipe", timeout: 20_000,
  })
  if (result.exitCode !== 0) throw new Error(`isolated Git failed (${args[0]}): ${result.stderr.toString().slice(0, 1000)}`)
  return result.stdout.toString().trim()
}

async function materialize(directory: string, files: Record<string, string>, observed?: unknown[]) {
  const data = new Map<string, Uint8Array>()
  if (observed) {
    for (const item of observed) {
      const file = object(item, "workspace file")
    const path = String(file.path)
    assert.ok(Array.isArray(file.data), `workspace bytes missing for ${path}`)
    data.set(path, Uint8Array.from(file.data as number[]))
    }
  }
  for (const path of Object.keys(files).sort()) {
    const target = resolve(directory, path)
    assert.ok(target.startsWith(`${directory}${sep}`), "trusted fixture path escaped synthetic repository")
    await mkdir(dirname(target), { recursive: true })
    const expectedContent = files[path]
    assert.notEqual(expectedContent, undefined, `trusted fixture is missing ${path}`)
    const content = observed ? data.get(path) : Buffer.from(expectedContent, "utf8")
    assert.ok(content, `verified workspace bytes missing for ${path}`)
    await writeFile(target, content, { mode: 0o644 })
    await chmod(target, 0o644)
  }
}

export async function createSyntheticRepository(files: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-native-workspace-"))
  try {
    const home = join(root, "private-home")
    const repository = join(root, "checkout")
    await mkdir(home, { mode: 0o700 })
    await mkdir(repository, { mode: 0o700 })
    const env = gitEnv(home)
    const init = Bun.spawnSync(["git", "-C", repository, "init", "--initial-branch=main"], { env, stdout: "pipe", stderr: "pipe", timeout: 20_000 })
    if (init.exitCode !== 0) throw new Error(`isolated Git init failed: ${init.stderr.toString().slice(0, 1000)}`)
    git(repository, home, ["remote", "add", "origin", "https://github.com/example/aboiteau-product-fixture"])
    await materialize(repository, originalFiles)
    git(repository, home, ["add", "-f", "--", ...Object.keys(originalFiles).sort()])
    git(repository, home, ["-c", "user.name=Aboiteau Local Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "frozen fixture base"])
    const baseCommit = git(repository, home, ["rev-parse", "HEAD"])
    git(repository, home, ["switch", "-c", "aboiteau/check"])
    assert.ok(Array.isArray(files), "verified Product files must be an array")
    await materialize(repository, allowedFiles, files)
    git(repository, home, ["add", "-f", "--", ...Object.keys(allowedFiles).sort()])
    git(repository, home, ["-c", "user.name=Aboiteau Local Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "verified Product workspace revision"])
    const commit = git(repository, home, ["rev-parse", "HEAD"])
    assert.equal(git(repository, home, ["rev-parse", `${commit}^`]), baseCommit, "native check commit must be exactly the second fixture commit")
    assert.equal(git(repository, home, ["status", "--porcelain", "--untracked-files=all"]), "", "synthetic check checkout must be clean")
    return { root, home, repository, baseCommit, commit }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function storeIntent(directory: string, value: LocalIntent) {
  const path = join(directory, "native-intent.json")
  const handle = await open(path, "wx", 0o600)
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync() }
  finally { await handle.close() }
}

async function existingEvidence(directory: string, imageID: string, identity: ProductIdentity) {
  const metadata = await lstat(directory)
  assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink() && (metadata.mode & 0o077) === 0,
    "existing evidence directory must be private")
  const intentPath = join(directory, "native-intent.json")
  const intentInfo = await lstat(intentPath)
  assert.ok(intentInfo.isFile() && !intentInfo.isSymbolicLink() && intentInfo.size <= 32768, "native intent invalid")
  const saved = object(JSON.parse(await readFile(intentPath, "utf8")), "saved native intent") as unknown as LocalIntent
  assert.equal(saved.provenance, "local_operator")
  assert.equal(saved.schemaVersion, 1)
  assert.deepEqual(Object.keys(saved).sort(), ["binding", "commitOID", "operationID", "provenance", "request", "schemaVersion", "sessionID", "snapshotSHA256", "stowRevisionID", "treeOID"].sort())
  const binding = parseWorkspaceRepositoryReceipt(saved.binding)
  assert.equal(saved.stowRevisionID, identity.stowRevisionID)
  assert.equal(saved.sessionID, identity.sessionID)
  assert.equal(saved.operationID, identity.operationID)
  const request = parseWorkspaceCheckRequest(saved.request)
  assert.equal(request.expectedBindingID, binding.bindingID)
  assert.equal(request.imageID, imageID)
  assert.deepEqual(request.argv, ["bun", "test"])
  assert.equal(saved.commitOID, request.commitOID)
  assert.match(saved.treeOID, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
  assert.match(saved.snapshotSHA256, /^[0-9a-f]{64}$/)
  let starts = 0
  const docker: DockerRunner = async (args: string[], options: DockerOptions): Promise<DockerResult> => {
    if (args[0] === "start") starts++
    return boundedDockerRunner()(args, options)
  }
  const observation = await observeWorkspaceCheck(directory, docker)
  assert.equal(starts, 0, "historical intent must never start another checker")
  const observed = object(observation, "collector observation")
  const local = await readLocalCheck(directory)
  if (local.receipt) {
    const receipt = parseWorkspaceCheckLocalReceipt(observed.receipt)
    assert.deepEqual(receipt.request, request)
    assert.equal(receipt.request.commitOID, saved.commitOID)
    assert.equal(receipt.treeOID, saved.treeOID)
    assert.equal(receipt.sourceSHA256, saved.snapshotSHA256)
    assert.deepEqual(receipt.binding, binding)
    assert.deepEqual(receipt, local.receipt)
  } else {
    assert.equal(observed.executionRetried, false)
  }
  return { observation, status: "existing" as const }
}

export async function runNativeCheck(receiptPath: string, imageID: string, evidenceDirectory: string) {
  assert.match(imageID, imagePattern, "pass the exact local checker image ID")
  const { workspace, identity } = await readProductReport(resolve(receiptPath))
  const evidence = resolve(evidenceDirectory)
  const existing = await lstat(evidence).then(() => true, error => {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false
    throw error
  })
  if (existing) return existingEvidence(evidence, imageID, identity)
  await mkdir(evidence, { mode: 0o700 })

  const committed = object(workspace.committed, "committed workspace inspection")
  const snapshotSource = object(committed.workspace ?? committed, "committed workspace")
  assert.ok(Array.isArray(snapshotSource.files))
  const checkout = await createSyntheticRepository(snapshotSource.files)
  try {
    const binding = {
      schemaVersion: 1 as const,
      bindingID: randomUUID(),
      repository: "https://github.com/example/aboiteau-product-fixture",
      baseBranch: "main",
      workingBranch: "aboiteau/check",
      status: "bound" as const,
      baseCommit: checkout.baseCommit,
    }
    const rawSnapshot = await readWorkspaceCheckSnapshot(checkout.repository, binding, checkout.commit)
    const snapshot = await verifyWorkspaceCheckSnapshot(rawSnapshot)
    assert.equal(snapshot.commit, checkout.commit)
    assert.equal(snapshot.workspaceRepository.baseCommit, checkout.baseCommit)
    assert.deepEqual(snapshot.files.map(file => file.path).sort(), Object.keys(allowedFiles).sort())
    for (const file of snapshot.files) {
      assert.equal(file.mode, "100644")
      assert.deepEqual(Buffer.from(file.contentBase64, "base64"), Buffer.from(allowedFiles[file.path], "utf8"))
    }
    const request = parseWorkspaceCheckRequest({
      requestID: randomUUID(), expectedBindingID: binding.bindingID, commitOID: checkout.commit,
      imageID, argv: ["bun", "test"], timeoutMs: 120_000,
    })
    const savedIntent: LocalIntent = {
      schemaVersion: 1,
      provenance: "local_operator",
      ...identity,
      request,
      binding,
      commitOID: checkout.commit,
      treeOID: snapshot.tree,
      snapshotSHA256: snapshot.snapshotSHA256,
    }
    await storeIntent(evidence, savedIntent)

    const freshness = async (): Promise<Freshness> => git(checkout.repository, checkout.home, ["rev-parse", "HEAD"]) === checkout.commit ? "matched" : "stale"
    const before = await freshness()
    let startCalls = 0
    const realDocker = boundedDockerRunner()
    const docker: DockerRunner = async (args: string[], options: DockerOptions): Promise<DockerResult> => {
      if (args[0] === "start") startCalls++
      return realDocker(args, options)
    }
    const receipt = await collectWorkspaceCheck({ directory: evidence, request, snapshot, before, after: freshness, docker })
    assert.equal(startCalls, 1, "a fresh rehearsal starts exactly one collector")
    assert.equal(receipt.outcome, "passed")
    assert.equal(receipt.cleanupConfirmed, true)
    assert.deepEqual(receipt.freshness, { before: "matched", after: "matched" })
    assert.equal(receipt.request.requestID, request.requestID)
    assert.equal(receipt.request.commitOID, checkout.commit)
    assert.equal(receipt.binding.bindingID, binding.bindingID)
    assert.equal(receipt.treeOID, snapshot.tree)

    const combinedLogs = `${await readFile(join(evidence, "stdout.log"), "utf8")}\n${await readFile(join(evidence, "stderr.log"), "utf8")}`
    assert.match(combinedLogs, /basic\.test\.ts/)
    assert.match(combinedLogs, /ledger-bom-crlf\.test\.ts/)
    assert.match(combinedLogs, /2 pass/)
    assert.match(combinedLogs, /0 fail/)

    const startsBeforeObserve = startCalls
    const observed = await observeWorkspaceCheck(evidence, docker)
    assert.equal(startCalls, startsBeforeObserve, "receipt observation must not start a new collector")
    assert.deepEqual((observed as { receipt?: unknown }).receipt, receipt)
    const loaded = await readLocalCheck(evidence)
    assert.deepEqual(loaded.receipt, receipt)
    return { request, binding, baseCommit: checkout.baseCommit, commit: checkout.commit, snapshot: { tree: snapshot.tree, sha256: snapshot.snapshotSHA256 }, receipt, observed }
  } finally {
    await rm(checkout.root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [receiptPath, imageID, evidenceDirectory, ...extra] = Bun.argv.slice(2)
  if (!receiptPath || !imageID || !evidenceDirectory || extra.length) {
    console.error("Usage: bun bench/hybrid/native-check.ts <product-receipt.json> <sha256:local-image-id> <new-private-evidence-dir>")
    process.exitCode = 2
  } else {
    try { console.log(JSON.stringify(await runNativeCheck(receiptPath, imageID, evidenceDirectory), null, 2)) }
    catch (error) { console.error(error instanceof Error ? error.message : "Native local check failed"); process.exitCode = 1 }
  }
}
