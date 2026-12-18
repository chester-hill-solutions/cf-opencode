import { strict as assert } from "node:assert"
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync,
} from "node:fs"
import { get, request as httpRequest, type IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { execute, fingerprint, verifyExecutable } from "../portability/offline"
import { fixtureConversationKey, fixtureEnvironment, writeFixtureProfile, type FixtureProfile } from "./fixture"
import { verifyBundle } from "./manifest"
import { currentIdentity, renderUnit, supervised, unitFindings } from "./service"

const executable = (base: string) => join(base, "bin/aboiteau")
const address = "127.0.0.1:8787"
const authority = { host: "127.0.0.1", port: 8787 }

interface Guards { offline: string; loopback: string }
interface Trial { root: string; state: string; stage: string; guards: Guards }

function health(headers: Record<string, string>) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = get("http://" + address + "/health", {
      agent: false, headers, signal: AbortSignal.timeout(2000),
    }, response => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", chunk => { body += chunk })
      response.on("error", reject)
      response.on("end", () => resolve({ status: response.statusCode, body }))
    })
    request.on("error", reject)
  })
}

interface Probe { status: number; contentType: string; response: IncomingMessage }

function send(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { method = "GET", headers = {}, body } = options
  return new Promise<Probe>((resolve, reject) => {
    const request = httpRequest({ ...authority, path, method, headers, agent: false }, response => {
      resolve({ status: response.statusCode ?? 0, contentType: String(response.headers["content-type"] ?? ""), response })
    })
    request.on("error", reject)
    request.setTimeout(3000, () => request.destroy(new Error("Probe timed out")))
    request.end(body)
  })
}

function collect(response: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    let body = ""
    response.setEncoding("utf8")
    response.on("data", chunk => { body += chunk })
    response.on("error", reject)
    response.on("end", () => resolve(body))
  })
}

function firstFrame(response: IncomingMessage, ms = 2000) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { response.destroy(); reject(new Error("No SSE frame within " + ms + "ms")) }, ms)
    response.once("data", (chunk: Buffer) => { clearTimeout(timer); resolve(chunk.toString("utf8")) })
    response.once("end", () => { clearTimeout(timer); reject(new Error("SSE ended before a frame")) })
    response.once("error", error => { clearTimeout(timer); reject(error) })
  })
}

interface LaunchOptions { binary: string; cwd: string; state: string; guard: string; home?: string; umask?: number }

function spawnService({ binary, cwd, home = cwd, state, guard, umask }: LaunchOptions) {
  const env = { HOME: home, TMPDIR: home, STATE_DIRECTORY: state, [fixtureEnvironment]: "1" }
  const previous = umask === undefined ? undefined : process.umask(umask)
  try {
    return Bun.spawn([guard, binary], { cwd, env, stdout: "pipe", stderr: "pipe" })
  } finally {
    if (previous !== undefined) process.umask(previous)
  }
}

type Child = ReturnType<typeof spawnService>

async function started(child: Child) {
  const chunk = await child.stdout.getReader().read()
  if (chunk.done) throw new Error("Service exited before listening: " + await failure(child))
  return JSON.parse(new TextDecoder().decode(chunk.value).split("\n")[0] ?? "") as Record<string, unknown>
}

async function failure(child: Child) {
  const reader = child.stderr.getReader()
  const timer = setTimeout(() => { void reader.cancel() }, 500)
  let text = ""
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done || text.length > 400) break
      text += new TextDecoder().decode(chunk.value)
    }
  } catch { /* timeout cancelled the reader */ } finally { clearTimeout(timer) }
  return text.trim().slice(0, 400) || "no stderr"
}

function launch(options: LaunchOptions) {
  const child = spawnService(options)
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000)
  return {
    child,
    cancel: () => clearTimeout(timer),
    started: () => started(child).finally(() => clearTimeout(timer)),
  }
}

async function race<T>(promise: Promise<T>, fallback: T, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms) }),
    ])
  } finally { clearTimeout(timer) }
}

async function terminate(child: Child, expected: number) {
  child.kill("SIGTERM")
  const code = await race<number | "timeout">(child.exited, "timeout", 8000)
  if (code === "timeout") {
    child.kill("SIGKILL")
    await child.exited
    throw new Error("Service did not stop within 8s")
  }
  assert.equal(code, expected)
}

async function portClosed() {
  try { await health({}) }
  catch { return }
  throw new Error("Listener still reachable after stop")
}

async function refusals(profile: FixtureProfile) {
  const path = "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  const reader = { authorization: "Bearer " + profile.readerToken }
  const developer = { authorization: "Bearer " + profile.developerToken, "content-type": "application/json" }
  for (const header of ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "origin", "host"]) {
    assert.equal((await health({ [header]: "untrusted.invalid" })).status, 403)
  }
  assert.deepEqual(await health({ origin: "http://" + address }), { status: 200, body: "ok" })
  const unauthorized = await send(path + "/events")
  assert.equal(unauthorized.status, 401)
  assert.ok(!unauthorized.contentType.includes("event-stream"), "Unauthenticated request opened a stream")
  assert.deepEqual(JSON.parse(await collect(unauthorized.response)), { error: "access denied" })
  const wrongBearer = await send(path + "/events", { headers: { authorization: "Bearer " + "x".repeat(43) } })
  assert.equal(wrongBearer.status, 401)
  assert.deepEqual(JSON.parse(await collect(wrongBearer.response)), { error: "access denied" })
  const writerOnly = await send(path + "/messages", {
    method: "POST", headers: { ...reader, "content-type": "application/json" },
    body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
  })
  assert.equal(writerOnly.status, 403)
  assert.deepEqual(JSON.parse(await collect(writerOnly.response)), { error: "access denied" })
  const unknown = await send("/api/conversations/" + encodeURIComponent("tenant:other:agent:default:portable:session") + "/events", { headers: reader })
  assert.equal(unknown.status, 404)
  await collect(unknown.response)
  return { path, reader, developer }
}

async function submit(path: string, developer: Record<string, string>) {
  const probe = await send(path + "/messages", {
    method: "POST", headers: developer,
    body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
  })
  assert.equal(probe.status, 200)
  const receipt = JSON.parse(await collect(probe.response)) as { ok: boolean; turn: { id: string; state: string } }
  assert.equal(receipt.ok, true)
  assert.equal(receipt.turn.state, "running")
  return receipt.turn.id
}

async function stream(path: string, reader: Record<string, string>) {
  const probe = await send(path + "/events", { headers: reader })
  assert.equal(probe.status, 200)
  assert.equal(probe.contentType, "text/event-stream")
  const frame = await firstFrame(probe.response)
  assert.match(frame, /: connected/)
  probe.response.destroy()
  await new Promise(resolve => setTimeout(resolve, 100))
}

async function retained(path: string, reader: Record<string, string>, turnID: string) {
  const probe = await send(path + "/turns/" + encodeURIComponent(turnID), { headers: reader })
  assert.equal(probe.status, 200)
  const body = JSON.parse(await collect(probe.response)) as { turn: { id: string; state: string } }
  assert.equal(body.turn.id, turnID)
  assert.equal(body.turn.state, "running")
}

async function loopback(trial: Trial, profile: FixtureProfile, service: boolean) {
  const { root, state, stage, guards } = trial
  const binary = executable(join(root, "current"))
  const database = join(state, "workspace-tools.sqlite")
  const inode = lstatSync(database).ino
  const first = launch({ binary, cwd: mkdtempSync(join(stage, "local-")), state, guard: guards.loopback })
  try {
    const startup = await first.started()
    assert.equal(startup.listening, address)
    assert.equal(startup.recovered, true)
    assert.equal(startup.fixture, true)
    const { path, reader, developer } = await refusals(profile)
    const turnID = await submit(path, developer)
    await stream(path, reader)
    await retained(path, reader, turnID)
    assert.deepEqual(await health({ origin: "http://" + address }), { status: 200, body: "ok" })
    await terminate(first.child, 0)
    await portClosed()
    const restarted = launch({ binary, cwd: mkdtempSync(join(stage, "local-")), state, guard: guards.loopback })
    try {
      const again = await restarted.started()
      assert.equal(again.recovered, true)
      assert.equal(again.fixture, true)
      await retained(path, reader, turnID)
      await stream(path, reader)
      assert.equal(lstatSync(database).ino, inode)
      await terminate(restarted.child, 0)
      await portClosed()
    } finally { restarted.child.kill("SIGKILL") }
    console.log(JSON.stringify({ listener: { bind: address, refusals: "403/401/404", sse: "connected", retained: turnID, restart: "state-preserved" } }))
    if (service) await lifecycle(trial, profile, turnID)
  } finally {
    first.child.kill("SIGKILL")
    await first.child.exited
  }
}

function command(args: string[]) {
  try {
    const result = Bun.spawnSync(args)
    return { status: result.exitCode, output: (result.stdout.toString() + result.stderr.toString()).trim().slice(0, 160) }
  } catch { return { status: null, output: "unavailable" } }
}

function systemdProbe() {
  const pid1 = existsSync("/run/systemd/system")
  return {
    pid1,
    systemctl: command(["systemctl", "--version"]).status === 0,
    userManager: pid1 ? command(["systemctl", "--user", "is-system-running"]) : { status: null, output: "no systemd pid 1" },
  }
}

function verifyUnit(unit: string, directory: string) {
  const analyze = Bun.which("systemd-analyze")
  if (!analyze) return { available: false as const }
  const file = join(directory, "aboiteau.service")
  writeFileSync(file, unit, { mode: 0o600 })
  const result = Bun.spawnSync([analyze, "verify", file])
  return {
    available: true as const, exitCode: result.exitCode,
    diagnostics: (result.stderr.toString() + result.stdout.toString()).trim().slice(0, 400),
  }
}

function stateSnapshot(directory: string) {
  const entries: string[] = []
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name)
      const info = statSync(full)
      if (info.isDirectory()) {
        entries.push("d " + full.slice(directory.length) + " " + (info.mode & 0o7777).toString(8))
        walk(full)
      } else entries.push("f " + full.slice(directory.length) + " " + info.size + " " + info.mtimeMs)
    }
  }
  walk(directory)
  return entries
}

async function duplicateRefused(second: ReturnType<typeof launch>) {
  const result = await race<number | "listening">(second.child.exited, "listening", 5000)
  second.cancel()
  if (result === "listening") {
    second.child.kill("SIGKILL")
    await second.child.exited
    throw new Error("A second service instance accepted the listener")
  }
  assert.notEqual(result, 0)
}

async function lifecycle(trial: Trial, profile: FixtureProfile, turnID: string) {
  const { root, state, stage, guards } = trial
  const identity = currentIdentity()
  const unit = renderUnit({ root, user: identity.user, group: identity.group, statePath: state })
  const expected = { executable: executable(join(root, "current")), workingDirectory: state }
  assert.deepEqual(unitFindings(unit, { ...expected, statePath: state }), [])
  const plan = supervised(unit)
  assert.deepEqual(plan, { ...expected, stateDirectory: state, umask: 0o077 })
  const systemd = systemdProbe()
  const verify = verifyUnit(unit, stage)
  if (verify.available) assert.equal(verify.exitCode, 0, "systemd-analyze verify: " + verify.diagnostics)
  const database = join(state, "workspace-tools.sqlite")
  const inode = lstatSync(database).ino
  const path = "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  const reader = { authorization: "Bearer " + profile.readerToken }
  const home = mkdtempSync(join(stage, "local-"))
  const options = { binary: plan.executable, cwd: plan.workingDirectory, state, guard: guards.loopback, home, umask: plan.umask }
  const running = launch(options)
  try {
    const startup = await running.started()
    assert.equal(startup.listening, address)
    assert.equal(startup.fixture, true)
    assert.deepEqual(await health({ origin: "http://" + address }), { status: 200, body: "ok" })
    await retained(path, reader, turnID)
    await stream(path, reader)
    const beforeDuplicate = stateSnapshot(state)
    await duplicateRefused(launch(options))
    assert.deepEqual(stateSnapshot(state), beforeDuplicate, "duplicate instance wrote to the live state")
    assert.deepEqual(await health({ origin: "http://" + address }), { status: 200, body: "ok" })
    await retained(path, reader, turnID)
    await terminate(running.child, 0)
    await portClosed()
    const restarted = launch(options)
    try {
      const again = await restarted.started()
      assert.equal(again.recovered, true)
      assert.equal(lstatSync(database).ino, inode)
      await retained(path, reader, turnID)
      await stream(path, reader)
      await terminate(restarted.child, 0)
      await portClosed()
    } finally { restarted.child.kill("SIGKILL") }
    console.log(JSON.stringify({ service: {
      unit: "static-ok", systemd, verify, activation: "not-attempted",
      supervised: "start-stop-restart-state-preserved", duplicate: "refused",
    } }))
  } finally {
    running.child.kill("SIGKILL")
    await running.child.exited
  }
}

async function rehearse(first: string, next: string, sockets: boolean) {
  const old = await verifyBundle(first)
  const update = await verifyBundle(next)
  assert.notEqual(old.version, update.version)
  const before = fingerprint(executable(first))
  const after = fingerprint(executable(next))
  const stage = mkdtempSync(join(tmpdir(), "aboiteau-rehearsal-"))
  try {
    const guards = { offline: join(stage, "deny"), loopback: join(stage, "loopback") }
    execute("Build guard", "cc", ["-Wall", "-Werror", "-o", guards.offline, "scripts/portability/offline-network.c"])
    const guardDigest = fingerprint(guards.offline)
    if (sockets) execute("Build loopback guard", "cc", ["-Wall", "-Werror", "-o", guards.loopback, "scripts/portability/loopback-network.c"])
    for (const trial of [1, 2]) {
      const space = statfsSync(stage)
      assert.ok(space.bavail * space.bsize > 512 * 1024 * 1024, "Insufficient storage")
      const root = join(stage, "root-" + trial)
      mkdirSync(root, { mode: 0o700 })
      const current = join(root, "current")
      const state = join(root, "state")
      function invoke(base: string, digest: string, command: string, options: { bundle?: string; expectedExit?: 1 } = {}) {
        const { bundle, expectedExit = 0 } = options
        const cwd = mkdtempSync(join(stage, "empty-"))
        const binary = realpathSync(executable(base))
        verifyExecutable(guards.offline, guardDigest)
        verifyExecutable(binary, digest)
        const args = [binary, command, root]
        if (bundle) args.push(bundle)
        const output = execute(command, guards.offline, args, {
          cwd, expectedExit, env: { HOME: cwd, TMPDIR: cwd, BUN_INSTALL_CACHE_DIR: cwd, XDG_CACHE_HOME: cwd },
        })
        if (expectedExit === 1 && command !== "inspect") return
        const result = JSON.parse(output)
        assert.equal(result.ok, expectedExit === 0)
        return result
      }
      assert.equal(invoke(first, before, "install", { bundle: first }).changed, true)
      const database = join(state, "workspace-tools.sqlite")
      const inode = lstatSync(database).ino
      const profile = sockets ? writeFixtureProfile(state) : undefined
      const service = invoke(current, before, "service")
      assert.equal(service.unit, renderUnit({ root, statePath: state }))
      assert.deepEqual(unitFindings(service.unit, {
        executable: executable(join(root, "current")), workingDirectory: state, statePath: state,
      }), [])
      async function check(version: string, digest: string, recovered: boolean) {
        const result = invoke(current, digest, "check")
        assert.equal(result.version, version)
        assert.equal(result.recovered, recovered)
        assert.equal(result.health, 200)
        assert.equal(result.syntheticLimit, 429)
        assert.equal(result.database, "private")
        assert.equal(lstatSync(database).ino, inode)
        if (sockets && profile) await loopback({ root, state, stage, guards }, profile, !recovered)
        console.log(JSON.stringify({ trial, version, digest, recovered, sockets, maintenance: result.maintenance }))
      }
      await check(old.version, before, false)
      assert.equal(invoke(first, before, "install", { bundle: first }).changed, false)
      await check(old.version, before, true)
      assert.equal(invoke(next, after, "install", { bundle: next }).changed, true)
      await check(update.version, after, true)
      invoke(current, after, "rollback")
      await check(old.version, before, true)
      const marker = join(state, "data-version")
      const incompatible = String(Math.max(old.data.max, update.data.max) + 1) + "\n"
      writeFileSync(marker, incompatible)
      invoke(next, after, "install", { bundle: next, expectedExit: 1 })
      invoke(current, before, "rollback", { expectedExit: 1 })
      const report = invoke(current, before, "inspect", { expectedExit: 1 })
      assert.match(report.errors[0], /compatible/)
      assert.equal(realpathSync(current), join(realpathSync(root), "releases", old.version))
      assert.equal(readFileSync(marker, "utf8"), incompatible)
      assert.equal(lstatSync(database).ino, inode)
      console.log(JSON.stringify({ trial, incompatibleState: "refused", selection: "unchanged" }))
      rmSync(root, { recursive: true })
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

const [, , first, next, mode, extra] = process.argv
if (!first || !next || (mode !== "offline" && mode !== "loopback") || extra !== undefined ||
    process.platform !== "linux" || process.getuid?.() === 0)
  throw new Error("Run unprivileged on Linux: rehearse.ts FIRST NEXT offline|loopback")
await rehearse(resolve(first), resolve(next), mode === "loopback")
