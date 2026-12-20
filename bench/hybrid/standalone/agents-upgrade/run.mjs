import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"

const here = dirname(fileURLToPath(import.meta.url))
const baselineRoot = process.cwd()
const handoff = process.argv[3] === "--handoff"
let originalTurn
const candidateRoot = resolve(process.argv[2] ?? "")
if (!process.argv[2]) throw new Error("usage: node run.mjs <candidate-root-with-agents-0.37.1> [--handoff]")
const versions = ["0.34.1", "0.37.1"]
const baselineRequire = createRequire(resolve(baselineRoot, "package.json"))
const candidateRequire = createRequire(resolve(candidateRoot, "package.json"))
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel, Response: ServiceResponse } = baselineRequire("miniflare")
const { build } = baselineRequire("esbuild")
const workerSource = await readFile(join(here, "worker.ts"), "utf8")
const statePath = await mkdtemp(join(tmpdir(), "agents-upgrade-"))
const expectedHold = { reservationID: "original", date: "2026-12-20", dispatched: true }
const syntheticURL = "https://agents-qualification.fixture/v1/submit"
const sendWitness = []
let miniflare

async function checkGraph(root, load, expectedAgents) {
  const packageJSON = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
  assert.equal(load("./node_modules/@opencode/client/package.json").version, "2.6.4")
  assert.equal(packageJSON.dependencies?.["@opencode/client"], "2.6.4", `${root} must keep OpenCode client fixed`)
  const agentsVersion = load("./node_modules/agents/package.json").version
  assert.equal(agentsVersion, expectedAgents, `${root} has wrong Agents package`)
  return load.resolve("agents/lifecycle")
}

async function open(candidate) {
  await miniflare?.dispose()
  const root = candidate ? candidateRoot : baselineRoot
  const load = candidate ? candidateRequire : baselineRequire
  const version = versions[+candidate]
  const lifecycle = await checkGraph(root, load, version)
  const bundle = await build({
    stdin: { loader: "ts", contents: workerSource, resolveDir: here, sourcefile: join(here, "worker.ts") },
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "import"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    alias: { "agents/lifecycle": lifecycle },
    write: false,
  })
  miniflare = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1",
    port: 0,
    resourcePersistencePath: statePath,
    workers: [{
      name: "agents-upgrade",
      bindings: { CUT: handoff ? "handoff" : "callback" },
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { TRIAL: { className: "Trial", useSQLite: true } },
      outboundService: async request => {
        const url = new URL(request.url)
        assert.equal(request.method, "POST", "only the synthetic acceptance POST is permitted")
        assert.equal(url.href, syntheticURL, "unexpected outbound URL refused; the fixture must stay offline")
        const body = await request.json()
        assert.deepEqual(body, { operationID: "original" }, "synthetic acceptance must bind the original operation")
        // Count before acknowledgement: a callback reset after acceptance cannot
        // erase the independent witness and an accidental retry is observable.
        sendWitness.push({ url: url.href, operationID: body.operationID, at: Date.now() })
        return new ServiceResponse(JSON.stringify({ accepted: true, operationID: body.operationID }), {
          status: 200, headers: { "content-type": "application/json" },
        })
      },
    }],
    log: new Log(LogLevel.NONE),
  }))
  await miniflare.ready
  console.log(JSON.stringify({ event: "open", agents: version }))
}

async function read(path = "observe", key = "original") {
  const response = await miniflare.dispatchFetch(`https://${key}/${path}`)
  if (!response.ok) throw new Error(`${path}/${key}: ${(await response.text()).slice(0, 500)}`)
  const data = await response.json()
  assert.equal(data.trial?.id, key)
  const row = data.rows[0]
  console.log(JSON.stringify({ event: path, key, trial: data.trial, hold: data.hold, unknown: data.unknown,
    error: data.error, job: row && compactJob(row), alarm: data.alarm, columns: data.columns, forcedQueueClock: data.forcedQueueClock, syntheticAcceptedSends: sendWitness.length }))
  return data
}

function compactJob(row) {
  return { id: row.id, capability: row.capability, fn: row.fn, payload: row.payload,
    time: row.time, created_at: row.created_at, running: row.running, attempts: row.attempts ?? null,
    held_since: row.held_since ?? null }
}
function sameJobIdentity(row, original) {
  assert.equal(row.id, original.id)
  assert.equal(row.capability, original.capability)
  assert.equal(row.fn, original.fn)
  assert.equal(row.payload, original.payload)
  assert.equal(row.created_at, original.created_at)
}
function assertOwner(data, expected = { sent: undefined }) {
  assert.equal(data.trial.id, "original")
  assert.equal(data.turns.length, 1)
  assert.equal(data.turns[0].id, originalTurn)
  assert.equal(data.turns[0].queueID, "original")
  assert.equal(data.turns[0].state, expected.sent ? "dispatched" : "queued")
  assert.equal(data.queued, expected.sent ? 0 : 1)
  if (expected.sent) assert.equal(data.active, originalTurn)
  assert.equal(data.hold?.reservationID, "original")
  assert.equal(data.hold?.date, "2026-12-20")
  if (expected.sent === true) {
    assert.deepEqual(data.hold, expectedHold, "dispatched original hold must remain exact")
    assert.equal(data.trial.sends, 1)
  }
  if (expected.sent === false) {
    assert.deepEqual(data.hold, { reservationID: "original", date: "2026-12-20", dispatched: false })
    assert.equal(data.trial.sends, 0)
  }
  if (data.trial.sends > 0) assert.equal(data.unknown, "acceptance unknown")
}
async function waitFor(predicate, timeoutMs, message, key = "original") {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = await read("observe", key)
    if (predicate(snapshot)) return snapshot
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

async function verifyHandoff() {
  // The real scheduler writes a replacement wake before starting domain work.
  // Interrupting that work tests a different boundary from an SDK callback reset.
  const claims = new Set()
  for (let attempt = 1; attempt <= 4; attempt++) {
    const start = Date.now()
    try {
      await read("drive")
    } catch (error) {
      if (attempt === 4) throw error
      assert.match(String(error), /fixture reset|fetch failed|disconnected|aborted/i)
    }
    const current = await waitFor(data => data.trial.entries === attempt &&
      (attempt < 4 || data.rows.length === 0), 3000, "missing domain callback")
    assertOwner(current, { sent: attempt >= 2 })
    assert.equal(sendWitness.length, attempt >= 2 ? 1 : 0)
    if (attempt === 4) break
    const [row] = current.rows
    const payload = JSON.parse(row.payload)
    assert.equal(payload.queueID, "original")
    assert.equal(payload.epoch, 1)
    assert.ok(payload.claimID && !claims.has(payload.claimID))
    claims.add(payload.claimID)
    assert.equal(row.time, payload.dueAt)
    assert.ok(row.time >= start + 120000 && row.time <= Date.now() + 120000)
    assert.equal(row.attempts, 0)
    assert.equal(current.error, undefined)
  }
  console.log(JSON.stringify({ event: "handoff", claims: claims.size, sdkAttempts: 0, sends: sendWitness.length }))
}

async function qualify() {
  await open(false)
  const baseline = await read("seed")
  assert.ok(baseline.alarm)
  assert.ok(!baseline.columns.includes("attempts"), "0.34.1 baseline must have the legacy queue schema")
  const originalIdentity = baseline.rows[0]
  assert.ok(originalIdentity)
  assert.equal(originalIdentity.id, "admission:retry")
  assert.equal(originalIdentity.attempts ?? null, null)
  originalTurn = baseline.turns[0].id
  assert.ok(originalTurn)
  assertOwner(baseline, { sent: false })
  const pendingPeer = await read("seed", "peer")
  assert.equal(pendingPeer.rows[0]?.id, originalIdentity.id)
  assert.equal(pendingPeer.trial.entries, 0)

  await open(true)
  const migrated = await read()
  assert.ok(migrated.columns.includes("attempts") && migrated.columns.includes("held_since"))
  sameJobIdentity(migrated.rows[0], originalIdentity)
  assert.equal(migrated.rows[0].attempts, 0)
  assertOwner(migrated, { sent: false })

  if (handoff) return verifyHandoff()

  // Three abrupt callback resets on the same v0.37.1 queue row. /drive forces
  // only the due/hung timestamps; it does not simulate elapsed retry backoff.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(read("drive"), /fixture reset|reset|disconnected|aborted/i)
    const afterReset = await read()
    sameJobIdentity(afterReset.rows[0], originalIdentity)
    assert.equal(afterReset.rows[0].attempts, attempt)
    assert.equal(afterReset.trial.entries, attempt)
    assertOwner(afterReset, { sent: attempt >= 2 })
    assert.equal(sendWitness.length, attempt >= 2 ? 1 : 0, "only the accepted callback may produce one independent send witness")
    assert.ok(sendWitness.every(item => item.url === syntheticURL && item.operationID === "original"))
  }

  const beforeExhaustion = Date.now()
  const exhausted = await read("drive")
  assert.equal(exhausted.trial.entries, 3)
  assert.equal(exhausted.error?.kind, "admission:retry")
  assert.equal(exhausted.rows[0]?.id, originalIdentity.id)
  sameJobIdentity(exhausted.rows[0], originalIdentity)
  assert.equal(exhausted.rows[0].attempts, 0, "SDK exhausted-attempt recovery resets only its SDK counter")
  const retryDelay = exhausted.rows[0].time - exhausted.error.at
  assert.ok(retryDelay >= 30_000 && retryDelay <= 30_100,
    `real 30-second onJobError deadline missing (${retryDelay}ms); forced queue time is not elapsed time`)
  assert.ok(exhausted.rows[0].time >= beforeExhaustion + 30_000)
  assertOwner(exhausted, { sent: true })
  assert.equal(sendWitness.length, 1, "exhaustion must not retry the accepted effect")

  // Roll back to 0.34.1 while both the original backoff and a separate pending
  // key exist. Dispatch the peer with a forced due clock only; make no elapsed-
  // time claim about the original 30-second follow-up.
  await open(false)
  const rolledBack = await read()
  sameJobIdentity(rolledBack.rows[0], originalIdentity)
  assert.equal(rolledBack.rows[0].time, exhausted.rows[0].time)
  assert.equal(rolledBack.rows[0].attempts, 0)
  assert.ok(rolledBack.columns.includes("attempts"), "rollback must leave forward-migrated columns intact")
  assert.ok(rolledBack.alarm)
  assertOwner(rolledBack, { sent: true })
  assert.equal(sendWitness.length, 1, "rollback inspection must not send")

  const peerDelivered = await read("drive", "peer")
  assert.equal(peerDelivered.trial.entries, 1, "separate pending key must deliver while baseline binary is rolled back")
  await waitFor(data => data.rows.length === 0, 3000, "peer job did not finish", "peer")
  assert.equal(peerDelivered.hold, undefined)
  const peerAfter = await read("observe", "peer")
  assert.equal(peerAfter.trial.entries, 1)
  assert.equal(sendWitness.length, 1, "separate pending key must not duplicate the original send")

  // Re-upgrade against the same SQLite directory. The original wake/deadline
  // and identity must survive; wait for actual wall time and the real alarm.
  await open(true)
  const reupgraded = await read()
  sameJobIdentity(reupgraded.rows[0], originalIdentity)
  assert.equal(reupgraded.rows[0].time, exhausted.rows[0].time)
  assert.equal(reupgraded.rows[0].attempts, 0)
  assert.ok(reupgraded.alarm)
  assertOwner(reupgraded, { sent: true })
  const remainingRealWait = Math.max(0, reupgraded.rows[0].time - Date.now())
  console.log(JSON.stringify({ event: "real-follow-up-wait-start", remainingMs: remainingRealWait,
    note: "the earlier forced SDK queue clock is not counted" }))
  await new Promise(resolve => setTimeout(resolve, remainingRealWait))
  const retried = await waitFor(data => data.trial.entries === 4 && data.rows.length === 0, 10_000,
    "real follow-up alarm did not deliver the first post-exhaustion retry")
  assertOwner(retried, { sent: true })
  assert.equal(retried.trial.sends, 1, "first retry after exhaustion must be fenced from a second send")
  assert.equal(sendWitness.length, 1, "independent outbound witness must record exactly one accepted send across rollback/re-upgrade")
  assert.equal(retried.trial.id, "original", "first retry must remain on the original operation")
  assert.deepEqual(retried.hold, expectedHold, "first retry must preserve the exact original dispatched hold")
  assert.equal(retried.unknown, "acceptance unknown", "first retry must preserve the unknown result")
  assert.equal(retried.error, undefined, "successful handoff clears the scheduler error")
  assert.ok(retried.trial.retriedAt >= exhausted.rows[0].time, "alarm ran before the retry deadline")
  assert.ok(retried.columns.includes("attempts") && retried.columns.includes("held_since"))
  assert.equal((await read("observe", "peer")).trial.entries, 1, "re-upgrade must not redeliver the peer key")
  console.log(JSON.stringify({ event: "qualification-passed", resets: 3, realBackoffWait: true,
    originalJobIdentity: originalIdentity.id, originalSends: retried.trial.sends,
    originalHold: retried.hold, originalUnknown: retried.unknown,
    rollbackPeerDeliveries: peerDelivered.trial.entries, reupgradePassed: true,
    syntheticSendWitness: sendWitness }))
}

try {
  await qualify()
} finally {
  await miniflare?.dispose()
  await rm(statePath, { recursive: true, force: true })
}
