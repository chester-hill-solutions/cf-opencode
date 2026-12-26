import { OpenCode } from "@opencode/client"
import { describe, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const runtime = join(import.meta.dir, "..")
const fixture = import.meta.dir

type Row = {
  type?: string
  time?: { completed?: number }
  finish?: string
  content?: Array<{ type?: string; text?: string }>
}

async function loopbackPort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = probe.port
  await probe.stop(true)
  if (!port) throw new Error("Missing fixture port")
  return port
}

async function waitUntil(child: Bun.Subprocess, ready: () => Promise<boolean>, what: string) {
  const until = Date.now() + 25_000
  while (child.exitCode === null && Date.now() < until) {
    try { if (await ready()) return } catch { /* retry */ }
    await Bun.sleep(100)
  }
  throw new Error("Timed out waiting for " + what)
}

function finishedReply(rows: Row[]): string | undefined {
  const assistant = [...rows].reverse().find(row => row.type === "assistant")
  if (!assistant || !assistant.time?.completed) return undefined
  return (assistant.content ?? []).flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("")
}

describe("G1-C deterministic streaming fixture", () => {
  test("completes, pauses for permission once, and records a user interruption", async () => {
    const root = await mkdtemp(join(tmpdir(), "g1c-fixture-"))
    const home = join(root, "home"), workspace = join(root, "workspace")
    await mkdir(workspace, { recursive: true })
    const port = await loopbackPort()
    const password = crypto.randomUUID()
    const config = {
      compaction: { background: false }, agents: { title: { disabled: true } },
      model: "g1c-fixture/fixture", plugins: [fixture],
      permissions: [{ action: "read", resource: "*", effect: "ask" }],
    }
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(runtime, "server.ts")], {
      cwd: workspace, stdout: "ignore", stderr: "ignore",
      env: {
        PATH: "/usr/bin:/bin", HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
        XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), TMPDIR: root, OPENCODE_PORT: String(port),
        OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config), WORKSPACE: "/workspace", OPENCODE_PASSWORD: password,
      },
    })
    try {
      const client = OpenCode.make({ baseUrl: "http://127.0.0.1:" + port, headers: { authorization: "Basic " + btoa("opencode:" + password) } })
      const location = { directory: workspace }
      await waitUntil(child, () => client.session.list().then(() => true, () => false), "server")
      await waitUntil(child, async () => (await client.model.list({ location })).data
        .some(model => model.providerID === "g1c-fixture" && model.id === "fixture"), "fixture model")
      const model = { providerID: "g1c-fixture", id: "fixture" }
      const create = (title: string) => client.session.create({ location, title, model })
      const history = async (id: string) => await client.session.context({ sessionID: id }) as Row[]

      const complete = await create("complete")
      await client.session.prompt({ sessionID: complete.id, text: "G1C_COMPLETE" })
      await waitUntil(child, async () => finishedReply(await history(complete.id))?.includes("synthetic complete") === true, "complete turn")

      const question = await create("question")
      await client.session.prompt({ sessionID: question.id, text: "G1C_QUESTION" })
      await waitUntil(child, async () => (await client.permission.list({ sessionID: question.id })).length === 1, "permission")
      const [permission] = await client.permission.list({ sessionID: question.id })
      if (!permission) throw new Error("Missing permission")
      await client.permission.reply({ sessionID: question.id, requestID: permission.id, decision: "once" })
      await waitUntil(child, async () => finishedReply(await history(question.id))?.includes("synthetic question answered") === true, "question continuation")

      const hold = await create("hold")
      await client.session.prompt({ sessionID: hold.id, text: "G1C_HOLD" })
      await Bun.sleep(500)
      await client.session.interrupt({ sessionID: hold.id, resume: false }, { signal: AbortSignal.timeout(15_000) })
      await waitUntil(child, async () => {
        const log: unknown[] = []
        for await (const item of client.experimental.session.log({ sessionID: hold.id, after: 0, follow: false })) log.push(item)
        return JSON.stringify(log).includes("session.execution.interrupted")
      }, "user interruption")
    } finally {
      child.kill()
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000)
      await child.exited
      clearTimeout(kill)
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)
})
