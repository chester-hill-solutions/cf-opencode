import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { expectedLedgerFiles } from "./workspace-fixture.ts"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const oracle = resolve(repo, "bench/comparison/oracle.ts")
const message = {
  text: "Use CodeMode to repair ledger parsing and verify both files at the committed revision.",
  delivery: "queue",
  idempotencyKey: "aboiteau-product-workspace-L1-v1",
}

/** Verify the fixed local workspace fixture after the runner's direct path. */
export async function verifyWorkspaceMessage(server) {
  const configured = await post(server, "/workspace-fixture/configure")
  assert.equal(configured.ok, true)
  const before = await post(server, "/workspace-fixture/inspect")
  const beforeWorkspace = workspaceSnapshot(before)

  const admitted = await post(server, "/workspace-fixture/message", message)
  assert.equal(admitted.ok, true, JSON.stringify(admitted))
  assert.equal(admitted.replayed, false)
  assert.equal(typeof admitted.sessionID, "string")
  assert.equal(admitted.turn.state, "running")

  const settled = await post(server, "/workspace-fixture/settle")
  assert.equal(settled.result.status, "done", JSON.stringify(settled.result))
  assert.equal(settled.result.operationId, settled.reservationID)
  assert.equal(settled.result.session, admitted.sessionID)
  assert.equal(settled.turnID, admitted.turn.id)
  assert.equal(settled.execution.sessionID, admitted.sessionID)
  assert.equal(settled.execution.terminalOutcome, "succeeded")
  assert.ok(settled.execution.terminalSeq > settled.terminal.seq)
  assert.equal(settled.reservationAfterRelease, null)
  assert.equal(settled.retirement.conversationID, settled.conversationID)
  assert.equal(settled.retirement.reservationID, settled.reservationID)
  assert.equal(settled.retirement.reason, "released")
  assert.equal(settled.retirement.released, true)
  assert.equal(settled.settledTurn.state, "completed")
  assert.equal(settled.phase, "idle")
  assert.equal(settled.turnCompletion.outcome, "completed")
  assert.equal(settled.nativeBinding, false)
  assert.equal(settled.modelCalls, 2)

  const output = JSON.parse(settled.result.text)
  assert.equal(typeof output.revisionID, "string")
  assert.deepEqual(output, { revisionID: output.revisionID, sourceVerified: true, testVerified: true })

  const committed = await post(server, "/workspace-fixture/inspect")
  const committedWorkspace = workspaceSnapshot(committed)
  assert.equal(committedWorkspace.revisionID, output.revisionID)
  assertExactCommittedFiles(committedWorkspace.files)
  assert.ok(Array.isArray(committedWorkspace.effects), "workspace inspect must include bounded effect receipts")
  assert.equal(committedWorkspace.effects.length, 1, "expected exactly one committed workspace edit effect")
  assert.ok(committedWorkspace.effects.every(effect => effect.operationID === settled.reservationID),
    "workspace effects must be scoped to this dispatched operation")
  assert.ok(committedWorkspace.effects.every(effect => effect.result?.status === "committed" && effect.result.revisionID === output.revisionID),
    "workspace edit effect must identify the program's committed revision")
  assert.ok(committedWorkspace.effects.every(effect => effect.result.parentRevision === beforeWorkspace.revisionID),
    "workspace edit effect must descend from the original inspected revision")
  assert.ok(committedWorkspace.effects.every(effect => effect.sessionID === admitted.sessionID &&
    typeof effect.messageID === "string" && typeof effect.callID === "string" && typeof effect.candidateID === "string"),
  "workspace effects must retain bounded SDK call identity")
  assert.equal(committed.fixtureReads, 0)
  assert.equal(committed.modelCalls, 2)
  assert.equal(committed.nativeBinding, false)

  const startingTotals = usageTotals(before, configured)
  const settledTotals = usageTotals(settled, committed)
  assert.deepEqual({ input: settledTotals.input - startingTotals.input, output: settledTotals.output - startingTotals.output },
    { input: 20, output: 2 })

  await runTrustedL1(committedWorkspace.files)

  await server.getWorker().evictDurableObject("Product", { name: "product-workspace" })
  const replay = await post(server, "/workspace-fixture/message", message)
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.replayed, true)
  assert.equal(replay.sessionID, admitted.sessionID)
  assert.equal(replay.turn.id, admitted.turn.id)
  assert.equal(replay.turn.state, "completed")

  const afterRestart = await post(server, "/workspace-fixture/inspect")
  const restartedWorkspace = workspaceSnapshot(afterRestart)
  assert.equal(restartedWorkspace.revisionID, committedWorkspace.revisionID)
  assert.deepEqual(restartedWorkspace.files, committedWorkspace.files)
  assert.deepEqual(restartedWorkspace.effects, committedWorkspace.effects)
  assert.equal(afterRestart.fixtureReads, 0)
  assert.equal(afterRestart.modelCalls, 2)
  assert.equal(afterRestart.nativeBinding, false)
  assert.deepEqual(usageTotals(afterRestart), settledTotals)
  return { configured, admitted, settled, committed, replay, afterRestart }
}

async function post(server, path, body) {
  const response = await server.fetch(path, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `${path} returned ${response.status}: ${text.slice(0, 3000)}`)
  return JSON.parse(text)
}

function workspaceSnapshot(value) {
  const workspace = value.workspace ?? value
  assert.equal(typeof workspace.revisionID, "string")
  assert.ok(Array.isArray(workspace.files), "workspace inspect must return committed files")
  return {
    revisionID: workspace.revisionID,
    files: workspace.files,
    effects: value.effects ?? workspace.effects,
  }
}

export function assertExactCommittedFiles(files) {
  const expected = expectedLedgerFiles()
  assert.deepEqual(files.map(file => file.path).sort(), Object.keys(expected).sort())
  for (const file of files) {
    assert.ok(Array.isArray(file.data), `${file.path} must be returned as bytes`)
    assert.ok(file.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255), `${file.path} contains invalid bytes`)
    assert.equal(Buffer.from(file.data).toString("hex"), Buffer.from(expected[file.path], "utf8").toString("hex"),
      `${file.path} differs from the trusted expected fixture`)
    assert.equal(file.mode, 0o644, `${file.path} mode changed`)
    assert.equal(file.executable, false, `${file.path} executable bit changed`)
  }
}

function usageTotals(...values) {
  for (const value of values) {
    const candidates = [value?.today, value?.settings?.today, value?.settings, value?.usage]
    for (const candidate of candidates) {
      if (candidate && Number.isSafeInteger(candidate.input) && Number.isSafeInteger(candidate.output)) {
        return { input: candidate.input, output: candidate.output }
      }
    }
  }
  throw new Error("workspace product report must expose Settings input/output totals for delta verification")
}

async function runTrustedL1(inspectedFiles) {
  assertExactCommittedFiles(inspectedFiles)
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-product-workspace-l1-"))
  try {
    const expected = expectedLedgerFiles()
    for (const [path, content] of Object.entries(expected)) {
      const target = resolve(scratch, path)
      assert.ok(target.startsWith(`${scratch}${sep}`), "trusted fixture path escaped its checkout")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, Buffer.from(content, "utf8"), { flag: "wx", mode: 0o644 })
    }
    const result = spawnSync("bun", [oracle, "L1", scratch], { cwd: repo, encoding: "utf8", timeout: 15_000 })
    assert.equal(result.status, 0, `trusted L1 oracle failed: ${result.stderr || result.stdout}`)
    assert.deepEqual(JSON.parse(result.stdout.trim()), { taskID: "L1", passed: true })
    const test = spawnSync("bun", ["test"], {
      cwd: scratch, encoding: "utf8", timeout: 15_000,
    })
    assert.equal(test.status, 0, `trusted regression test failed: ${test.stderr || test.stdout}`)
    const output = `${test.stdout}\n${test.stderr}`
    assert.match(output, /basic\.test\.ts/)
    assert.match(output, /ledger-bom-crlf\.test\.ts/)
    assert.match(output, /2 pass/)
    assert.match(output, /0 fail/)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
