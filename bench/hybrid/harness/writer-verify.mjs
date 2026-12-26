// Run the trusted writer and the authenticated lightweight editor against the same Stow authority.
import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { createTestHarness } from "wrangler"
import { nativeTest, nativeMarker, lightMarker, generatedBytes } from "./writer-fixture.ts"

const candidate = resolve(process.argv[2])
const repo = resolve(candidate, "../../..")
const directory = await mkdtemp(join(tmpdir(), "native-writer-"))
const configPath = join(candidate, "wrangler.conversation.json")
const token = JSON.parse(await readFile(configPath, "utf8")).vars.API_TOKEN
const server = createTestHarness({ root: candidate, workers: [{ configPath }, { configPath: join(repo, "stow/wrangler.json") }] })
const script = name => join(candidate, name + ".ts")
const options = { cwd: repo, env: { PATH: process.env.PATH, TMPDIR: tmpdir() }, maxBuffer: 4 * 1024 * 1024, timeout: 180_000 }
const run = promisify(execFile)
const helper = async (name, ...args) => JSON.parse((await run("bun", [script(name), ...args], options)).stdout || "null")
const save = (name, value) => writeFile(join(directory, name), JSON.stringify(value), { flag: "wx", mode: 0o600 })
const digest = source => createHash("sha256").update(source).digest("hex")
const actor = "product-writer"
const failWriter = process.env.HYBRID_WRITER_FAILURE === "1"
async function json(response) {
  const raw = await response.text()
  assert.ok(response.ok, `HTTP ${response.status}: ${raw.slice(0, 1000)}`)
  return JSON.parse(raw)
}
const post = payload => ({ method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } })
function publicRequest(path, body) {
  const init = body === undefined ? {} : post(body)
  return server.fetch("/api/conversations/" + actor + path, { ...init, headers: { ...init.headers, authorization: "Bearer " + token } }).then(json)
}
async function until(observe, label, timeout = 60_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const found = await observe()
    if (found) return found
    await delay(125)
  }
  throw new Error("Timed out waiting for " + label)
}
function verifyFiles(actual, expected) {
  assert.equal(actual.length, expected.size)
  for (const file of actual) assert.deepEqual({ mode: file.mode, data: file.data }, expected.get(file.path), file.path)
  assert.equal(new Set(actual.map(file => file.path)).size, expected.size)
}
const summaryFiles = files => files.map(file => ({ path: file.path, mode: file.mode, sha256: digest(Buffer.from(file.data)) }))
const message = { text: "Use CodeMode to review src/index.ts. Keep the native generator's changes and reconcile any queued edit.", delivery: "queue", idempotencyKey: "qualified-writer-conflict-v1" }
let base, vm
try {
  await server.listen()
  // Configure the deterministic provider. Each Conversation has its own Workspace DO.
  await json(await server.fetch("/configure", post({})))
  const env = await server.getWorker().getEnv()
  const conversation = env.CONVERSATION.getByName(actor)
  const workspaceName = env.CONVERSATION.idFromName(actor).toString()
  const storage = env.WORKSPACE.getByName(workspaceName)
  const control = (method = "GET") => conversation.fetch("https://fixture/fixture/writer", { method }).then(json)
  const requestStow = (name, data) => storage.fetch(new Request("https://workspace/" + name, post(data)))
  const stow = async (name, data = {}) => (await json(await requestStow(name, data))).observed

  base = await helper("mixed-collector", "prepare")
  const { fixtureFiles } = await import(join(repo, "bench/comparison/fixtures.ts"))
  const files = Object.entries(fixtureFiles.ledger).map(([path, data]) => ({ path, data }))
  const root = await stow("workspace-create", { files })
  assert.equal(root.status, "committed")
  const generator = failWriter ? nativeTest + 'test("reject generated result", () => { throw new Error("fixture rejected generated output") })\n' : nativeTest
  const seed = await stow("workspace-edit", { expected: root.revisionID, edits: [{ path: "test/basic.test.ts", data: generator }] })
  assert.equal(seed.status, "committed")
  const initial = await stow("workspace-read", { revisionID: seed.revisionID })
  await save("source.json", { imported: base.baseSnapshot, root: await stow("workspace-read", { revisionID: root.revisionID }), seed: initial })
  const reservation = await helper("writer-job", "prepare", directory)
  const slot = await stow("workspace-reserve-native-writer", reservation)
  assert.equal(slot.status, "owner")
  await save("owner.json", slot.owner)
  assert.deepEqual((await stow("workspace-reserve-native-writer", reservation)).owner, slot.owner)

  const child = run("bun", [script("writer-job"), "execute", directory], options)
  vm = child.then(result => JSON.parse(result.stdout))
  vm.catch(() => {})
  await until(() => {
    try {
      const bin = execFileSync("/bin/ps", ["-axo", "ppid=,comm="], { encoding: "utf8", maxBuffer: 1024 * 1024 })
      return bin.split("\n").some(row => row.trim().match(/^(\d+)\s+(.*)$/)?.slice(1).join(" ") === child.child.pid + " /Applications/Docker.app/Contents/MacOS/qemu-system-aarch64")
    } catch { return false }
  }, "the pinned child QEMU process")
  const admission = await publicRequest("/messages", message)
  assert.equal(admission.replayed, false)
  const observed = await until(async () => (await control()).queued, "the public program's queued receipt")
  assert.equal(observed.parentRevision, seed.revisionID)
  assert.equal(observed.readOriginal, true)
  const inspectQueued = () => requestStow("workspace-inspect", { revisionID: observed.candidateRevision, parentRevision: seed.revisionID }).then(json)
  const firstStore = await inspectQueued()
  assert.equal(firstStore.observed.status, "queued")
  assert.equal(firstStore.observed.writes, 0)
  await server.getWorker("aboiteau-local-stow-proof").evictDurableObject("Workspace", { name: workspaceName })
  const nextStore = await inspectQueued()
  assert.notEqual(nextStore.instance, firstStore.instance)
  assert.deepEqual(nextStore.observed, firstStore.observed)
  assert.deepEqual((await stow("workspace-reserve-native-writer", reservation)).owner, slot.owner)
  assert.equal((await stow("workspace-head")).revisionID, seed.revisionID)
  assert.deepEqual(initial.files, (await stow("workspace-read", { revisionID: seed.revisionID })).files)
  const machine = await vm
  assert.equal(machine.jobID, reservation.jobID)
  const proof = await helper("writer-job", "recover", directory)
  assert.ok(Date.parse(proof.startedAt) <= observed.observedAt && observed.observedAt <= Date.parse(proof.stoppedAt), "edit was queued outside the actual machine lifetime")
  assert.match(proof.guestLog, /1 pass/)
  assert.match(proof.guestLog, failWriter ? /1 fail/ : /0 fail/)
  const resultField = failWriter ? "failure" : "publication"
  const settleOperation = failWriter ? "workspace-abort-native-writer" : "workspace-publish-native-edits"
  const settlement = proof[resultField]
  assert.ok(settlement)
  if (failWriter) assert.equal(proof.reason, "failed")
  // Lose the successful response before the publication client can decode it.
  await assert.rejects(async () => {
    const response = await requestStow(settleOperation, settlement)
    assert.ok(response.ok)
    await response.body?.cancel()
    throw new Error("fixture lost the native publication acknowledgement")
  }, /fixture lost the native publication acknowledgement/)
  const headBeforeRecovery = await stow("workspace-head")
  const expectedAfterSettlement = failWriter ? observed.candidateRevision : reservation.candidateRevisionID
  assert.equal(headBeforeRecovery.revisionID, expectedAfterSettlement)
  const recovered = await helper("writer-job", "recover", directory)
  assert.deepEqual(recovered[resultField], settlement)
  const native = await stow(settleOperation, recovered[resultField])
  assert.equal(native.status, failWriter ? "failed" : "committed")
  const source = fixtureFiles.ledger["src/index.ts"]
  const expected = new Map(initial.files.map(file => [file.path, { mode: file.mode, data: file.data }]))
  const editorReceipt = await stow("workspace-inspect", { revisionID: observed.candidateRevision, parentRevision: seed.revisionID })
  assert.equal(editorReceipt.writes, 0)
  let nativeFiles
  if (failWriter) {
    assert.equal(native.candidateRevision, reservation.candidateRevisionID)
    assert.equal(native.parentRevision, seed.revisionID)
    assert.equal(native.identitySHA256, settlement.verifiedStopEvidence.identitySHA256)
    assert.equal(editorReceipt.status, "committed")
    assert.equal(editorReceipt.revisionID, observed.candidateRevision)
  } else {
    assert.equal(native.revisionID, expectedAfterSettlement)
    nativeFiles = (await stow("workspace-read", { revisionID: native.revisionID })).files
    expected.delete("src/cli.ts")
    expected.set("src/index.ts", { mode: 0o755, data: [...Buffer.from(source + nativeMarker)] })
    expected.set("payload.bin", { mode: 0o644, data: generatedBytes })
    verifyFiles(nativeFiles, expected)
    assert.equal(editorReceipt.status, "conflict")
    const savedLoser = await stow("workspace-file", { revisionID: observed.candidateRevision, path: "src/index.ts" })
    assert.equal(Buffer.from(savedLoser.file.data).toString(), source + lightMarker)
  }
  assert.equal((await control("POST")).revision, expectedAfterSettlement)
  const completed = await until(async () => {
    const turns = await publicRequest("/turns")
    const turn = turns.turns.find(t => t.id === admission.turn.id)
    if (turn?.state === "failed") throw new Error("Public writer failed: " + JSON.stringify(turn))
    return turn?.state === "completed" && turns.phase === "idle" && turn
  }, "verified public settlement")
  assert.equal(completed.accounting.state, "settled")
  const reply = JSON.parse((await publicRequest("/turns/" + completed.id + "/reply")).reply)
  assert.equal(reply.originalCandidate, observed.candidateRevision)
  assert.equal(reply.nativeRevision, native.revisionID)
  assert.equal((await stow("workspace-head")).revisionID, reply.finalRevision)
  const final = await stow("workspace-read", { revisionID: reply.finalRevision })
  assert.equal(final.parentRevision, failWriter ? seed.revisionID : native.revisionID)
  expected.set("src/index.ts", { mode: failWriter ? 0o644 : 0o755, data: [...Buffer.from(source + (failWriter ? "" : nativeMarker) + lightMarker)] })
  verifyFiles(final.files, expected)
  const last = await control()
  assert.equal(last.nativeBinding, false)
  assert.equal(last.modelCalls, 3)
  assert.equal(last.effects.length, failWriter ? 1 : 2)
  const repeat = await publicRequest("/messages", message)
  assert.ok(repeat.replayed && repeat.turn.id === completed.id && repeat.sessionID === admission.sessionID)
  // The durable dispatch marker must refuse relaunch even through the normal executor entry.
  await assert.rejects(helper("writer-job", "execute", directory), /EEXIST/)
  const sourceFiles = ["bench/hybrid/harness/writer-program.ts", "bench/hybrid/harness/writer-job.ts", "bench/hybrid/harness/writer-fixture.ts",
    "bench/hybrid/harness/workspace-tools.ts", "src/conversation/workspace-file-tools.ts", "src/native-writer-edits.ts", "bench/hybrid/harness/conversation-worker.ts", "bench/hybrid/vm/run.ts", "bench/hybrid/vm/guest-init.go",
    "bench/hybrid/vm/prepare.go", "stow/workspace.mjs", "stow/workspace-core.mjs", "stow/workspace-format.mjs", "stow/workspace-writers.mjs", "stow/workspace-api.mjs", "stow/worker.js", "scripts/workspace-check-machine.ts", "bench/hybrid/acceptance.json"]
  const sources = await Promise.all(sourceFiles.map(async name => [name, digest(await readFile(join(repo, name)))]))
  console.log(JSON.stringify({ result: "passed", scope: "Local operator dispatch with one authenticated concurrent OpenCode editor", turnID: completed.id,
    sessionID: admission.sessionID, accounting: completed.accounting.state, modelCalls: last.modelCalls, replayed: repeat.replayed,
    baseCommit: base.baseCommit, rootRevision: root.revisionID, immutableInput: seed.revisionID, tree: proof.inputTree, snapshotSHA256: proof.snapshotSHA256,
    jobID: reservation.jobID, fence: slot.owner.fence, machine: proof.identity, processStartedAt: proof.startedAt, processStoppedAt: proof.stoppedAt,
    vmStarts: 1, queued: observed, editorReceipt, nativeStatus: native.status, nativeReceipt: native, finalRevision: final.revisionID,
    ...(failWriter ? { failedChangesDiscarded: true } : { retainedConflict: editorReceipt, nativeRevision: native.revisionID }),
    nativeFiles: nativeFiles && summaryFiles(nativeFiles), finalFiles: summaryFiles(final.files), resultSHA256: settlement.verifiedStopEvidence.identitySHA256,
    changesSHA256: proof.changesSHA256, publicationAckDiscarded: true, headBeforeRecovery: headBeforeRecovery.revisionID,
    storageRestart: { previous: firstStore.instance, next: nextStore.instance, sameQueuedReceipt: true, sameNativeFence: true },
    recoveryMatchedOriginal: true, duplicateLaunchRejected: true,
    verifierSHA256: digest(await readFile(new URL(import.meta.url))), sourceSHA256: Object.fromEntries(sources) }, null, 2))
} finally {
  await vm?.catch(() => {})
  if (base) await helper("mixed-collector", "cleanup", base.root)
  await server.close()
}
