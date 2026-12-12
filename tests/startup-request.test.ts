import { OpenCode } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNTING_POLICY_CONFIG } from "../src/accounting-policy"
import { buildPermissionRules } from "../src/permissions"
import { defaultSettings } from "../src/settings"
import { StartupContext } from "../src/conversation/startup-context"

const runtime = join(import.meta.dir, "../runtime/opencode")
const fixture = join(runtime, "startup/fixture")
const scoped = { ABOITEAU_ORIGIN: "https://example.invalid", ABOITEAU_CONVERSATION: "synthetic", ABOITEAU_TOOL_TOKEN: "fake-private-token",
  HARNESS_FEEDBACK_ORIGIN: "https://example.invalid", HARNESS_FEEDBACK_REPORT_TOKEN: "f".repeat(32) }
const tools = ["edit", "execute", "glob", "grep", "question", "read", "shell", "skill", "subagent", "webfetch", "websearch", "write"]
const extra = ["aboiteau_capabilities", "commit_workspace", "post_code_chat", "publish_issue_triage", "publish_workspace",
  "report_harness_feedback", "request_credential", "use_credential"]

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
  const config = { ...ACCOUNTING_POLICY_CONFIG, model: "local-startup/synthetic", plugins: [fixture],
    permissions: buildPermissionRules(defaultSettings({}).permissions, workspace, home) }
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

function profileMetadata(sessionID: string) {
  const startup = new StartupContext()
  const policy = defaultSettings({})
  policy.internet = { mode: "filtered", hosts: ["private.example.org"] }
  startup.observe("tenant:test:agent:fixture:work", policy,
    { sessionID, seen: [], pending: {}, budgetReservation: { dispatched: true, reservationID: "operation" } }, true)
  return startup.metadata(sessionID, "operation", "automation")
}

async function firstRequest(root: string, profile: Record<string, string>) {
  const location = { directory: join(root, "workspace") }
  await mkdir(location.directory)
  const port = await loopbackPort()
  const password = crypto.randomUUID()
  const child = launch(root, port, password, profile)
  try {
    const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: "Basic " + btoa("opencode:" + password) } })
    await waitUntil(child, () => client.session.list().then(() => true, () => false), "server")
    await waitUntil(child, async () => (await client.model.list({ location })).data.some(x => x.providerID === "local-startup"), "model")
    const session = await client.session.create({ location, title: "Startup test", model: { providerID: "local-startup", id: "synthetic" } })
    await client.session.prompt({ sessionID: session.id, text: "Check the repository.", metadata: profileMetadata(session.id) })
    const report = join(root, "report")
    await waitUntil(child, () => Bun.file(report).exists(), "first model request")
    const data = await Bun.file(report).json() as { names: string[]; system: string; bytes: number }
    expect(data.system).not.toContain(password)
    return data
  } finally {
    child.kill()
    const kill = setTimeout(() => child.kill("SIGKILL"), 3000)
    await child.exited
    clearTimeout(kill)
  }
}

describe("first request at the pinned runtime's synthetic streaming provider", () => {
  for (const { name, profile, expected } of [
    { name: "ordinary", profile: {}, expected: tools },
    { name: "scoped", profile: scoped, expected: [...tools, ...extra].sort() },
    { name: "experimental full Code Mode", profile: { OPENCODE_FLAGS: "full_codemode" }, expected: ["execute", "question", "skill", "subagent"] },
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
