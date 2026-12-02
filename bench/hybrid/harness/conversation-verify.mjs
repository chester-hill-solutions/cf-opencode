import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createTestHarness } from "wrangler"
import { expectedLedgerFiles } from "./workspace-fixture.ts"

const root = resolve(process.argv[2] ?? import.meta.dirname)
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const server = createTestHarness({ root, workers: [
  { configPath: resolve(root, "wrangler.conversation.json") },
  { configPath: resolve(root, "../../../stow/wrangler.json") },
] })
const message = {
  text: "Use CodeMode to repair ledger parsing and verify both files at the committed revision.",
  delivery: "queue",
  idempotencyKey: "aboiteau-product-workspace-L1-v1",
}

try {
  await server.listen()
  const unauthorized = await server.fetch("/api/conversations/product-conversation/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message),
  })
  assert.equal(unauthorized.status, 401)
  await unauthorized.body?.cancel()
  const configured = await request("/configure", "POST")
  assert.equal(configured.ok, true)
  assert.equal(configured.settings.dailyBudgetUSD, 5)
  assert.equal(configured.settings.model, "aboiteau-fixture/receipt-reader")
  assert.equal(configured.workspace.ok, true)
  assert.equal(typeof configured.workspace.initialRevision, "string")
  const initialUsage = usageTotals(configured.today)

  const before = await request("/inspect", "GET")
  assert.equal(before.nativeBinding, false)
  assert.equal(before.modelCalls, 0)
  assert.equal(before.phase, "idle")
  assert.equal(before.workspace.revisionID, configured.workspace.initialRevision)

  const admission = await request("/message", "POST", message)
  assert.equal(admission.ok, true, JSON.stringify(admission))
  assert.equal(admission.replayed, false)
  assert.equal(typeof admission.sessionID, "string")
  assert.equal(typeof admission.turn.id, "string")

  const completed = await waitForTurn(admission.turn.id)
  if (completed.phase !== "idle") {
    console.error("Conversation turn remained unsettled:", JSON.stringify({
      state: await request("/state", "GET"), workspace: await request("/inspect", "GET"),
    }))
  }
  assert.equal(completed.turn.state, "completed", JSON.stringify(completed))
  assert.equal(completed.turn.accounting.state, "settled")
  assert.deepEqual(completed.turn.accounting.nativeExecution,
    { state: "not_started", starts: 0, activeMs: 0, costUSD: 0 },
    "an embedded light turn without a native grant must be durably priced at zero")
  assert.equal(completed.phase, "idle")
  assert.equal(completed.settlementBlocked, false)

  const reply = await request(`/turns/${encodeURIComponent(admission.turn.id)}/reply`, "GET")
  assert.equal(reply.available, true)
  const output = JSON.parse(reply.reply)
  assert.deepEqual(output, { revisionID: output.revisionID, sourceVerified: true, testVerified: true })

  const inspect = await request("/inspect", "GET")
  const completedState = await request("/state", "GET")
  const completedSingle = await request(`/turns/${encodeURIComponent(admission.turn.id)}`, "GET")
  assert.deepEqual(completedSingle.turn.accounting.nativeExecution, completed.turn.accounting.nativeExecution)
  assert.equal(completed.activeTurnID, null, JSON.stringify({ turnList: completed, storedPhase: completedState.phase, storedTurnID: completedState.turnID }))
  const completedStoredTurn = completedState.turns.find(turn => turn.id === admission.turn.id)
  assert.equal(inspect.nativeBinding, false)
  assert.equal(inspect.phase, "idle")
  assert.equal(inspect.modelCalls, 2)
  assert.equal(inspect.workspace.revisionID, output.revisionID)
  assert.equal(inspect.effects.length, 1)
  assert.equal(inspect.effects[0].operationID, completedStoredTurn.reservationID)
  assert.equal(inspect.effects[0].sessionID, admission.sessionID)
  assert.equal(inspect.effects[0].result.status, "committed")
  assert.equal(inspect.effects[0].result.revisionID, output.revisionID)
  assert.equal(inspect.effects[0].result.parentRevision, before.workspace.revisionID)
  assertExactFiles(inspect.workspace.files)
  const finalUsage = usageTotals(inspect.today)
  assert.deepEqual({ input: finalUsage.input - initialUsage.input, output: finalUsage.output - initialUsage.output },
    { input: 20, output: 2 })

  await runTrustedL1(inspect.workspace.files)

  await server.getWorker().evictDurableObject("ConversationFixture", { name: "product-conversation" })
  const replay = await request("/message", "POST", message)
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.replayed, true)
  assert.equal(replay.turn.id, admission.turn.id)
  assert.equal(replay.turn.state, "completed")
  assert.deepEqual(replay.turn.accounting.nativeExecution, completed.turn.accounting.nativeExecution)
  assert.equal(replay.sessionID, admission.sessionID)
  const afterRestart = await request("/inspect", "GET")
  assert.equal(afterRestart.workspace.revisionID, inspect.workspace.revisionID)
  assert.deepEqual(afterRestart.workspace.files, inspect.workspace.files)
  assert.deepEqual(afterRestart.effects, inspect.effects)
  assert.equal(afterRestart.modelCalls, 2)
  assert.equal(afterRestart.nativeBinding, false)
  assert.deepEqual(usageTotals(afterRestart.today), finalUsage)
  const recreatedTurns = await request("/turns", "GET")
  const recreatedTurn = recreatedTurns.turns.find(turn => turn.id === admission.turn.id)
  assert.deepEqual(recreatedTurn?.accounting.nativeExecution, completed.turn.accounting.nativeExecution,
    "native usage survives Conversation DO eviction and list reconstruction")

  const faultConfigured = await request("/fault/configure", "POST")
  assert.equal(faultConfigured.ok, true)
  const faultAdmission = await request("/fault/message", "POST", {
    ...message, idempotencyKey: "aboiteau-product-workspace-L1-capture-fault-v1",
  })
  assert.equal(faultAdmission.ok, true, JSON.stringify(faultAdmission))
  const held = await waitForCaptureHold(faultAdmission.turn.id)
  assert.equal(held.storedTurn.state, "running", "capture refusal must not terminalize the stored turn")
  assert.equal(held.turn.accounting.state, "held")
  assert.deepEqual(held.turn.accounting.nativeExecution,
    { state: "not_started", starts: 0, activeMs: 0, costUSD: 0 },
    "capture retry must not create native execution usage")
  assert.equal(held.phase, "settling")
  assert.equal(held.activeTurnID, faultAdmission.turn.id)
  const heldInspect = await request("/fault/inspect", "GET")
  assert.equal(heldInspect.captureBlocked, true)
  assert.equal(heldInspect.captureProof, null)
  assert.equal(heldInspect.modelCalls, 2)
  assert.equal(heldInspect.effects.length, 1)
  assert.ok(heldInspect.today.reservedUSD > 0, "capture refusal must retain the reservation hold")
  const faultReplyPath = `/fault/turns/${encodeURIComponent(faultAdmission.turn.id)}/reply`
  const heldReply = await request(faultReplyPath, "GET")
  // The reply endpoint serves live model output. Settlement is observed on the turn.
  assert.equal(heldReply.available, true)
  assert.equal(JSON.parse(heldReply.reply).revisionID, heldInspect.workspace.revisionID)
  assert.equal(held.settlementBlocked, true)

  const released = await request("/fault/release-capture", "POST")
  assert.equal(released.ok, true)
  const faultCompleted = await waitForTurn(faultAdmission.turn.id, "/fault")
  assert.equal(faultCompleted.turn.state, "completed")
  assert.equal(faultCompleted.turn.accounting.state, "settled")
  const faultInspect = await request("/fault/inspect", "GET")
  const faultState = await request("/fault/state", "GET")
  const faultStoredTurn = faultState.turns.find(turn => turn.id === faultAdmission.turn.id)
  assert.equal(faultInspect.captureBlocked, false)
  assert.equal(faultInspect.captureError, null)
  assert.deepEqual(faultInspect.captureProof, {
    revisionID: heldInspect.workspace.revisionID,
    operationID: faultStoredTurn.reservationID,
  })
  assert.equal(faultInspect.modelCalls, 2, "capture retry must not repeat model execution")
  assert.equal(faultInspect.effects.length, 1, "capture retry must not repeat workspace writes")
  assert.deepEqual(faultInspect.workspace.files, heldInspect.workspace.files)
  assert.deepEqual(faultInspect.effects, heldInspect.effects)
  assert.equal(faultInspect.today.reservedUSD, 0)
  const recoveredReply = await request(faultReplyPath, "GET")
  assert.equal(recoveredReply.available, true)
  assert.equal(JSON.parse(recoveredReply.reply).revisionID, faultInspect.captureProof.revisionID)
  assert.deepEqual(recoveredReply, heldReply)

  console.log(JSON.stringify({
    schemaVersion: 1,
    scope: "Authenticated public conversation API on local workerd with the production Conversation, Lifecycle scheduler, OpenCodeHarness, persistent Stow and Settings",
    sourceManifest: await sourceManifest(),
    unauthenticatedStatus: unauthorized.status,
    configured,
    admission,
    completion: completed,
    reply,
    inspect,
    replay,
    afterRestart,
    captureFault: { configured: faultConfigured, admission: faultAdmission, held, heldInspect, heldReply, released, completed: faultCompleted, inspect: faultInspect, recoveredReply },
  }, null, 2))
} catch (error) {
  console.error(server.getLogs().slice(-25))
  throw error
} finally {
  await server.close()
}

async function request(path, method, body) {
  const fault = path.startsWith("/fault/")
  const operation = fault ? path.slice("/fault".length) : path
  const publicPath = operation === "/message" ? "/messages" : /^\/turns(?:\/|$)/.test(operation) ? operation : undefined
  const key = fault ? "product-conversation-capture-fault" : "product-conversation"
  const headers = new Headers()
  if (publicPath) headers.set("authorization", "Bearer local-conversation-fixture-token")
  if (body !== undefined) headers.set("content-type", "application/json")
  const response = await server.fetch(publicPath ? `/api/conversations/${key}${publicPath}` : path, {
    method, headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `${method} ${path} returned ${response.status}: ${text.slice(0, 3000)}`)
  return JSON.parse(text)
}

async function sourceManifest() {
  const files = [
    "bench/hybrid/harness/conversation-verify.mjs", "bench/hybrid/harness/conversation-worker.ts",
    "src/conversation.ts", "src/turns.ts", "src/conversation/native-check-registration.ts", "src/workspace-check.ts",
    "src/conversation/message-pipeline.ts", "src/conversation/turn-replies.ts", "src/conversation/turn-execution.ts",
    "src/conversation/native-execution-usage.ts", "src/native-execution.ts",
  ]
  return Promise.all(files.map(async path => ({ path,
    sha256: createHash("sha256").update(await readFile(resolve(repo, path))).digest("hex"),
  })))
}

async function waitForTurn(turnID, prefix = "") {
  const deadline = Date.now() + 60_000
  let latest
  while (Date.now() < deadline) {
    latest = await request(`${prefix}/turns`, "GET")
    const turn = latest.turns.find(candidate => candidate.id === turnID)
    if ((turn?.state === "completed" || turn?.state === "failed") && latest.phase === "idle") {
      return { ...latest, turn }
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.fail(`Conversation scheduler did not complete ${turnID}: ${JSON.stringify(latest)}`)
}

async function waitForCaptureHold(turnID) {
  const deadline = Date.now() + 30_000
  let latest
  while (Date.now() < deadline) {
    const [turns, state] = await Promise.all([request("/fault/turns", "GET"), request("/fault/state", "GET")])
    latest = { ...turns, settlementError: state.settlementError }
    const turn = turns.turns.find(candidate => candidate.id === turnID)
    if (turns.phase === "settling" && turns.activeTurnID === turnID && state.settlementError) {
      return { ...turns, turn, storedTurn: state.turns.find(candidate => candidate.id === turnID) }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`fixture capture refusal did not retain its hold: ${JSON.stringify(latest)}`)
}

function usageTotals(today) {
  assert.ok(Number.isSafeInteger(today?.input) && Number.isSafeInteger(today?.output),
    "Settings today must expose integer input/output totals")
  return { input: today.input, output: today.output }
}

function assertExactFiles(files) {
  const expected = expectedLedgerFiles()
  assert.deepEqual(files.map(file => file.path).sort(), Object.keys(expected).sort())
  for (const file of files) {
    assert.ok(Array.isArray(file.data), `${file.path} must be returned as bytes`)
    assert.deepEqual(Buffer.from(file.data), Buffer.from(expected[file.path], "utf8"), `${file.path} bytes differ`)
    assert.equal(file.mode, 0o644, `${file.path} mode changed`)
    assert.equal(file.executable, false, `${file.path} executable bit changed`)
  }
}

async function runTrustedL1(files) {
  assertExactFiles(files)
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-conversation-l1-"))
  try {
    const expected = expectedLedgerFiles()
    for (const [path, content] of Object.entries(expected)) {
      const target = resolve(scratch, path)
      assert.ok(target.startsWith(`${scratch}${sep}`), "trusted fixture path escaped its checkout")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, Buffer.from(content, "utf8"), { flag: "wx", mode: 0o644 })
    }
    const oracle = resolve(repo, "bench/comparison/oracle.ts")
    const result = spawnSync("bun", [oracle, "L1", scratch], { cwd: repo, encoding: "utf8", timeout: 15_000 })
    assert.equal(result.status, 0, `trusted L1 oracle failed: ${result.stderr || result.stdout}`)
    assert.deepEqual(JSON.parse(result.stdout.trim()), { taskID: "L1", passed: true })
    const test = spawnSync("bun", ["test"], { cwd: scratch, encoding: "utf8", timeout: 15_000 })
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
