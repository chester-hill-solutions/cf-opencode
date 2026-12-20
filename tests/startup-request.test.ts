import { OpenCode } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNTING_POLICY_CONFIG } from "../src/accounting-policy"
import { buildPermissionRules } from "../src/permissions"
import { isSettled, latestAssistantReply, type MessageInfo } from "../src/messages"
import { defaultSettings } from "../src/settings"
import { prepareExecutionContext, observeExecutionContext } from "../integrations/harness/objective-context"
import { contextInput } from "./objective-fixture"
import { StartupContext, type StartupSource } from "../src/conversation/startup-context"

const runtime = join(import.meta.dir, "../runtime/opencode")
const fixture = join(runtime, "startup/fixture")
const scoped = { ABOITEAU_ORIGIN: "https://example.invalid", ABOITEAU_CONVERSATION: "synthetic", ABOITEAU_TOOL_TOKEN: "fake-private-token",
  HARNESS_FEEDBACK_ORIGIN: "https://example.invalid", HARNESS_FEEDBACK_REPORT_TOKEN: "f".repeat(32) }
const tools = ["edit", "execute", "glob", "grep", "question", "read", "shell", "skill", "webfetch", "websearch", "write"]
const extra = ["aboiteau_capabilities", "commit_workspace", "post_code_chat", "publish_issue_triage",
  "report_harness_feedback", "request_credential", "request_turn_extension", "use_credential"]

async function loopbackPort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = probe.port
  await probe.stop(true)
  if (!port) throw new Error("Missing fixture port")
  return port
}

function launch(root: string, port: number, password: string, profile: Record<string, string>) {
  const home = join(root, "home")
  const workspace = join(root, "workspace")
  const config = { ...ACCOUNTING_POLICY_CONFIG, model: "local-startup/" + (profile.STARTUP_MODEL ?? "synthetic"), plugins: [fixture],
    permissions: buildPermissionRules(defaultSettings({}).permissions, workspace, home) }
  if (profile.STARTUP_OBJECTIVE) config.permissions.push({ action: "read", resource: "contract.json", effect: "ask" })
  return Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(runtime, "server.ts")], {
    cwd: workspace, stdout: "ignore", stderr: "ignore",
    env: {
      PATH: "/usr/bin:/bin", HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), TMPDIR: root, OPENCODE_PORT: String(port),
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      WORKSPACE: "/workspace", STARTUP_REPORT: join(root, "report"), OPENCODE_PASSWORD: password, ...profile,
    },
  })
}

async function waitUntil(child: Bun.Subprocess, ready: () => Promise<boolean>, what: string) {
  const until = Date.now() + 25_000
  while (child.exitCode === null && Date.now() < until) {
    if (await ready()) return
    await Bun.sleep(100)
  }
  throw new Error(`Pinned OpenCode failed while waiting for ${what}. Exit status ${child.exitCode}`)
}

function profileMetadata(sessionID: string, source: StartupSource = "automation") {
  const startup = new StartupContext()
  const policy = defaultSettings({})
  policy.internet = { mode: "filtered", hosts: ["private.example.org"] }
  startup.observe("tenant:test:agent:fixture:work", policy,
    { sessionID, seen: [], pending: {}, budgetReservation: { dispatched: true, reservationID: "operation" } }, true)
  return startup.metadata(sessionID, "operation", source)
}

interface Session {
  sessionID: string
  connect(): ReturnType<typeof OpenCode.make>
  child: Bun.Subprocess
  password: string
}

async function withSession<T>(root: string, profile: Record<string, string>, run: (session: Session) => Promise<T>, restored?: string) {
  const location = { directory: join(root, "workspace") }
  await mkdir(location.directory, { recursive: true })
  const port = await loopbackPort()
  const password = crypto.randomUUID()
  const child = launch(root, port, password, profile)
  try {
    const connect = () => OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: "Basic " + btoa("opencode:" + password) } })
    const client = connect()
    await waitUntil(child, () => client.session.list().then(() => true, () => false), "server")
    await waitUntil(child, async () => (await client.model.list({ location })).data.some(x => x.providerID === "local-startup"), "model")
    const model = { providerID: "local-startup", id: profile.STARTUP_MODEL ?? "synthetic" }
    const sessionID = restored ?? (await client.session.create({ location, title: "Startup test", model })).id
    return await run({ sessionID, connect, child, password })
  } finally {
    child.kill()
    const kill = setTimeout(() => child.kill("SIGKILL"), 3000)
    await child.exited
    clearTimeout(kill)
  }
}

function firstRequest(root: string, profile: Record<string, string>, source?: StartupSource) {
  return withSession(root, profile, async ({ connect, sessionID, child, password }) => {
    await connect().session.prompt({ sessionID, text: "Check the repository.", metadata: profileMetadata(sessionID, source) })
    const report = join(root, "report")
    await waitUntil(child, () => Bun.file(report).exists(), "first model request")
    const data = await Bun.file(report).json() as { names: string[]; system: string; bytes: number }
    expect(data.system).not.toContain(password)
    return data
  })
}

describe("first request at the pinned runtime's synthetic streaming provider", () => {
  for (const { name, profile, expected } of [
    { name: "ordinary", profile: {}, expected: tools },
    { name: "scoped", profile: scoped, expected: [...tools, ...extra].sort() },
    { name: "experimental full Code Mode", profile: { OPENCODE_FLAGS: "full_codemode" }, expected: ["cancel", "execute", "question", "skill"] },
  ]) {
    test(name, async () => {
      const root = await mkdtemp(join(tmpdir(), "startup-"))
      try {
        const { names, bytes, system } = await firstRequest(root, profile)
        expect(names).toEqual(expected)
        expect(bytes).toBeGreaterThan(0)
        expect(system).toContain("# Code Mode")
        expect(system.match(/## Aboiteau workspace/g)).toHaveLength(1)
        expect(system).toContain("Automated run.")
        expect(system).toContain("Complete this assignment yourself.")
        expect(system).toContain("Internet was Filtered")
        expect(system.includes("Scoped tools offered")).toBe(name === "scoped")
        for (const sensitive of [scoped.ABOITEAU_TOOL_TOKEN, scoped.HARNESS_FEEDBACK_REPORT_TOKEN, "private.example.org"]) {
          expect(system).not.toContain(sensitive)
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 90_000)
  }
})

test("one consumer prompt carries the same scoped evidence through a permission pause and reconnect", async () => {
  const root = await mkdtemp(join(tmpdir(), "objective-startup-"))
  try {
    await withSession(root, { STARTUP_OBJECTIVE: "1" }, async ({ connect, sessionID, child }) => {
      const input = await contextInput()
      const context = await prepareExecutionContext(input)
      await Bun.write(join(root, "workspace", "contract.json"), '{"unit":"cent","scale":100}\n')
      const text = "Check the consumer.\n" + context.text
      await connect().session.prompt({ sessionID, text })
      const second = connect()
      const requests = () => second.permission.list({ sessionID })
      await waitUntil(child, async () => {
        if (await Bun.file(join(root, "report.2")).exists()) throw new Error("Unexpected provider continuation")
        return (await requests()).length === 1
      }, "read approval")
      const [read] = await requests()
      expect(read?.resources).toEqual(["contract.json"])
      if (!read || read.sessionID !== sessionID || read.action !== "read") throw new Error("Missing scoped read.")
      const report = async (step: number) => {
        const path = join(root, "report." + step)
        await waitUntil(child, () => Bun.file(path).exists(), "provider request " + step)
        const observation = await Bun.file(path).json() as { user: string; system: string; toolsSeen: number }
        expect(observation.toolsSeen).toBe(step - 1)
        expect(observation.system).not.toContain(input.delivery.text)
        expect(observation.system).not.toContain(input.contractSHA256)
        expect(observation.user).toContain(input.contractSHA256)
        expect(observation.user).toContain("consumer output unchecked")
        expect(observation.user).toContain(input.delivery.text)
        return observeExecutionContext(context, observation.user)
      }
      const first = await report(1)
      expect(first.inclusion).toBe("observed")
      expect(await Bun.file(join(root, "report.2")).exists()).toBe(false)
      await second.permission.reply({ sessionID, requestID: read.id, decision: "once" })
      expect(await report(2)).toEqual(first)
      const history = () => second.session.context({ sessionID }) as Promise<MessageInfo[]>
      await waitUntil(child, async () => isSettled(await history()), "completed reply")
      const messages = await history()
      expect(messages.filter(row => row.type === "user")).toHaveLength(1)
      expect(latestAssistantReply(messages)).toBe("done")
      expect(await Bun.file(join(root, "report.3")).exists()).toBe(false)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

test("Muse and Trinity keep their other instructions without recommending delegation", async () => {
  for (const [model, retained] of [["muse", "# Behavior - Truthfulness"], ["trinity", "# Tool usage policy"]] as const) {
    const root = await mkdtemp(join(tmpdir(), "startup-model-"))
    try {
      const { system, names } = await firstRequest(root, { STARTUP_MODEL: model }, "http")
      expect(system).toContain(retained)
      expect(system).toContain("Work or API request.")
      expect(system).not.toMatch(/proactively use|launch subagents|prefer to use the subagent|Tool Use - .subagent./)
      expect(names).toEqual(tools)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}, 90_000)

async function complete(session: Session, text: string, source: StartupSource) {
  const { connect, child, sessionID } = session
  const client = connect()
  const history = () => client.session.context({ sessionID }) as Promise<MessageInfo[]>
  const previous = (await history()).length
  await client.session.prompt({ sessionID, text, metadata: profileMetadata(sessionID, source) })
  await waitUntil(child, async () => {
    const messages = await history()
    return messages.length > previous && isSettled(messages) && latestAssistantReply(messages) === "done"
  }, "completion")
  expect((await client.session.list({ parentID: sessionID })).data).toEqual([])
  expect(await client.permission.list({ sessionID })).toEqual([])
  return client
}

test("no child from a direct call or native timer, including after restoring permissive project settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "startup-solo-"))
  try {
    const profile = { STARTUP_MODEL: "muse", STARTUP_DELEGATION: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "0" }
    const prior = await withSession(root, profile, async session => {
      const client = await complete(session, "Check this project.", "http")
      const report = await Bun.file(join(root, "report.2")).json() as { results: unknown }
      expect(JSON.stringify(report.results)).toContain("subagent")
      const timer = await client.experimental.automation.create({
        sessionID: session.sessionID, name: "single", trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Check" },
      })
      return { timer, sessionID: session.sessionID }
    })
    await Bun.write(join(root, "workspace", "opencode.json"), JSON.stringify({
      experimental: { subagent_depth: 4 }, permissions: [{ action: "subagent", resource: "*", effect: "allow" }],
    }))
    await withSession(root, { ...profile, OPENCODE_FLAGS: "full_codemode" }, async session => {
      const client = await complete(session, "Check the restore.", "retry")
      const sessionID = session.sessionID
      await expect(client.experimental.automation.create({
        sessionID, name: "child", trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Check", to: { subagent: "general" } },
      })).rejects.toThrow(/depth limit reached \(0\)/i)
      expect(await client.experimental.automation.list({ sessionID })).toEqual([prior.timer])
      const timer = await client.experimental.automation.create({
        sessionID, name: "send", trigger: { type: "at", at: "in 2 seconds" },
        action: { type: "code", code: 'return { send: { prompt: "Check", to: { subagent: "general" } } }' },
      })
      const get = () => client.experimental.automation.get({ automationID: timer.id })
      await waitUntil(session.child, async () => Boolean((await get()).lastOutcome), "native Code Mode timer")
      expect(await get()).toMatchObject({ status: "paused", lastOutcome: "failed", lastOutput: "Subagent depth limit reached (0)" })
      expect((await client.session.list({ parentID: sessionID })).data).toEqual([])
    }, prior.sessionID)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

test("Code Mode can schedule its own timer but cannot send prompts to another live session", async () => {
  const root = await mkdtemp(join(tmpdir(), "startup-timer-"))
  try {
    await withSession(root, { STARTUP_SCHEDULE: "1", OPENCODE_FLAGS: "full_codemode" }, async session => {
      const other = await session.connect().session.create({ location: { directory: join(root, "workspace") } })
      const client = await complete(session, other.id, "webhook")
      const report = await Bun.file(join(root, "report.2")).text()
      expect(report).toContain("Schedule prompts only in this session")
      const timers = await client.experimental.automation.list({ sessionID: session.sessionID })
      expect(timers.map(timer => timer.name)).toEqual(["owner"])
      expect(timers[0]?.action).toMatchObject({ to: { session: session.sessionID } })
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)
