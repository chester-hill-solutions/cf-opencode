import { isPermissionNotFoundError, OpenCode, type OpenCodeClient } from "@opencode/client"
import { Database } from "bun:sqlite"
import { test } from "bun:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { DurableLogValidator, type DurableLogEvent } from "../../../src/durable-event-contract.ts"
import { G1C_PROMPT_QUESTION, G1C_SYNTHETIC_MODEL_ID, G1C_SYNTHETIC_PROVIDER_ID } from "../../../src/g1c-synthetic.ts"

const model = { providerID: G1C_SYNTHETIC_PROVIDER_ID, id: G1C_SYNTHETIC_MODEL_ID }
const config = {
  model: model.providerID + "/" + model.id, plugins: [import.meta.dir],
  compaction: { background: false }, agents: { title: { disabled: true } },
  permissions: [{ action: "read", resource: "*", effect: "ask" }],
}

function environment(root: string, port: number, password: string) {
  const home = join(root, "home")
  return {
    PATH: "/usr/bin:/bin", HOME: home, TMPDIR: root, WORKSPACE: "/workspace",
    XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_PORT: String(port), OPENCODE_PASSWORD: password, OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  }
}

type Runtime = {
  client: OpenCodeClient
  location: { directory: string }
  baseUrl: string
  headers: { authorization: string }
  options(): { signal: AbortSignal }
}

async function until<T>(what: string, read: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const end = performance.now() + ms
  while (performance.now() < end) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(100)
  }
  throw new Error("Timed out waiting for " + what)
}

async function shutdown(child: Bun.Subprocess, signal: "SIGKILL" | "SIGTERM") {
  assert(child.exitCode === null && child.signalCode === null, "Fixture child exited early")
  child.kill(signal)
  const force = setTimeout(() => child.kill("SIGKILL"), 3000)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const code = await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Fixture child did not exit")), 8000) }),
    ])
    if (signal === "SIGKILL") assert.equal(child.signalCode, "SIGKILL")
    else assert.equal(code, 0)
  } finally {
    clearTimeout(force)
    clearTimeout(timer)
  }
}

async function boot<T>(root: string, deadline: AbortSignal, signal: "SIGKILL" | "SIGTERM", run: (server: Runtime) => Promise<T>) {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = probe.port
  await probe.stop(true)
  assert(port)
  const password = crypto.randomUUID()
  const baseUrl = "http://127.0.0.1:" + port
  const headers = { authorization: "Basic " + btoa("opencode:" + password) }
  const client = OpenCode.make({ baseUrl, headers })
  const location = { directory: join(root, "workspace") }
  const options = () => ({ signal: AbortSignal.any([deadline, AbortSignal.timeout(5000)]) })
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "..", "server.ts")], {
    cwd: location.directory, env: environment(root, port, password), stdout: "ignore", stderr: "ignore",
  })
  let completed = false
  try {
    await until("synthetic model", async () => {
      assert(child.exitCode === null && child.signalCode === null, "Fixture startup failed")
      deadline.throwIfAborted()
      const models = await client.model.list({ location }, options()).catch(() => undefined)
      return models?.data.find(item => item.providerID === model.providerID && item.id === model.id)
    }, 25_000)
    const result = await run({ client, location, baseUrl, headers, options })
    completed = true
    return result
  } finally {
    await shutdown(child, completed ? signal : "SIGTERM")
  }
}

async function history({ client, options }: Runtime, sessionID: string) {
  const validator = new DurableLogValidator(sessionID)
  const rows: DurableLogEvent[] = []
  for await (const item of client.experimental.session.log({ sessionID, after: 0, follow: false }, options())) {
    const event = validator.push(item)
    if (event) rows.push(event)
    assert(rows.length <= 32, "Unbounded fixture history")
  }
  const summary = validator.finish()
  assert.equal(summary.watermark, rows.length)
  assert.equal(summary.terminalSeq, 0)
  return rows
}

type Wait = { id: string; session_id: string; source_message_id: string; source_call_id: string }

function checkDispatch(rows: DurableLogEvent[], inboxID: string, wait: Wait) {
  const one = (type: string) => {
    const matching = rows.filter(row => row.type === type)
    assert.equal(matching.length, 1, type)
    assert(matching[0], type)
    return matching[0]
  }
  const queued = one("session.inbox.enqueued")
  const start = one("session.execution.started")
  const delivered = one("session.inbox.delivered")
  const step = one("session.step.started")
  const call = one("session.tool.called")
  assert(queued.seq < start.seq && start.seq < delivered.seq && delivered.seq < step.seq && step.seq < call.seq)
  assert.equal(queued.data.inboxID, inboxID)
  assert.equal(delivered.data.inboxID, inboxID)
  assert.equal(step.data.assistantMessageID, wait.source_message_id)
  assert.equal(call.data.assistantMessageID, wait.source_message_id)
  assert.equal(call.data.id, wait.source_call_id)
  assert(isDeepStrictEqual(call.data.input, { path: "/etc/hostname" }), "Expected the synthetic read target")
  assert(!rows.some(row => ["session.tool.success", "session.tool.failed", "session.step.ended"].includes(row.type)))
}

async function ask(server: Runtime, inboxID: string) {
  const { client, location, options } = server
  const { id: sessionID } = await client.session.create({ location, title: inboxID, model }, options())
  const ack = await client.session.prompt({ sessionID, id: inboxID, text: G1C_PROMPT_QUESTION, delivery: "queue" }, options())
  assert.equal(ack.id, inboxID)
  assert.equal(ack.sessionID, sessionID)
  const listed = await until("live read permission", async () => (await client.permission.list({ sessionID }, options()))[0])
  const request = await client.permission.get({ sessionID, requestID: listed.id }, options())
  assert.equal(request.id, listed.id)
  assert.equal(request.sessionID, sessionID)
  assert.equal(request.action, "read")
  assert(request.source?.type === "tool" && request.source.id && request.source.messageID)
  const wait = { id: request.id, session_id: sessionID, source_message_id: request.source.messageID, source_call_id: request.source.id }
  const rows = await until("durable tool dispatch", async () => {
    const snapshot = await history(server, sessionID)
    return snapshot.at(-1)?.type === "session.step.streamed" ? snapshot : undefined
  })
  checkDispatch(rows, inboxID, wait)
  await stillPending(server, wait)
  return { wait, rows, inboxID }
}

async function stillPending({ client, options }: Runtime, wait: Wait) {
  const pending = await client.permission.list({ sessionID: wait.session_id }, options())
  assert.deepEqual(pending.map(row => row.id), [wait.id])
  assert(pending[0])
  assert.equal(pending[0].source?.messageID, wait.source_message_id)
  assert.equal(pending[0].source?.id, wait.source_call_id)
}

async function expectApprovalRefused(server: Runtime, sessionID: string, requestID: string) {
  const path = "/api/session/" + encodeURIComponent(sessionID) + "/permission/" + encodeURIComponent(requestID)
  const response = await fetch(server.baseUrl + path + "/reply", {
    ...server.options(), redirect: "error", headers: { ...server.headers, "content-type": "application/json" },
    method: "POST", body: JSON.stringify({ decision: "once" }),
  })
  assert.equal(response.status, 404)
  const error: unknown = await response.json()
  assert(isPermissionNotFoundError(error) && error.requestID === requestID, "Expected a request-specific missing permission")
}

type Dispatch = Awaited<ReturnType<typeof ask>>

async function parked(server: Runtime, original: Dispatch) {
  const { wait, rows, inboxID } = original
  const sessionID = wait.session_id
  assert(isDeepStrictEqual(await history(server, sessionID), rows), "Original dispatch history changed")
  const context = await server.client.session.context({ sessionID }, server.options())
  assert.equal(context.length, 2)
  const [user, assistant] = context
  assert(user && assistant)
  assert(user.type === "user" && user.id === inboxID)
  assert(assistant.type === "assistant" && assistant.id === wait.source_message_id)
  assert(!assistant.content.some(part => part.type === "text" && part.text.length > 0))
  assert(!assistant.content.some(part => part.type === "tool" && part.state.status === "completed"))
}

// The pinned public API has no durable wait cursor. Inspect only the stopped child's default file.
function journal(root: string) {
  const db = new Database(join(root, "home", "data", "opencode", "opencode.db"), { readonly: true, create: false })
  try {
    return db.query<Wait & { kind: string; state: string; time_created: number }, []>(
      "SELECT id, kind, session_id, source_message_id, source_call_id, state, time_created FROM interaction_wait LIMIT 3",
    ).all()
  } finally {
    db.close()
  }
}

test("a killed permission wait stays interrupted without replay or authority over a successor", async () => {
  const root = await mkdtemp(join(tmpdir(), "g1c-permission-restart-"))
  const deadline = AbortSignal.timeout(70_000)
  try {
    await mkdir(join(root, "workspace"), { mode: 0o700 })
    const original = await boot(root, deadline, "SIGKILL", server => ask(server, "msg_fixture439original"))
    const initial = journal(root)
    assert.equal(initial.length, 1)
    const first = initial[0]
    assert(first)
    assert.deepEqual(first, { ...original.wait, kind: "permission", state: "pending", time_created: first.time_created })
    assert(Number.isSafeInteger(first.time_created) && first.time_created > 0)

    const successor = await boot(root, deadline, "SIGTERM", async server => {
      await parked(server, original)
      await expectApprovalRefused(server, first.session_id, first.id)
      const { wait } = await ask(server, "msg_fixture439successor")
      assert(wait.session_id !== first.session_id && wait.id !== first.id && wait.source_message_id !== first.source_message_id)
      await expectApprovalRefused(server, first.session_id, wait.id)
      await stillPending(server, wait)
      const sessionID = wait.session_id
      await server.client.permission.reply({ sessionID, requestID: wait.id, decision: "reject" }, server.options())
      assert.deepEqual(await server.client.permission.list({ sessionID }, server.options()), [])
      await parked(server, original)
      return wait
    })
    const final = journal(root)
    assert.equal(final.length, 2)
    assert.deepEqual(final.find(row => row.id === first.id), { ...first, state: "interrupted" })
    const second = final.find(row => row.id === successor.id)
    assert(second)
    assert.deepEqual(second, { ...successor, kind: "permission", state: "rejected", time_created: second.time_created })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)
