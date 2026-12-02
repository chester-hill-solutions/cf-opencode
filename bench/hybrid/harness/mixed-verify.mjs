#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createTestHarness } from "wrangler"
import { expectedLedgerFiles, ledgerWorkspaceFiles } from "./workspace-fixture.ts"

const harnessDir = dirname(fileURLToPath(import.meta.url))
const candidate = resolve(process.argv[2] ?? harnessDir)
const repo = resolve(candidate, "../../..")
const imageID = process.env.HYBRID_CHECK_IMAGE
const loseCheckAck = process.env.HYBRID_LOSE_CHECK_ACK === "1"
const restartHarness = process.env.HYBRID_RESTART_HARNESS === "1"
const useVM = process.env.HYBRID_CHECK_VM === "1"
const mixedKey = "product-mixed"
let token
const message = {
  text: "Use CodeMode to repair the ledger, run the native check and read the published revision.",
  delivery: "queue",
  idempotencyKey: "aboiteau-product-mixed-native-v1",
  nativeCheckGrant: "workspace-test-v1",
}

assert.match(imageID ?? "", /^sha256:[0-9a-f]{64}$/, "HYBRID_CHECK_IMAGE must be the exact local checker image ID")
assert.ok(!(loseCheckAck && restartHarness), "lost-ACK and harness-restart fault modes are mutually exclusive")

const collectorID = randomUUID()
const collectorToken = randomBytes(36).toString("base64url")
const masterKey = randomBytes(32).toString("hex")
const configPath = join(candidate, `wrangler.mixed.${process.pid}.json`)
const evidenceDirectory = await mkdtemp(join(tmpdir(), "aboiteau-mixed-runner-"))
await chmod(evidenceDirectory, 0o700)
let baseRoot
let server
let child
let lastMixedInspect

try {
  const provenance = await inputDigests()
  const platform = imagePlatform(imageID)
  const pinnedMachineIdentity = useVM ? runBunJSON(["identity"]) : null
  if (useVM) {
    assert.equal(pinnedMachineIdentity.profile, "offline-qemu-arm64-v1")
    assert.equal(pinnedMachineIdentity.imageID, imageID)
    assert.equal(pinnedMachineIdentity.accelerator, "hvf")
    assert.match(pinnedMachineIdentity.identityHash, /^[a-f0-9]{64}$/)
  }
  const config = JSON.parse(await readFile(join(candidate, "wrangler.conversation.json"), "utf8"))
  config.name = "aboiteau-local-mixed-proof"
  token = config.vars.API_TOKEN
  config.vars = {
    ...config.vars,
    CHECK_COLLECTOR_ID: collectorID,
    CHECK_COLLECTOR_TOKEN: collectorToken,
    CHECK_RUNNER_IMAGE_ID: imageID,
    CHECK_RUNNER_PLATFORM: platform,
    CHECK_RUNNER_TIMEOUT_MS: "120000",
    VAULT_MASTER_KEY: masterKey,
    HYBRID_RESTART_HARNESS: restartHarness ? "1" : "0",
    ...(useVM ? { CHECK_RUNNER_MACHINE_IDENTITY_SHA256: pinnedMachineIdentity.identityHash } : {}),
  }
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 })

  const workers = [
    { configPath },
    { configPath: resolve(candidate, "../../../stow/wrangler.json") },
  ]
  server = createTestHarness({ root: candidate, workers })
  const listening = await server.listen()

  const prepared = runBunJSON(["prepare"])
  baseRoot = prepared.root
  assert.equal(prepared.binding.status, "bound")
  assert.equal(prepared.baseCommit, "8f85941eaf677eab8670b67acd4ea9c854f7840c", "frozen R0-23 ledger Git base")
  assert.equal(prepared.baseSnapshot.commit, prepared.baseCommit)
  const configured = await privateRequest("/mixed/configure", "POST", { baseSnapshot: prepared.baseSnapshot })
  assert.equal(configured.bindingID, prepared.binding.bindingID)
  assert.equal(typeof configured.initialRevision, "string")

  const before = await privateRequest("/mixed/inspect", "GET")
  assert.equal(before.nativeBinding, false)
  assert.equal(before.modelCalls, 0)
  assert.equal(before.workspace.revisionID, configured.initialRevision)
  assertExactBaseFiles(before.workspace.files)

  const unauthorized = await publicRequest("/messages", "POST", message, false)
  assert.equal(unauthorized.status, 401)
  await unauthorized.body?.cancel()

  const admission = await publicJSON("/messages", "POST", message)
  assert.equal(admission.ok, true, JSON.stringify(admission))
  assert.equal(admission.replayed, false)
  assert.equal(typeof admission.sessionID, "string")
  assert.equal(typeof admission.turn.id, "string")

  const edited = await waitForWorkspaceEdit(configured.initialRevision)
  assertExactFiles(edited.workspace.files)
  const observedPath = join(baseRoot, "observed-stow-files.json")
  await writeFile(observedPath, JSON.stringify(edited.workspace.files), { flag: "wx", mode: 0o600 })
  const childSnapshot = runBunJSON(["child", baseRoot, edited.workspace.revisionID, observedPath])
  assert.equal(childSnapshot.parent, prepared.baseCommit)
  assert.deepEqual(childSnapshot.oracle, { taskID: "L1", passed: true, tree: childSnapshot.tree })
  const pendingUsage = await waitForNativeExecution(admission.turn.id, "pending")
  assert.deepEqual(pendingUsage, { state: "pending", starts: null, activeMs: null, costUSD: null },
    "a dispatched check remains pending until its trusted collector receipt is accepted")

  let collector
  let recovery
  let terminal
  if (restartHarness) {
    const beforeEviction = await waitForSecondProgramGate()
    assert.equal(beforeEviction.modelAttempts, 2)
    assert.equal(beforeEviction.modelResponses, 1)
    assert.equal(beforeEviction.interruptedAttempts, 0)
    assert.equal(beforeEviction.model.gate.status, "blocked")
    assert.equal(beforeEviction.model.gate.attempt, 2)
    assert.equal(beforeEviction.state.turnID, admission.turn.id)
    assert.equal(beforeEviction.state.budgetReservation.dispatched, true)
    assert.equal(beforeEviction.model.gate.inputRevision, edited.workspace.revisionID)
    assert.deepEqual(beforeEviction.checkRequests, [])
    assert.equal(beforeEviction.grants.length, 1)
    assert.equal(beforeEviction.grants[0].requestID, undefined)
    assert.deepEqual(JSON.parse(beforeEviction.model.gate.input), { inputRevision: edited.workspace.revisionID })
    const originalGeneration = beforeEviction.harnessGeneration
    const reset = await privateRequest("/mixed/restart", "POST")
    assert.equal(reset.scheduled, true)
    assert.equal(reset.generation, originalGeneration)
    const afterTransition = await waitForNewGeneration(originalGeneration)
    assert.equal(afterTransition.model.gate.status, "interrupted")
    assert.equal(afterTransition.interruptedAttempts, 1)
    assert.equal(afterTransition.state.turnID, admission.turn.id)
    assert.equal(afterTransition.state.budgetReservation.dispatched, true)
    recovery = { status: "restarted", beforeEviction, afterTransition }
    const runPromise = spawnBunCollector(useVM ? "run-machine" : "run", listening.url.origin)
    terminal = await waitForTerminal(admission.turn.id, runPromise)
    collector = await runPromise
  } else if (loseCheckAck) {
    const firstProcess = await spawnBunCollector(useVM ? "lose-ack-machine" : "lose-ack", listening.url.origin)
    assert.equal(firstProcess.runner.status, "error")
    assert.equal(firstProcess.runner.executionRetried, false)
    assert.equal(firstProcess.dockerStarts, useVM ? 0 : 1)
    if (useVM) {
      assert.equal(firstProcess.vmInvocations, 1)
      assert.equal(firstProcess.vmStarts, 1)
      assert.equal(firstProcess.additionalVMStarts, 0)
      assert.equal(firstProcess.machine.result.qemuStopped, true)
    }
    assert.equal(firstProcess.completionAck.status, "completed")
    assert.equal(firstProcess.completionAck.outcome, "passed")
    assert.equal(firstProcess.completionAck.cleanupConfirmed, true)
    assert.equal(firstProcess.claimResponses.length, 2)
    assert.equal(new Set(firstProcess.claimResponses.map(item => item.attemptID)).size, 1)
    assert.equal(new Set(firstProcess.claimResponses.map(item => item.claimRequestID)).size, 1)
    assert.equal(firstProcess.journal.phase, "receipt_ready")
    assert.equal(firstProcess.journal.attemptID, firstProcess.completionAck.attemptID)
    assert.equal(firstProcess.receipt.receipt.outcome, "passed")
    assert.equal(firstProcess.receipt.receipt.cleanupConfirmed, true)

    const secondProcessPromise = spawnBunCollector(useVM ? "recover-ack-machine" : "recover-ack", listening.url.origin, [
      firstProcess.journal.claimRequestID, firstProcess.journal.attemptID,
    ])
    terminal = await waitForTerminal(admission.turn.id, secondProcessPromise)
    const secondProcess = await secondProcessPromise
    assert.equal(secondProcess.runner.status, "completed")
    assert.equal(secondProcess.runner.executionRetried, false)
    assert.equal(secondProcess.claimRequests, 0)
    assert.equal(secondProcess.dockerStarts, 0)
    if (useVM) {
      assert.equal(secondProcess.vmInvocations, 0)
      assert.equal(secondProcess.vmStarts, 0)
      assert.equal(secondProcess.additionalVMStarts, 0)
      assert.deepEqual(secondProcess.machine.result, firstProcess.machine.result)
      assert.deepEqual(secondProcess.machine.identity, firstProcess.machine.identity)
    }
    assert.equal(secondProcess.journal.claimRequestID, firstProcess.journal.claimRequestID)
    assert.equal(secondProcess.journal.attemptID, firstProcess.journal.attemptID)
    assert.deepEqual(secondProcess.receipt.receipt, firstProcess.receipt.receipt)
    recovery = { firstProcess, secondProcess, firstProcessExitedBeforeRecovery: true }
    collector = {
      runner: secondProcess.runner,
      evidence: firstProcess.receipt,
      dockerStarts: firstProcess.dockerStarts + secondProcess.dockerStarts,
      ...(useVM ? { vmInvocations: firstProcess.vmInvocations + secondProcess.vmInvocations,
        vmStarts: firstProcess.vmStarts + secondProcess.vmStarts, additionalVMStarts: 0, machine: firstProcess.machine } : {}),
      cleanup: "cleanup confirmed before acknowledgement recovery",
    }
  } else if (useVM) {
    const runPromise = spawnBunCollector("run-machine", listening.url.origin)
    terminal = await waitForTerminal(admission.turn.id, runPromise)
    collector = await runPromise
  } else {
    const runPromise = spawnBunCollector("run", listening.url.origin)
    terminal = await waitForTerminal(admission.turn.id, runPromise)
    collector = await runPromise
  }
  const receipt = collector.evidence.receipt
  const logs = `${collector.evidence.stdout}\n${collector.evidence.stderr}`
  assert.equal(collector.runner.status, "completed")
  assert.equal(collector.runner.executionRetried, false)
  assert.equal(collector.runner.outcome, "passed")
  assert.equal(collector.dockerStarts, useVM ? 0 : 1)
  assert.equal(receipt.outcome, "passed")
  assert.equal(receipt.cleanupConfirmed, true)
  assert.equal(receipt.freshness.before, "matched")
  assert.equal(receipt.freshness.after, "matched")
  assert.deepEqual(receipt.request.argv, ["bun", "test"])
  assert.equal(receipt.request.imageID, imageID)
  assert.equal(receipt.binding.bindingID, prepared.binding.bindingID)
  assert.equal(receipt.request.commitOID, childSnapshot.commit)
  assert.equal(receipt.request.expectedBindingID, prepared.binding.bindingID)
  assert.equal(receipt.treeOID, childSnapshot.tree)
  assert.equal(receipt.sourceSHA256, childSnapshot.snapshotSHA256)
  assert.match(logs, /basic\.test\.ts/)
  assert.match(logs, /ledger-bom-crlf\.test\.ts/)
  assert.match(logs, /2 pass/)
  assert.match(logs, /0 fail/)
  if (useVM) {
    assert.equal(collector.vmStarts, 1)
    assert.equal(collector.vmInvocations, 1)
    assert.equal(collector.additionalVMStarts, 0)
    assert.ok(collector.machine.result)
    assert.ok(Number.isSafeInteger(collector.machine.startedAt))
    assert.ok(Number.isSafeInteger(collector.machine.finishedAt))
    assert.ok(collector.machine.finishedAt >= collector.machine.startedAt)
    assert.equal(receipt.startedAt, collector.machine.startedAt)
    assert.equal(receipt.finishedAt, collector.machine.finishedAt)
    assert.equal(collector.machine.result.status, "completed")
    assert.equal(collector.machine.result.vmStarted, true)
    assert.equal(collector.machine.result.qemuStopped, true)
    assert.equal(collector.machine.result.cleanupConfirmed, true)
    assert.equal(collector.machine.result.commandExitCode, 0)
    assert.equal(collector.machine.result.commandSignal, null)
    assert.equal(collector.machine.result.qemuExitCode, 0)
    assert.equal(collector.machine.result.qemuSignal, null)
    assert.equal(collector.machine.result.qemuSHA256, collector.machine.identity.qemuSHA256)
    assert.equal(collector.machine.result.kernelSHA256, collector.machine.identity.kernelSHA256)
    assert.equal(collector.machine.result.rootfsSHA256, collector.machine.identity.rootfsSHA256)
    assert.equal(collector.machine.result.initramfsSHA256, collector.machine.identity.initramfsSHA256)
    assert.equal(collector.machine.result.runnerSHA256, collector.machine.identity.runnerSHA256)
    assert.equal(collector.machine.result.guestInitSHA256, collector.machine.identity.guestInitSHA256)
    assert.equal(collector.machine.result.rootfsPreparerSHA256, collector.machine.identity.rootfsPreparerSHA256)
    assert.ok(Date.parse(collector.machine.result.qemuStartedAt) >= collector.machine.startedAt - 1000)
    assert.ok(Date.parse(collector.machine.result.qemuFinishedAt) <= collector.machine.finishedAt + 1000)
    assert.ok(Date.parse(collector.machine.result.qemuFinishedAt) >= Date.parse(collector.machine.result.qemuStartedAt))
    assert.match(collector.machine.result.invocation[0], /qemu-system-aarch64$/)
  }

  const reply = await publicJSON(`/turns/${encodeURIComponent(admission.turn.id)}/reply`, "GET")
  assert.equal(reply.available, true)
  const result = JSON.parse(reply.reply)
  assert.equal(result.requestID, receipt.request.requestID)
  assert.equal(result.inputRevision, edited.workspace.revisionID)
  assert.equal(result.publishedRevision, terminal.inspect.publication.publishedRevision)
  assert.equal(result.sourceVerified, true)
  assert.equal(result.testVerified, true)
  assert.equal(result.nativeOutcome, "passed")

  const inspect = await privateRequest("/mixed/inspect", "GET")
  assert.equal(inspect.grants.length, 1)
  const [grant] = inspect.grants
  assert.equal(grant.scope, message.nativeCheckGrant)
  assert.equal(grant.idempotencyKey, message.idempotencyKey)
  assert.equal(grant.turnID, admission.turn.id)
  assert.equal(grant.binding.bindingID, configured.bindingID)
  assert.equal(grant.requestID, receipt.request.requestID)
  assert.equal(grant.revisionID, edited.workspace.revisionID)
  assert.equal(inspect.nativeToolError, null)
  assert.equal(inspect.nativeBinding, false)
  assert.equal(inspect.state.phase, "idle")
  assert.equal(inspect.modelCalls, 3)
  assert.equal(inspect.modelResponses, 3)
  const restarted = recovery?.status === "restarted"
  assert.equal(inspect.modelAttempts, restarted ? 4 : 3)
  assert.equal(inspect.interruptedAttempts, restarted ? 1 : 0)
  assert.equal(inspect.model.generations, restarted ? 2 : 1)
  assert.equal(inspect.publication.requestID, receipt.request.requestID)
  assert.equal(inspect.publication.inputRevision, edited.workspace.revisionID)
  assert.equal(inspect.publication.publishedRevision, inspect.workspace.revisionID)
  assert.equal(inspect.publication.publishedRevision, result.publishedRevision)
  const storedTurn = inspect.state.turns.find(turn => turn.id === admission.turn.id)
  assert.equal(storedTurn?.state, "completed")
  assert.equal(terminal.turn.id, admission.turn.id)
  assert.equal(terminal.turn.state, "completed")
  assert.equal(terminal.turn.accounting.state, "settled")
  const terminalUsage = terminal.turn.accounting.nativeExecution
  if (useVM) {
    assert.equal(terminalUsage.state, "measured")
    assert.equal(terminalUsage.starts, 1)
    assert.equal(terminalUsage.costUSD, null)
    assert.equal(receipt.machineExecution.state, "measured")
    assert.equal(receipt.machineExecution.machineIdentitySHA256, pinnedMachineIdentity.identityHash)
    assert.equal(terminalUsage.activeMs, receipt.machineExecution.stoppedAt - receipt.machineExecution.startedAt)
    assert.equal(collector.machine.identity.identityHash, pinnedMachineIdentity.identityHash)
    assert.equal(collector.machine.result.accelerator, "hvf")
  } else {
    assert.deepEqual(terminalUsage, { state: "pending", starts: null, activeMs: null, costUSD: null },
      "legacy Docker receipts do not claim native machine time")
  }
  const terminalSingle = await publicJSON(`/turns/${encodeURIComponent(admission.turn.id)}`, "GET")
  assert.deepEqual(terminalSingle.turn.accounting.nativeExecution, terminalUsage)
  assert.equal(inspect.effects.length, 1)
  assert.equal(inspect.effects[0].sessionID, admission.sessionID)
  assert.equal(inspect.effects[0].operationID, storedTurn.reservationID)
  assert.equal(inspect.effects[0].result.status, "committed")
  assert.equal(inspect.effects[0].result.revisionID, edited.workspace.revisionID)
  assert.equal(inspect.effects[0].result.parentRevision, configured.initialRevision)
  assertExactFiles(inspect.workspace.files)
  assert.deepEqual(Object.keys(inspect.state.pending ?? {}), [], "mixed fixture should not create pending approvals")
  if (restartHarness) {
    assert.equal(inspect.model.gate.status, "interrupted")
    assert.deepEqual(inspect.checkRequests, [receipt.request.requestID])
    assert.equal(inspect.model.gate.inputRevision, edited.workspace.revisionID)
    assert.equal(recovery.afterTransition.model.gate.input, recovery.beforeEviction.model.gate.input)
  }

  const replay = await publicJSON("/messages", "POST", message)
  assert.equal(replay.replayed, true)
  assert.equal(replay.turn.id, admission.turn.id)
  const altered = await publicRequest("/messages", "POST", { ...message, nativeCheckGrant: undefined })
  assert.equal(altered.status, 409)
  await altered.body?.cancel()
  const repeated = await privateRequest("/mixed/inspect", "GET")
  assert.deepEqual(repeated.workspace, inspect.workspace)
  assert.deepEqual(repeated.effects, inspect.effects)
  assert.equal(repeated.modelCalls, 3)
  assert.equal(repeated.publication.requestID, receipt.request.requestID)
  assert.deepEqual(repeated.workspace, inspect.workspace)
  assert.deepEqual(replay.turn.accounting.nativeExecution, terminalUsage)
  if (loseCheckAck && useVM) {
    assert.equal(recovery.firstProcess.vmStarts, 1)
    assert.equal(recovery.secondProcess.vmStarts, 0)
    assert.deepEqual(recovery.secondProcess.machine.result, recovery.firstProcess.machine.result)
    assert.equal(terminalUsage.starts, 1, "lost acknowledgements must not bill a second VM start")
    assert.equal(terminalUsage.activeMs, Date.parse(recovery.firstProcess.machine.result.qemuFinishedAt) -
      Date.parse(recovery.firstProcess.machine.result.qemuStartedAt))
  }

  console.log(JSON.stringify({
    schemaVersion: 1,
    mode: restartHarness && useVM ? "offline-qemu-harness-eviction" : restartHarness ? "between-program-harness-eviction" : loseCheckAck && useVM ? "offline-qemu-lost-ack-recovery" : loseCheckAck ? "lost-claim-and-completion-ack-recovery" : useVM ? "offline-qemu-machine" : "ordinary",
    status: "passed",
    provenance,
    scope: useVM ? "Local workerd product turn with real CodeMode, Stow workspace, collector routes and pinned offline QEMU checker" : "Local workerd product turn with real CodeMode, Stow workspace, collector routes and pinned Docker checker",
    imageID,
    configured: { initialRevision: configured.initialRevision, bindingID: configured.bindingID },
    inputRevision: edited.workspace.revisionID,
    childSnapshot,
    unauthenticatedStatus: unauthorized.status,
    admission,
    authorityReplay: { turnID: replay.turn.id, replayed: replay.replayed, changedScopeStatus: altered.status },
    collector: { runner: collector.runner, receipt, dockerStarts: collector.dockerStarts, vmInvocations: collector.vmInvocations ?? 0, vmStarts: collector.vmStarts ?? 0, additionalVMStarts: collector.additionalVMStarts ?? 0, cleanup: collector.cleanup, evidencePath: collector.evidence.path, tests: logs },
    machineIdentity: pinnedMachineIdentity,
    nativeExecution: { pendingBeforeCollector: pendingUsage, terminal: terminalUsage },
    machine: useVM ? collector.machine : null,
    recovery,
    terminal,
    reply: { available: reply.available, result },
    inspect,
    repeated,
  }, null, 2))
} catch (error) {
  console.error("Last mixed inspection:", JSON.stringify(lastMixedInspect ?? null))
  if (server) console.error(server.getLogs().slice(-25))
  throw error
} finally {
  if (child) child.kill("SIGTERM")
  if (server) await server.close()
  await rm(configPath, { force: true })
  if (baseRoot) {
    try { runBunJSON(["cleanup", baseRoot]) }
    catch { /* Preserve the primary verifier failure; the fixture is private under tmpdir. */ }
  }
}

function imagePlatform(id) {
  const result = spawnSync(process.env.DOCKER_BIN ?? "/usr/local/bin/docker", ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", id], { encoding: "utf8" })
  assert.equal(result.status, 0, `cannot inspect local checker image: ${result.error ?? result.stderr}`)
  const platform = result.stdout.trim()
  assert.ok(["linux/amd64", "linux/arm64"].includes(platform), `unsupported checker platform ${platform}`)
  return platform
}

async function inputDigests() {
  const files = [
    "bun.lock", "stow/bun.lock", "bench/hybrid/acceptance.json",
    ...["fixtures.ts", "prepare.ts", "oracle.ts", "protocol.ts"].map(name => "bench/comparison/" + name),
    ...["provider.ts", "mixed-collector.ts", "mixed-workspace.ts", "conversation-worker.ts"].map(name => "bench/hybrid/harness/" + name),
    ...["workspace-check-runner.ts", "workspace-check-docker.ts", "workspace-check-machine.ts"].map(name => "scripts/" + name),
    ...["run.ts", "prepare.go", "guest-init.go"].map(name => "bench/hybrid/vm/" + name),
    "src/conversation.ts", "src/turns.ts", "src/workspace-check.ts",
    ...["native-check-registration.ts", "native-check-grants.ts", "turn-native-check.ts", "workspace-checks.ts", "workspace-check-dispatcher.ts",
      "native-execution-usage.ts", "turn-replies.ts", "message-pipeline.ts"].map(name => "src/conversation/" + name),
    "src/native-execution.ts",
  ]
  const digest = async path => createHash("sha256").update(await readFile(path)).digest("hex")
  const entries = await Promise.all(files.map(async file => [file, await digest(join(repo, file))]))
  return { verifierSHA256: await digest(fileURLToPath(import.meta.url)), stagedInputsSHA256: Object.fromEntries(entries) }
}

function bunEnvironment() {
  const env = { PATH: process.env.PATH ?? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? "/private/tmp" }
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_API_VERSION"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function runBunJSON(args) {
  const script = resolve(repo, "bench/hybrid/harness/mixed-collector.ts")
  const result = spawnSync("bun", [script, ...args], { cwd: repo, env: bunEnvironment(), encoding: "utf8", timeout: 90_000 })
  if (result.status !== 0) throw new Error(`mixed helper failed: ${(result.stderr || result.stdout).slice(0, 3000)}`)
  return JSON.parse(result.stdout)
}

function spawnBunCollector(mode, origin, extra = []) {
  return new Promise((resolvePromise, reject) => {
    const script = resolve(repo, "bench/hybrid/harness/mixed-collector.ts")
    const args = [script, mode, origin, evidenceDirectory, collectorID, imageID, collectorToken, ...extra]
    child = spawn("bun", args, { cwd: repo, env: bunEnvironment(), stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8")
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    child.once("error", reject)
    child.once("close", (code, signal) => {
      if (code !== 0) return reject(new Error(`mixed collector failed (code=${code}, signal=${signal}): ${stderr.slice(-3000)}`))
      try { resolvePromise(JSON.parse(stdout)) } catch (error) { reject(new Error(`mixed collector returned invalid result: ${String(error)} ${stdout.slice(0, 1000)}`)) }
    })
  })
}

async function waitForTerminal(turnID, runPromise) {
  const deadline = Date.now() + 180_000
  let latest
  let runnerError
  void runPromise.catch(error => { runnerError = error })
  while (Date.now() < deadline) {
    const [turns, inspect] = await Promise.all([
      publicJSON("/turns", "GET"), privateRequest("/mixed/inspect", "GET"),
    ])
    const turn = turns.turns.find(item => item.id === turnID)
    latest = { turns, inspect }
    if ((turn?.state === "completed" || turn?.state === "failed") && turns.phase === "idle") {
      assert.equal(turn.state, "completed", JSON.stringify(latest))
      assert.equal(turns.activeTurnID, null)
      return { ...turns, turn, inspect }
    }
    if (inspect.nativeToolError) assert.fail(`native tool failed: ${inspect.nativeToolError}; inspect=${JSON.stringify(inspect)}`)
    assert.ok(inspect.modelAttempts <= (restartHarness ? 4 : 3), `unexpected model retry: ${JSON.stringify(inspect.model)}`)
    if (inspect.modelCalls > 3) assert.fail(`model exceeded the three-call fixture budget; nativeToolError=${JSON.stringify(inspect.nativeToolError)} inspect=${JSON.stringify(inspect)}`)
    if (runnerError) throw runnerError
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  assert.fail(`mixed turn did not complete: ${JSON.stringify(latest)}`)
}

async function waitForNativeExecution(turnID, state) {
  const deadline = Date.now() + 60_000
  let latest
  while (Date.now() < deadline) {
    latest = await publicJSON(`/turns/${encodeURIComponent(turnID)}`, "GET")
    const sample = latest.turn?.accounting?.nativeExecution
    if (sample?.state === state) return sample
    if (latest.turn?.state === "failed" || latest.turn?.state === "completed") break
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.fail(`native execution did not reach ${state}: ${JSON.stringify(latest?.turn?.accounting?.nativeExecution)}`)
}

async function waitForWorkspaceEdit(initialRevision) {
  const deadline = Date.now() + 60_000
  let latest
  while (Date.now() < deadline) {
    latest = await privateRequest("/mixed/inspect", "GET")
    if (latest.nativeToolError) assert.fail(`native tool failed before edit observation: ${latest.nativeToolError}; inspect=${JSON.stringify(latest)}`)
    if (latest.workspace.revisionID !== initialRevision && latest.effects.length === 1) {
      return latest
    }
    assert.ok(latest.effects.length <= 1, "CodeMode must apply only one workspace edit before the native check")
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
  }
  assert.fail(`CodeMode did not publish a workspace revision: ${JSON.stringify(latest)}`)
}

async function waitForSecondProgramGate() {
  const deadline = Date.now() + 60_000
  let latest
  while (Date.now() < deadline) {
    latest = await privateRequest("/mixed/inspect", "GET")
    if (latest.nativeToolError) assert.fail(`native tool failed before model gate: ${latest.nativeToolError}; inspect=${JSON.stringify(latest)}`)
    if (latest.model?.gate?.status === "blocked") return latest
    assert.ok(latest.modelAttempts <= 2, `expected the second provider attempt to block; ${JSON.stringify(latest.model)}`)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.fail(`second CodeMode program did not reach the durable response gate: ${JSON.stringify(latest)}`)
}

async function waitForNewGeneration(previous) {
  const deadline = Date.now() + 15_000
  let latest
  while (Date.now() < deadline) {
    latest = await privateRequest("/mixed/inspect", "GET")
    if (latest.harnessGeneration !== previous) return latest
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.fail(`harness generation did not change: ${JSON.stringify(latest?.model)}`)
}


async function privateRequest(path, method, body) {
  const response = await server.fetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `${method} ${path} returned ${response.status}: ${text.slice(0, 2500)}`)
  const value = JSON.parse(text)
  if (path === "/mixed/inspect") lastMixedInspect = value
  return value
}

async function publicRequest(path, method, body, authenticated = true) {
  const headers = new Headers()
  if (authenticated) headers.set("authorization", `Bearer ${token}`)
  if (body !== undefined) headers.set("content-type", "application/json")
  return server.fetch(`/api/conversations/${mixedKey}${path}`, {
    method, headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  })
}

async function publicJSON(path, method, body) {
  const response = await publicRequest(path, method, body)
  const text = await response.text()
  assert.equal(response.status, 200, `${method} ${path} returned ${response.status}: ${text.slice(0, 2500)}`)
  return JSON.parse(text)
}

function assertExactFiles(files) {
  const expected = expectedLedgerFiles()
  assert.deepEqual(files.map(file => file.path).sort(), Object.keys(expected).sort())
  for (const file of files) {
    assert.ok(Array.isArray(file.data), `${file.path} must be returned as bytes`)
    assert.deepEqual(Buffer.from(file.data), Buffer.from(expected[file.path], "utf8"), `${file.path} bytes differ`)
    assert.equal(file.mode, 0o644, `${file.path} mode changed`)
  }
}

function assertExactBaseFiles(files) {
  const expected = Object.fromEntries(ledgerWorkspaceFiles().map(file => [file.path, file.data]))
  assert.deepEqual(files.map(file => file.path).sort(), Object.keys(expected).sort())
  for (const file of files) {
    assert.ok(Array.isArray(file.data), `${file.path} must be returned as bytes`)
    assert.deepEqual(Buffer.from(file.data), Buffer.from(expected[file.path], "utf8"), `${file.path} base bytes differ`)
    assert.equal(file.mode, 0o644, `${file.path} base mode changed`)
  }
}
