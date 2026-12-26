import { OpenCode, type OpenCodeClient } from "@opencode/client"
import assert from "node:assert/strict"
import { join } from "node:path"
import { DurableLogValidator, type DurableLogEvent } from "../../../src/durable-event-contract.ts"
import { G1C_SYNTHETIC_MODEL_ID, G1C_SYNTHETIC_PROVIDER_ID } from "../../../src/g1c-synthetic.ts"

export const model = { providerID: G1C_SYNTHETIC_PROVIDER_ID, id: G1C_SYNTHETIC_MODEL_ID }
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

export type Runtime = {
  client: OpenCodeClient
  location: { directory: string }
  baseUrl: string
  headers: { authorization: string }
  options(): { signal: AbortSignal }
}

export function until<T>(what: string, read: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const end = performance.now() + ms
  async function poll(): Promise<T> {
    if (performance.now() >= end) throw new Error("Timed out waiting for " + what)
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(100)
    return poll()
  }
  return poll()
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

export async function boot<T>(root: string, deadline: AbortSignal, signal: "SIGKILL" | "SIGTERM", run: (server: Runtime) => Promise<T>) {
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

async function validatedHistory({ client, options }: Runtime, sessionID: string) {
  const validator = new DurableLogValidator(sessionID)
  const rows: DurableLogEvent[] = []
  for await (const item of client.experimental.session.log({ sessionID, after: 0, follow: false }, options())) {
    const event = validator.push(item)
    if (event) rows.push(event)
    assert(rows.length <= 32, "Unbounded fixture history")
  }
  const summary = validator.finish()
  assert.equal(summary.watermark, rows.length)
  return { rows, summary }
}

export async function history(server: Runtime, sessionID: string) {
  const { rows, summary } = await validatedHistory(server, sessionID)
  assert.equal(summary.terminalSeq, 0)
  return rows
}

export function answeredHistory(server: Runtime, sessionID: string) {
  return until("answered form completion", async () => {
    const { rows, summary } = await validatedHistory(server, sessionID)
    if (summary.terminalSeq === 0) return undefined
    const terminals = rows.filter(row => row.type === "session.execution.succeeded" ||
      row.type === "session.execution.failed" || row.type === "session.execution.interrupted")
    assert.equal(terminals.length, 1)
    const [terminal] = terminals
    assert(terminal)
    assert.equal(terminal.type, "session.execution.succeeded")
    assert.equal(terminal.seq, summary.terminalSeq)
    return rows
  })
}
