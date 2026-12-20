// Seed only the wake bits, with both servers stopped. Every inbox item and
// delivery comes through the real runtime and durable event log.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"

const candidate = process.argv[2]
assert.ok(candidate && isAbsolute(candidate), "expected absolute candidate build directory")
const baseline = process.cwd()
for (const [path, expected] of [[baseline, "2.6.4"], [candidate, "2.6.6"]]) {
  const { preflight } = await import(pathToFileURL(join(path, "bench/hybrid/standalone/event-contract.mjs")).href)
  assert.equal(preflight()["runtime/opencode"]["@opencode/server"], expected)
}
const clientEntry = join(candidate, "runtime/opencode/node_modules/@opencode/client/dist/promise/index.js")
const { OpenCode } = await import(pathToFileURL(clientEntry).href)
const root = await mkdtemp(join(tmpdir(), "opencode-wake-"))
const home = join(root, "home"), workspace = join(root, "workspace")
const password = crypto.randomUUID()
let client
const databasePath = join(home, "data", "opencode", "opencode.db")
let child
const report = { sequence: ["2.6.4", "2.6.6", "2.6.4", "2.6.6"], syntheticOnly: true, migration: "20261218030000_session_doorbell" }

function db(task) {
  const database = new Database(databasePath)
  try { return task(database) } finally { database.close() }
}
function columns(table) {
  return db(database => database.query(`PRAGMA table_info("${table}")`).all().map((row) => row.name))
}
function inboxRow(id) {
  return db(database => database.query("SELECT id, session_id, wake_on_restart, enqueued_seq FROM session_inbox WHERE id = ?").get(id))
}
function doorbell(sessionID) {
  if (!columns("session_v2").includes("doorbell")) return -1
  return db(database => Number((database.query("SELECT doorbell FROM session_v2 WHERE id = ?").get(sessionID))?.doorbell ?? -1))
}
function setLegacyWake(id) {
  assert(columns("session_inbox").includes("wake_on_restart"), "2.6.4 schema has no legacy wake column")
  db(database => database.query("UPDATE session_inbox SET wake_on_restart = 1 WHERE id = ?").run(id))
  assert.equal(inboxRow(id)?.wake_on_restart, 1)
}
function setDoorbell(sessionID) {
  assert(columns("session_v2").includes("doorbell"), "2.6.6 schema has no session doorbell")
  db(database => database.query("UPDATE session_v2 SET doorbell = 1 WHERE id = ?").run(sessionID))
  assert.equal(doorbell(sessionID), 1)
}

async function availablePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const value = probe.port
  await probe.stop(true)
  if (!value) throw new Error("Could not allocate loopback port")
  return value
}
async function start(version, path) {
  assert.equal(child, undefined, "only one server process may own the disposable DB")
  const port = await availablePort()
  client = OpenCode.make({
    baseUrl: "http://127.0.0.1:" + port,
    headers: { authorization: "Basic " + btoa("opencode:" + password) },
  })
  child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(path, "runtime/opencode/server.ts")], {
    cwd: workspace, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home,
      XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
      TMPDIR: root, OPENCODE_PORT: String(port), OPENCODE_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "g1c-fixture/fixture" }),
      G1_SYNTHETIC_PROVIDER: "g1c-v1", OPENCODE_CHANNEL: "latest",
    },
  })
  const deadline = Date.now() + 30_000
  let lastError
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      await client.session.list({}, { signal: AbortSignal.timeout(2000) })
      return
    } catch (error) { lastError = error; await Bun.sleep(100) }
  }
  const status = child.exitCode
  await stop()
  throw new Error(`OpenCode ${version} failed readiness (exit=${status}, last=${String(lastError)})`)
}
async function stop() {
  if (!child) return
  if (child.exitCode === null) child.kill("SIGKILL")
  await child.exited
  child = undefined
}
async function createSession(title) {
  return client.session.create({ location: { directory: workspace }, title, model: { providerID: "g1c-fixture", id: "fixture" } })
}
async function enqueue(sessionID, id) {
  await client.session.synthetic({ sessionID, id, text: "Doorbell qualification " + id, delivery: "queue", resume: false })
  assert.equal(inboxRow(id)?.session_id, sessionID, "synthetic item was not retained in inbox")
}
async function eventRows(sessionID) {
  const rows = []
  for await (const row of client.experimental.session.log({ sessionID, after: 0, follow: false }, { signal: AbortSignal.timeout(5000) })) {
    rows.push(row)
    assert.ok(rows.length <= 256, "unexpectedly large fixture event log")
  }
  return rows
}
async function observe(sessionID, id) {
  const rows = await eventRows(sessionID)
  const count = (type) => rows.filter(row => row.type === type && row.data?.inboxID === id).length
  assert.equal(count("session.inbox.enqueued"), 1)
  const deliveries = count("session.inbox.delivered")
  assert.ok(deliveries <= 1, "duplicate delivery")
  const pending = inboxRow(id)
  if (pending) assert.equal(pending.session_id, sessionID)
  assert.equal(Boolean(pending), deliveries === 0)
  return { deliveries, doorbell: doorbell(sessionID), pending: Boolean(pending) }
}

try {
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await start("2.6.4", baseline)
  const legacy = await createSession("legacy wake")
  const oldID = "msg_quallegacywake264266"
  await enqueue(legacy.id, oldID)
  await stop()
  setLegacyWake(oldID)
  await start("2.6.6", candidate)
  assert.ok(columns("session_v2").includes("doorbell"))
  if (inboxRow(oldID)) assert.equal(inboxRow(oldID).wake_on_restart, 0)
  const next = await createSession("new wake")
  const newID = "msg_qualnewwake266264266"
  await enqueue(next.id, newID)
  await Bun.sleep(5000)
  report.upgrade = await observe(legacy.id, oldID)
  await stop()
  setDoorbell(next.id)
  await start("2.6.4", baseline)
  await Bun.sleep(5000)
  report.downgrade = await observe(next.id, newID)
  await stop()
  await start("2.6.6", candidate)
  const control = await createSession("active control")
  const controlID = "msg_qualcontrol266"
  await client.session.synthetic({ sessionID: control.id, id: controlID, text: "G1C_COMPLETE", delivery: "queue", resume: true })
  await Bun.sleep(30000)
  report.control = await observe(control.id, controlID)
  report.reupgrade = [await observe(legacy.id, oldID), await observe(next.id, newID)]
  const complete = row => row.deliveries === 1 && !row.pending && row.doorbell === 0
  report.result = [report.control, report.upgrade, report.downgrade, ...report.reupgrade].every(complete) ? "pass" : "blocked"
  console.log(JSON.stringify(report))
  assert.equal(report.control.deliveries, 1, "positive control failed")
  assert.equal(report.result, "pass", "pending wake not delivered")
} finally {
  await stop()
  await rm(root, { recursive: true, force: true })
}
