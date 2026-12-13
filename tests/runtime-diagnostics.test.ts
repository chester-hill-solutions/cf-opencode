import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openCodeRunning, stopChild } from "../control-lifecycle"
import { waitFor } from "../control-server"

const entrypoint = join(import.meta.dir, "../runtime/opencode/server.ts")
const marker = "private-" + crypto.randomUUID()
const bin = [process.execPath, "--no-env-file", "--no-install"]
const password = "synthetic-" + crypto.randomUUID()

function fixture() {
  const home = mkdtempSync(join(tmpdir(), marker))
  const root = join(home, "workspace")
  mkdirSync(root)
  const env = {
    PATH: "/usr/bin:/bin:/usr/local/bin", HOME: home, TMPDIR: join(home, "tmp"),
    XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_FFF: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_PASSWORD: password,
  }
  return { root, env, cleanup: () => rmSync(home, { force: true, recursive: true }) }
}

function capture(child: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
}

test("startup file errors do not print filenames or a stack", async () => {
  const { root, env, cleanup } = fixture()
  try {
    writeFileSync(env.XDG_DATA_HOME, marker)
    const [code, out, err] = await capture(Bun.spawn([...bin, entrypoint], {
      cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    }))
    expect(out).toBe("")
    expect(err.includes(marker)).toBe(false)
    expect(err).toBe("OpenCode startup failed (paths)\n")
    expect(code).toBe(72)
  } finally { cleanup() }
})

test("malformed runtime configuration reports its phase without the config or credential", async () => {
  const { root, env, cleanup } = fixture()
  try {
    const [code, out, err] = await capture(Bun.spawn([...bin, entrypoint], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...env, WORKSPACE: "/workspace", OPENCODE_PORT: "4000",
        OPENCODE_CONFIG_CONTENT: marker + password },
    }))
    expect((out + err).includes(marker)).toBe(false)
    expect((out + err).includes(password)).toBe(false)
    expect(out).toBe("")
    expect(err).toBe("OpenCode startup failed (configuration)\n")
    expect(code).toBe(78)
  } finally { cleanup() }
}, 20_000)

test("pinned runtime keeps readiness but omits failed request paths", async () => {
  const { root, env, cleanup } = fixture()
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = listener.port
  listener.stop(true)
  const url = "http://127.0.0.1:" + port
  const headers = { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") }
  const child = Bun.spawn([...bin, entrypoint], {
    cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...env, OPENCODE_PORT: String(port) },
  })
  const captured = capture(child)
  try {
    await waitFor(url + "/api/info", 100, headers)
    const res = await fetch(url + "/api/missing/" + marker, {
      method: "POST", headers, body: JSON.stringify({ tool: marker, transcript: marker, credential: password }),
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
    await res.body?.cancel()
    await stopChild(child, "OpenCode")
    const [code, out, err] = await captured
    expect(code).toBe(0)
    expect(out).toContain("OpenCode server ready")
    expect((out + err).includes(marker)).toBe(false)
    expect((out + err).includes(password)).toBe(false)
    expect(readdirSync(join(env.XDG_DATA_HOME, "opencode/log"))).toEqual([])
  } finally {
    await stopChild(child, "OpenCode")
    cleanup()
  }
}, 30_000)

test("standalone vault failure omits the missing key path on stderr", async () => {
  const { root, env, cleanup } = fixture()
  try {
    const plugin = join(import.meta.dir, "../runtime/opencode/secret-request/server.ts")
    const run = 'const {default: plugin} = await import(process.env.PLUGIN); await plugin.setup({})'
    const [code, out, err] = await capture(Bun.spawn([...bin, "-e", run], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...env, SECRET_INTAKE: "1", VAULT_MASTER_KEY_FILE: join(root, marker), PLUGIN: plugin },
    }))
    expect(code).toBe(0)
    expect(out).toBe("")
    expect(err).toBe("secret intake disabled: vault unavailable\n")
  } finally { cleanup() }
})

test("the supervisor discards raw stdout and stderr and logs only typed exit and launch failures", async () => {
  const { root, env, cleanup } = fixture()
  try {
    // Capture the actual supervisor descriptors in a separate process so an
    // inherited child stream would be observed even without console.log.
    const supervisor = `
      const { launchOpenCode } = await import(process.env.LIFECYCLE)
      const { waitFor } = await import(process.env.CONTROL)
      const child = launchOpenCode([process.execPath, "-e", process.env.NOISY], process.cwd(), process.env)
      if (await child.exited !== 17) throw new Error("wrong status")
      try {
        await waitFor("http://127.0.0.1:1/", 1, {}, child)
        throw new Error("accepted dead process")
      } catch (err) {
        if (err.message !== "OpenCode exited during readiness") throw new Error("no early exit")
      }
      try {
        launchOpenCode([process.cwd() + "/missing"], process.cwd(), process.env)
        throw new Error("ignored failed spawn")
      } catch (err) {
        if (err.message !== "OpenCode launch failed") throw new Error("unexpected spawn failure")
      }
    `
    const noisy = `
      const { writeSync } = require("node:fs")
      const payload = JSON.stringify({ tool: process.env.MARKER, transcript: process.env.MARKER,
        credential: process.env.OPENCODE_PASSWORD, file: process.cwd() })
      for (const fd of [1, 2]) writeSync(fd, payload.repeat(1024))
      process.exit(17)
    `
    const [code, out, err] = await capture(Bun.spawn([...bin, "-e", supervisor], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...env, MARKER: marker, NOISY: noisy,
        LIFECYCLE: join(import.meta.dir, "../control-lifecycle.ts"), CONTROL: join(import.meta.dir, "../control-server.ts") },
    }))
    expect(code).toBe(0)
    expect((out + err).includes(marker)).toBe(false)
    expect((out + err).includes(password)).toBe(false)
    expect(err).toBe("")
    // Bun may schedule the exit callback after child.exited resolves.
    const events = out.trim().split("\n").map(line => JSON.parse(line))
    expect(events.sort((a, b) => a.event.localeCompare(b.event))).toEqual([
      { at: expect.any(String), event: "opencode.exit", reasonCode: "exit", code: 17, durationMs: expect.any(Number) },
      { at: expect.any(String), event: "opencode.failed", stage: "spawn", reasonCode: "launch_failed" },
    ])
  } finally { cleanup() }
})

test("a signal exit cannot be reused for readiness or reported as running", async () => {
  const child = Bun.spawn([...bin, "-e", 'process.kill(process.pid, "SIGKILL")'], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  })
  await child.exited
  expect(child.signalCode).toBeTruthy()
  expect(openCodeRunning(child)).toBe(false)
  await expect(waitFor("http://127.0.0.1:1/", 1, {}, child)).rejects.toThrow("OpenCode exited during readiness")
})
