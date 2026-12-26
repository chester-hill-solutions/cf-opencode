import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { createTestHarness } from "wrangler"
import { fixtureFiles } from "../../comparison/fixtures.ts"
import { generatedBytes, lightMarker, nativeMarker, nativeTest } from "./writer-fixture.ts"

const candidate = resolve(process.argv[2])
const repo = resolve(candidate, "../../..")
const imageID = process.env.HYBRID_CHECK_IMAGE
const pinnedImage = "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2"
const token = randomBytes(32).toString("hex")
const collectorID = randomUUID()
const collectorToken = randomBytes(36).toString("base64url")
const masterKey = randomBytes(32).toString("hex")
const configPath = join(candidate, `wrangler.public-writer.${process.pid}.json`)
const options = { cwd: repo, env: { PATH: process.env.PATH, TMPDIR: tmpdir() }, maxBuffer: 8 * 1024 * 1024, timeout: 360_000 }
const run = promisify(execFile)
const helper = async (name, ...args) => JSON.parse((await run("bun", [join(candidate, name + ".ts"), ...args], options)).stdout || "null")
const post = payload => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
const pathGrant = ["payload.bin", "src/cli.ts", "src/index.ts"]
const actors = [
  { name: "product-public-writer", revoke: false },
  { name: "product-public-writer-revoke", revoke: true, inFlight: false },
  { name: "product-public-writer-lost-reservation", revoke: true, lostReservation: true },
  { name: "product-public-writer-revoke-inflight", revoke: true, inFlight: true },
]
const privateDirs = []
let baseRoot
let server
let pinnedMachineIdentity
let observedVMStarts = 0

assert.equal(imageID, pinnedImage, "HYBRID_CHECK_IMAGE must be the pinned offline checker image")

async function readJSON(response) {
  const text = await response.text()
  assert.ok(response.ok, `HTTP ${response.status}: ${text.slice(0, 800)}`)
  return JSON.parse(text)
}

async function sourceManifest() {
  const files = [
    "bench/hybrid/harness/conversation-worker.ts", "bench/hybrid/harness/public-writer-program.ts",
    "bench/hybrid/harness/native-writer-runner.ts", "bench/hybrid/harness/native-writer-fixture.ts",
    "bench/hybrid/harness/public-writer-verify.mjs", "bench/hybrid/harness/workspace-tools.ts",
    "src/conversation/turn-native-writer.ts", "src/conversation/stow-native-writer.ts",
    "src/conversation.ts", "src/turns.ts", "src/conversation/native-check-registration.ts",
    "src/conversation/native-writer-settlement.ts", "src/conversation/native-execution-usage.ts",
    "src/conversation/turn-replies.ts", "src/conversation/message-pipeline.ts", "src/workspace-check.ts",
    "src/native-execution.ts",
    "src/native-writer-intent.ts", "src/native-writer-edits.ts",
    "scripts/native-workspace-writer.ts", "scripts/native-writer-collection.ts",
    "bench/hybrid/storage/workspace-api.mjs", "bench/hybrid/storage/worker.js",
    "runtime/stow/workspace.mjs", "runtime/stow/workspace-core.mjs", "runtime/stow/workspace-format.mjs",
    "runtime/stow/workspace-writers.mjs", "bench/hybrid/vm/run.ts",
  ]
  const entries = await Promise.all(files.map(async file => {
    const stagedPath = file.startsWith("bench/hybrid/storage/") || file.startsWith("runtime/stow/")
      ? join(repo, "stow", file.split("/").at(-1)) : join(repo, file)
    const content = await readFile(stagedPath)
    return { path: file, sha256: createHash("sha256").update(content).digest("hex") }
  }))
  return entries
}

async function publicRequest(actor, suffix, body, authenticated = true) {
  const init = body === undefined ? {} : post(body)
  return server.fetch(`/api/conversations/${actor}${suffix}`, { ...init,
    headers: { ...init.headers, ...(authenticated ? { authorization: `Bearer ${token}` } : {}) } })
}

async function direct(conversation, body) {
  return readJSON(await conversation.fetch("https://conversation/fixture/public-writer", post(body)))
}

async function waitFor(observe, label, timeout = 120_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await observe()
    if (value) return value
    await delay(150)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function stowEnvelope(storage, name, body = {}) {
  const response = await storage.fetch(new Request(`https://workspace/${name}`, post(body)))
  const value = await readJSON(response)
  assert.ok(Object.hasOwn(value, "observed"), `Stow ${name} omitted its observation`)
  return value
}

async function stow(storage, name, body = {}) {
  return (await stowEnvelope(storage, name, body)).observed
}

async function liveQemu(parentPID) {
  try {
    const { execFileSync } = await import("node:child_process")
    const rows = execFileSync("/bin/ps", ["-axo", "ppid=,comm="], { encoding: "utf8", maxBuffer: 1024 * 1024 })
    return rows.split("\n").some(row => row.trim().match(/^(\d+)\s+(.*)$/)?.slice(1).join(" ") ===
      `${parentPID} /Applications/Docker.app/Contents/MacOS/qemu-system-aarch64`)
  } catch { return false }
}

async function setupActor(prepared, actor) {
  const env = await server.getWorker().getEnv()
  const conversation = env.CONVERSATION.getByName(actor.name)
  const workspaceName = env.CONVERSATION.idFromName(actor.name).toString()
  const workspace = env.WORKSPACE.getByName(workspaceName)
  const configured = await direct(conversation, { action: "configure", value: { baseSnapshot: prepared.baseSnapshot } })
  assert.equal(configured.bindingID, prepared.binding.bindingID)
  const seed = await stow(workspace, "workspace-edit", { expected: configured.initialRevision,
    edits: [{ path: "test/basic.test.ts", data: nativeTest }] })
  assert.equal(seed.status, "committed")
  return { conversation, workspace, workspaceName, configured, seed }
}

async function runCase(prepared, actor) {
  const directory = await mkdtemp(join(tmpdir(), actor.revoke ? "public-writer-revoke-" : "public-writer-success-"))
  await chmod(directory, 0o700)
  privateDirs.push(directory)
  const { conversation, workspace, workspaceName, configured, seed } = await setupActor(prepared, actor)
  const before = await stow(workspace, "workspace-inspect", { revisionID: seed.revisionID, parentRevision: configured.initialRevision })
  const body = { text: "Use CodeMode to run the authorized native workspace writer and report the published revision.", delivery: "queue",
    idempotencyKey: `aboiteau-${actor.name}-v1`,
    nativeCheckGrant: { scope: "workspace-write-v1", paths: pathGrant } }
  const unauthenticated = await publicRequest(actor.name, "/messages", body, false)
  assert.equal(unauthenticated.status, 401)
  await unauthenticated.body?.cancel()
  const admission = await readJSON(await publicRequest(actor.name, "/messages", body))
  assert.equal(admission.replayed, false)
  assert.equal(typeof admission.turn.id, "string")
  assert.equal(typeof admission.sessionID, "string")
  let lastAdmissionSnapshot
  let machineEvidence
  let pendingBeforeProof = null
  let reservationReopened = false
  let lostReservationOwner
  const queued = await waitFor(async () => {
    const state = await readJSON(await conversation.fetch("https://conversation/fixture/public-writer"))
    const turns = await readJSON(await publicRequest(actor.name, "/turns"))
    state.publicTurn = turns.turns.find(row => row.id === admission.turn.id) ?? null
    lastAdmissionSnapshot = { started: state.started, modelCalls: state.modelCalls, toolError: state.toolError,
      phase: state.state.phase, turn: state.publicTurn }
    if (state.toolError) throw new Error(`Public writer tool failed: ${state.toolError}`)
    if (state.publicTurn?.state === "failed") throw new Error(`Public writer turn failed: ${JSON.stringify(state.publicTurn)}`)
    if (state.publicTurn?.state === "completed") throw new Error("Public writer turn completed without recording its start receipt")
    return state.started ? state : undefined
  }, "native writer job admission").catch(error => {
    throw new Error(`${error instanceof Error ? error.message : "writer admission failed"}; last=${JSON.stringify(lastAdmissionSnapshot)}`)
  })
  assert.equal(queued.nativeBinding, false)
  assert.equal(queued.grant.scope, "workspace-write-v1")
  assert.deepEqual(queued.grant.paths, pathGrant)
  assert.equal(queued.grant.turnID, admission.turn.id)
  assert.deepEqual(queued.publicTurn?.accounting?.nativeExecution,
    { state: "pending", starts: null, activeMs: null, costUSD: null },
    "a dispatched native writer must be pending before its proof exists")
  assert.equal(queued.grant.requestID, queued.started.requestID)
  assert.equal(queued.grant.revisionID, seed.revisionID)
  assert.equal(queued.started.inputRevision, seed.revisionID)
  const input = await readJSON(await conversation.fetch(`https://conversation/fixture/public-writer?requestID=${queued.started.requestID}`))
  const inputFile = join(directory, "input.json")
  await writeFile(inputFile, JSON.stringify(input.input), { flag: "wx", mode: 0o600 })
  const identified = await helper("native-writer-runner", "identify", directory, "input.json")
  assert.equal(identified.identity.imageID, imageID)
  assert.equal(identified.identity.identityHash, pinnedMachineIdentity.identityHash)
  const claimNonce = randomBytes(24).toString("base64url")
  const claimRequest = { action: "claim", requestID: queued.started.requestID, identity: identified.identity,
    collectorID, claimNonce }
  if (actor.lostReservation) {
    const lost = await conversation.fetch("https://conversation/fixture/public-writer", post(claimRequest))
    assert.equal(lost.status, 409)
    const lostReply = await lost.json()
    assert.match(lostReply.error, /dropped the Stow native-writer reservation reply/)
    const afterLostReply = await readJSON(await conversation.fetch("https://conversation/fixture/public-writer"))
    const held = afterLostReply.lostReservation
    lostReservationOwner = held.owner
    assert.equal(held.status, "owner")
    assert.equal(held.owner.jobID, queued.started.requestID)
    assert.equal(held.owner.expectedRevision, seed.revisionID)
    assert.equal(held.owner.candidateRevisionID, afterLostReply.jobs[0].job.candidateRevision)
    assert.ok(Number.isSafeInteger(held.owner.fence) && held.owner.fence > 0)
    assert.match(held.owner.intentSHA256, /^[a-f0-9]{64}$/)
    assert.equal(afterLostReply.jobs[0].bundle, undefined)
    const firstHead = await stowEnvelope(workspace, "workspace-head")
    assert.equal(firstHead.observed.revisionID, seed.revisionID)
    await server.getWorker("aboiteau-local-stow-proof").evictDurableObject("Workspace", { name: workspaceName })
    const reopenedHead = await stowEnvelope(workspace, "workspace-head")
    assert.notEqual(reopenedHead.instance, firstHead.instance, "Stow restarted before reservation reconciliation")
    assert.equal(reopenedHead.observed.revisionID, seed.revisionID)
    reservationReopened = true
    const competing = await stow(workspace, "workspace-try-native-writer", { jobID: randomUUID(),
      expectedRevision: seed.revisionID, candidateRevisionID: randomUUID(), intentSHA256: "f".repeat(64) })
    assert.deepEqual(competing, { status: "busy" }, "the lost response left a durable Stow writer owner")
    assert.equal((await stow(workspace, "workspace-head")).revisionID, seed.revisionID)
    const revoked = await readJSON(await publicRequest(actor.name, "/native-check/grant/revoke", { turnID: admission.turn.id }))
    assert.equal(revoked.revoked, true)
    assert.deepEqual(await direct(conversation, { action: "continue" }), { continued: true })
  } else if (actor.revoke && !actor.inFlight) {
    const revoked = await readJSON(await publicRequest(actor.name, "/native-check/grant/revoke", { turnID: admission.turn.id }))
    assert.equal(revoked.revoked, true)
    const claim = await direct(conversation, claimRequest)
    assert.equal(claim.claimed, false)
    assert.equal(claim.bundle, undefined)
  } else {
    const lost = await conversation.fetch("https://conversation/fixture/public-writer", post(claimRequest))
    assert.equal(lost.status, 200)
    await lost.body?.cancel()
    const recovered = await direct(conversation, claimRequest)
    assert.equal(recovered.claimed, true)
    assert.equal(recovered.replayed, true)
    assert.equal(recovered.bundle.job.requestID, queued.started.requestID)
    assert.equal(recovered.bundle.owner.jobID, queued.started.requestID)
    assert.equal(recovered.bundle.claimIdentity.collectorID, collectorID)
    assert.equal(recovered.bundle.claimIdentity.claimNonce, claimNonce)
    const otherCollector = await conversation.fetch("https://conversation/fixture/public-writer", post({ ...claimRequest,
      collectorID: randomUUID(), claimNonce: randomBytes(24).toString("base64url") }))
    assert.equal(otherCollector.status, 409)
    await otherCollector.body?.cancel()
    const bundlePath = join(directory, "bundle.json")
    await writeFile(bundlePath, JSON.stringify({ ...recovered.bundle, snapshot: input.input.snapshot }), { flag: "wx", mode: 0o600 })
    const execution = run("bun", [join(candidate, "native-writer-runner.ts"), "execute", directory, "bundle.json"], options)
    execution.catch(() => {})
    await waitFor(() => liveQemu(execution.child.pid), "the actual offline QEMU process")
    observedVMStarts += 1
    let revokedAt
    if (actor.inFlight) {
      revokedAt = Date.now()
      const revoked = await readJSON(await publicRequest(actor.name, "/native-check/grant/revoke", { turnID: admission.turn.id }))
      assert.equal(revoked.revoked, true)
    }
    const executed = JSON.parse((await execution).stdout)
    assert.equal(executed.resultStatus, "completed")
    assert.equal(executed.commandOutcome, "passed")
    assert.match(executed.guestLog, /1 pass/)
    assert.match(executed.guestLog, /0 fail/)
    const markerPath = join(directory, queued.started.requestID, "machine-started.json")
    const markerBeforeRetry = await readFile(markerPath)
    const markerSHA256 = createHash("sha256").update(markerBeforeRetry).digest("hex")
    await assert.rejects(run("bun", [join(candidate, "native-writer-runner.ts"), "execute", directory, "bundle.json"], options),
      "a requestID-scoped machine handoff must not execute twice")
    const markerAfterRetry = await readFile(markerPath)
    assert.deepEqual(markerAfterRetry, markerBeforeRetry, "duplicate execution must leave the dispatch marker unchanged")
    const recoveredMachine = await helper("native-writer-runner", "recover", directory, "bundle.json")
    assert.deepEqual(recoveredMachine.proof, executed.proof)
    if (actor.inFlight) {
      assert.ok(Date.parse(executed.startedAt) <= revokedAt && revokedAt <= Date.parse(executed.stoppedAt),
        "public revocation must occur inside the observed QEMU lifetime")
    }
    const beforeProof = await readJSON(await publicRequest(actor.name, `/turns/${admission.turn.id}`))
    assert.deepEqual(beforeProof.turn.accounting.nativeExecution,
      { state: "pending", starts: null, activeMs: null, costUSD: null },
      "a stopped but not yet attested VM remains pending until its trusted proof is delivered")
    pendingBeforeProof = beforeProof.turn.accounting.nativeExecution
    machineEvidence = {
      qemuPID: execution.child.pid,
      requestID: queued.started.requestID,
      turnID: admission.turn.id,
      sessionID: admission.sessionID,
      inputRevision: queued.started.inputRevision,
      candidateRevisionID: recovered.bundle.job.candidateRevision,
      inputTree: executed.proof.inputTree,
      snapshotSHA256: executed.proof.snapshotSHA256,
      machineIdentityHash: executed.proof.identity.identityHash,
      reservation: recovered.bundle.reservation,
      owner: recovered.bundle.owner,
      command: recovered.bundle.job.request.argv,
      dispatchMarkerSHA256: markerSHA256,
      duplicateExecutionRejected: true,
      startedAt: executed.startedAt,
      stoppedAt: executed.stoppedAt,
      revocationAt: revokedAt ?? null,
      guestOutputSHA256: createHash("sha256").update(executed.guestLog).digest("hex"),
      settlement: executed.proof.publication ?? executed.proof.failure,
    }
    const delivered = await direct(conversation, { action: "proof", requestID: queued.started.requestID, claimNonce, proof: executed.proof })
    assert.equal(delivered.stored, true)
  }

  const terminal = await waitFor(async () => {
    const turns = await readJSON(await publicRequest(actor.name, "/turns"))
    const turn = turns.turns.find(row => row.id === admission.turn.id)
    if (turn?.state === "failed") throw new Error(`Public native writer failed: ${JSON.stringify(turn)}`)
    return turn?.state === "completed" && turns.phase === "idle" ? turn : undefined
  }, "public native writer settlement", 120_000)
  assert.equal(terminal.accounting.state, "settled")
  const terminalSingle = await readJSON(await publicRequest(actor.name, `/turns/${terminal.id}`))
  const terminalList = await readJSON(await publicRequest(actor.name, "/turns"))
  const listedTerminal = terminalList.turns.find(row => row.id === terminal.id)
  assert.deepEqual(terminalSingle.turn.accounting.nativeExecution, listedTerminal.accounting.nativeExecution)
  if (actor.inFlight || !actor.revoke) {
    const sample = terminalSingle.turn.accounting.nativeExecution
    assert.equal(sample.state, "measured")
    assert.equal(sample.starts, 1)
    assert.equal(sample.activeMs, Date.parse(machineEvidence.stoppedAt) - Date.parse(machineEvidence.startedAt))
    assert.equal(sample.costUSD, null)
  } else {
    assert.deepEqual(terminalSingle.turn.accounting.nativeExecution,
      { state: "not_started", starts: 0, activeMs: 0, costUSD: 0 })
  }
  const duplicate = await readJSON(await publicRequest(actor.name, "/messages", body))
  assert.equal(duplicate.replayed, true)
  assert.equal(duplicate.turn.id, terminal.id)
  assert.deepEqual(duplicate.turn.accounting.nativeExecution, terminalSingle.turn.accounting.nativeExecution)
  await server.getWorker().evictDurableObject("ConversationFixture", { name: actor.name })
  const recreated = await readJSON(await publicRequest(actor.name, `/turns/${terminal.id}`))
  assert.deepEqual(recreated.turn.accounting.nativeExecution, terminalSingle.turn.accounting.nativeExecution,
    "native execution usage survives Conversation DO recreation")
  const replayAfterRestart = await readJSON(await publicRequest(actor.name, "/messages", body))
  assert.equal(replayAfterRestart.replayed, true)
  assert.deepEqual(replayAfterRestart.turn.accounting.nativeExecution, terminalSingle.turn.accounting.nativeExecution)
  const response = JSON.parse((await readJSON(await publicRequest(actor.name, `/turns/${terminal.id}/reply`))).reply)
  assert.equal(response.requestID, queued.started.requestID)
  if (actor.revoke) {
    assert.equal(response.nativeOutcome, "revoked")
    const inspect = await readJSON(await conversation.fetch("https://conversation/fixture/public-writer"))
    assert.equal(inspect.nativeBinding, false)
    assert.equal(inspect.jobs.length, 1)
    assert.equal(inspect.jobs[0].result.status, "discarded")
    if (!actor.inFlight && !actor.lostReservation) {
      assert.equal((await stow(workspace, "workspace-head")).revisionID, seed.revisionID)
      const after = await stow(workspace, "workspace-inspect", { revisionID: seed.revisionID, parentRevision: configured.initialRevision })
      assert.deepEqual(after, before)
      assert.equal(inspect.effects.length, 0)
      return { actor: actor.name, turnID: terminal.id, revoked: true, nativeOutcome: response.nativeOutcome,
        vmStarts: 0, stowUnchanged: true, nativeExecution: terminalSingle.turn.accounting.nativeExecution,
        usageEvidence: { pendingAtDispatch: queued.publicTurn.accounting.nativeExecution, pendingBeforeProof,
          terminal: terminalSingle.turn.accounting.nativeExecution }, grantPaths: queued.grant.paths }
    }
    const head = await stow(workspace, "workspace-head")
    assert.equal(head.revisionID, response.finalRevision)
    const final = await stow(workspace, "workspace-read", { revisionID: head.revisionID })
    const files = new Map(final.files.map(file => [file.path, file]))
    assert.equal(final.parentRevision, seed.revisionID)
    assert.equal(files.get("src/index.ts").mode, 0o644)
    assert.equal(Buffer.from(files.get("src/index.ts").data).toString(), fixtureFiles.ledger["src/index.ts"] + lightMarker)
    assert.ok(files.has("src/cli.ts"))
    assert.equal(files.has("payload.bin"), false)
    assert.equal(inspect.effects.length, 1)
    if (actor.lostReservation) {
      assert.deepEqual(inspect.cancelUnissued, { status: "cancelled" })
      assert.equal(inspect.jobs[0].result.status, "discarded")
      assert.equal(inspect.modelCalls, 3)
      const cancelReplay = await stow(workspace, "workspace-cancel-unissued-native-writer", {
        jobID: lostReservationOwner.jobID, expectedRevision: lostReservationOwner.expectedRevision,
        candidateRevisionID: lostReservationOwner.candidateRevisionID, intentSHA256: lostReservationOwner.intentSHA256,
      })
      assert.deepEqual(cancelReplay, { status: "cancelled" })
    }
    return { actor: actor.name, turnID: terminal.id, revoked: true, nativeOutcome: response.nativeOutcome,
      vmStarts: actor.inFlight ? 1 : 0, revocationInsideMachineLifetime: Boolean(actor.inFlight),
      nativeExecution: terminalSingle.turn.accounting.nativeExecution,
      usageEvidence: { pendingAtDispatch: queued.publicTurn.accounting.nativeExecution, pendingBeforeProof,
        terminal: terminalSingle.turn.accounting.nativeExecution },
      lostReservationRecovered: Boolean(actor.lostReservation), storageOwnerHeldBeforeRevoke: Boolean(actor.lostReservation),
      reservationReopened, cancellationReceiptReplayed: Boolean(actor.lostReservation),
      storageReleasedForFollowingEdit: Boolean(actor.lostReservation),
      followingLightWriterCommitted: true, finalRevision: head.revisionID, grantPaths: queued.grant.paths, machineEvidence }
  }
  assert.equal(response.inputRevision, seed.revisionID)
  assert.equal(response.nativeOutcome, "passed")
  assert.equal(typeof response.publishedRevision, "string")
  const head = await stow(workspace, "workspace-head")
  assert.equal(head.revisionID, response.publishedRevision)
  const final = await stow(workspace, "workspace-read", { revisionID: head.revisionID })
  const byPath = new Map(final.files.map(file => [file.path, file]))
  assert.equal(final.parentRevision, seed.revisionID)
  assert.equal(byPath.get("src/index.ts").mode, 0o755)
  assert.equal(Buffer.from(byPath.get("src/index.ts").data).toString(), fixtureFiles.ledger["src/index.ts"] + nativeMarker)
  assert.equal(byPath.has("src/cli.ts"), false)
  assert.deepEqual(byPath.get("payload.bin").data, generatedBytes)
  const inspect = await readJSON(await conversation.fetch("https://conversation/fixture/public-writer"))
  assert.equal(inspect.nativeBinding, false)
  assert.equal(inspect.jobs.length, 1)
  assert.equal(inspect.jobs[0].result.status, "published")
  assert.equal(inspect.effects.length, 0)
  assert.equal(inspect.modelCalls, 3)
  return { actor: actor.name, turnID: terminal.id, revisionID: head.revisionID, published: true,
    grantPaths: queued.grant.paths, vmStarts: 1, storageBytes: final.files.reduce((sum, file) => sum + file.data.length, 0),
    binaryBytes: byPath.get("payload.bin").data, deleted: "src/cli.ts", executable: "src/index.ts",
    nativeExecution: terminalSingle.turn.accounting.nativeExecution,
    usageEvidence: { pendingAtDispatch: queued.publicTurn.accounting.nativeExecution, pendingBeforeProof,
      terminal: terminalSingle.turn.accounting.nativeExecution }, machineEvidence }
}

try {
  const identityDirectory = await mkdtemp(join(tmpdir(), "public-writer-identity-"))
  await chmod(identityDirectory, 0o700)
  privateDirs.push(identityDirectory)
  pinnedMachineIdentity = await helper("native-writer-runner", "machine-identity", identityDirectory, "identity.json")
  assert.equal(pinnedMachineIdentity.imageID, imageID)
  const baseConfig = JSON.parse(await readFile(join(candidate, "wrangler.conversation.json"), "utf8"))
  baseConfig.name = "aboiteau-local-public-writer-proof"
  baseConfig.vars = { ...baseConfig.vars, API_TOKEN: token, CHECK_COLLECTOR_ID: collectorID,
    CHECK_COLLECTOR_TOKEN: collectorToken, CHECK_RUNNER_IMAGE_ID: imageID, CHECK_RUNNER_PLATFORM: "linux/arm64",
    CHECK_RUNNER_TIMEOUT_MS: "120000", VAULT_MASTER_KEY: masterKey, PUBLIC_WRITER_MACHINE_HASH: pinnedMachineIdentity.identityHash }
  await writeFile(configPath, `${JSON.stringify(baseConfig, null, 2)}\n`, { flag: "wx", mode: 0o600 })
  server = createTestHarness({ root: candidate, workers: [{ configPath }, { configPath: resolve(candidate, "../../../stow/wrangler.json") }] })
  await server.listen()
  await readJSON(await server.fetch("/configure", post({})))
  const prepared = await helper("mixed-collector", "prepare")
  baseRoot = prepared.root
  assert.equal(prepared.baseCommit, "8f85941eaf677eab8670b67acd4ea9c854f7840c")
  const results = []
  for (const actor of actors) results.push(await runCase(prepared, actor))
  assert.equal(observedVMStarts, 2, "only the successful and in-flight-revocation cases may start QEMU")
  console.log(JSON.stringify({ result: "passed", scope: "authenticated public write grant through real Conversation, pinned offline QEMU and Stow",
    imageID, accounting: "settled", vmStarts: observedVMStarts, expectedVMStarts: 2, claimAckRecovery: true,
    competingClaimDenied: true, baseCommit: prepared.baseCommit, machineIdentity: pinnedMachineIdentity,
    sourceManifest: await sourceManifest(), results }, null, 2))
} finally {
  await server?.close()
  if (baseRoot) await helper("mixed-collector", "cleanup", baseRoot)
  for (const directory of privateDirs) await rm(directory, { recursive: true, force: true })
  await rm(configPath, { force: true })
}
