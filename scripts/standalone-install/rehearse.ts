import { createHash } from "node:crypto"
import { strict as assert } from "node:assert"
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { acquireStateLock } from "../standalone-state-lock"
import { openStandaloneConversationStorage } from "../standalone-conversation-storage"
import { fingerprint } from "../portability/offline"
import { fixtureConversationKey, fixtureEnvironment, writeFixtureProfile, type FixtureProfile } from "./fixture"
import { buildGuard, executable, runGuarded } from "./invoke"
import { observationEnvironment, type ObservationMode } from "./observation-fixture"
import { pendingTrial, terminalTrial } from "./recovery-trial"
import { heldTurn, verifyHeldTurn } from "./hold-evidence"
import { verifyBundle } from "./manifest"
import { health, inspectEvidence, loopbackAddress, loopbackOrigin, portClosed, refusals, retained, stream, submit } from "./probes"
import { currentIdentity, renderUnit, supervised, unitFindings } from "./service"

interface Guards { offline: string; loopback: string }
interface Trial { root: string; state: string; stage: string; guards: Guards }

interface LaunchOptions { observationMode?: ObservationMode; binary: string; cwd: string; state: string; guard: string; home?: string; umask?: number }

function spawnService({ observationMode, binary, cwd, home = cwd, state, guard, umask }: LaunchOptions) {
  const env: Record<string, string> = { HOME: home, TMPDIR: home, STATE_DIRECTORY: state, [fixtureEnvironment]: "1" }
  if (observationMode) env[observationEnvironment] = observationMode
  const previous = umask === undefined ? undefined : process.umask(umask)
  try {
    return Bun.spawn([guard, binary], { cwd, env, stdout: "pipe", stderr: "pipe" })
  } finally {
    if (previous !== undefined) process.umask(previous)
  }
}

type Child = ReturnType<typeof spawnService>

async function started(child: Child) {
  // Recovery can emit settlement events before the listening receipt.
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error("Service exited before listening: " + await failure(child))
      pending += decoder.decode(chunk.value, { stream: true })
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      const receipt = lines.map(line => JSON.parse(line) as Record<string, unknown>)
        .find(entry => entry.listening === loopbackAddress)
      if (receipt) return receipt
      if (pending.length > 65536) throw new Error("Oversized fixture startup record")
    }
  } finally { reader.releaseLock() }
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

// Only the stopped, synthetic DELETE-journal database is eligible. Never copy
// a live lock, a journal or bearer credentials.
function coldCopy(state: string, restored: string) {
  const database = join(state, "workspace-tools.sqlite")
  for (const suffix of ["-journal", "-wal", "-shm"]) assert.ok(!existsSync(database + suffix))
  for (const file of ["workspace-tools.sqlite", "data-version"]) {
    const bytes = readFileSync(join(state, file))
    writeFileSync(join(restored, file), bytes, { mode: 0o600, flag: "wx" })
    assert.ok(readFileSync(join(restored, file)).equals(bytes), "Cold fixture copy mismatch")
  }
}

async function probeRecovery(trial: Trial, evidence: Awaited<ReturnType<typeof heldTurn>>) {
  const { root, stage, state, guards } = trial
  for (const exercise of [pendingTrial, terminalTrial]) {
    const directory = mkdtempSync(join(stage, "observation-"))
    try {
      coldCopy(state, directory)
      writeFixtureProfile(directory)
      await exercise(directory, evidence, async observationMode => {
        const process = launch({ binary: executable(join(root, "current")), observationMode,
          cwd: mkdtempSync(join(stage, "local-")), state: directory, guard: guards.loopback })
        try {
          const startup = await process.started()
          assert.ok(startup.fixture && startup.recovered, "Expected a reopened fixture")
          await terminate(process.child, 0)
          await portClosed()
        } finally {
          process.child.kill("SIGKILL")
          await process.child.exited
        }
      })
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
  console.log(JSON.stringify({ dueObservations: 1, stale: "refused", renewed: true,
    terminalReports: 2, usageSources: 1, retirements: 1, resends: 0 }))
}

async function loopback(trial: Trial, profile: FixtureProfile, service: boolean, original?: Awaited<ReturnType<typeof heldTurn>>) {
  const originalTurnID = original?.turnID
  if (original) await verifyHeldTurn(trial.state, original)
  const { root, state, stage, guards } = trial
  const binary = executable(join(root, "current"))
  const database = join(state, "workspace-tools.sqlite")
  const inode = lstatSync(database).ino
  const first = launch({ binary, cwd: mkdtempSync(join(stage, "local-")), state, guard: guards.loopback })
  try {
    const startup = await first.started()
    assert.equal(startup.listening, loopbackAddress)
    assert.equal(startup.recovered, true)
    assert.equal(startup.fixture, true)
    const { path, reader, developer } = await refusals(profile)
    // Check the initial receipt with the authenticated reader before replaying
    // the idempotency key against any reinstalled or restarted service.
    if (originalTurnID !== undefined) await retained(path, reader, originalTurnID)
    const replayedTurnID = await submit(path, developer, originalTurnID)
    const turnID = originalTurnID ?? replayedTurnID
    assert.ok(replayedTurnID === turnID, "Idempotent replay returned a different turn")
    await stream(path, reader)
    await retained(path, reader, turnID)
    assert.deepEqual(await health({ origin: loopbackOrigin }), { status: 200, body: "ok" })
    await terminate(first.child, 0)
    await portClosed()
    const evidence = original ?? await heldTurn(state, turnID)
    async function replay(directory: string, credentials: FixtureProfile) {
      // Verify while stopped. An inconsistent copy must never start a listener.
      await verifyHeldTurn(directory, evidence)
      const restarted = launch({ binary, cwd: mkdtempSync(join(stage, "local-")), state: directory, guard: guards.loopback })
      try {
        const again = await restarted.started()
        assert.equal(again.recovered, true)
        assert.equal(again.fixture, true)
        const reader = { authorization: "Bearer " + credentials.readerToken }
        const developer = { authorization: "Bearer " + credentials.developerToken, "content-type": "application/json" }
        await retained(path, reader, turnID)
        await submit(path, developer, turnID)
        await retained(path, reader, turnID)
        await stream(path, reader)
        await terminate(restarted.child, 0)
        await portClosed()
      } finally {
        restarted.child.kill("SIGKILL")
        await restarted.child.exited
      }
      await verifyHeldTurn(directory, evidence)
    }
    await replay(state, profile)
    assert.equal(lstatSync(database).ino, inode)
    if (service) {
      const restored = mkdtempSync(join(stage, "restored-"))
      try {
        coldCopy(state, restored)
        await replay(restored, writeFixtureProfile(restored))
      } finally { rmSync(restored, { recursive: true, force: true }) }
      await probeRecovery(trial, evidence)
      console.log(JSON.stringify({ coldCopy: "same-host", hold: "unchanged", observation: "same-owner", prompts: 1, usage: 0 }))
    }
    console.log(JSON.stringify({ listener: { bind: loopbackAddress, refusals: "403/401/404", sse: "connected", retained: "original-turn-preserved", replay: "same-turn", restart: "state-preserved" } }))
    if (service) await lifecycle(trial, profile, evidence)
    await verifyHeldTurn(state, evidence)
    return evidence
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
      } else {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex")
        entries.push(`f ${full.slice(directory.length)} ${info.size} ${info.mtimeMs} ${digest}`)
      }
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

const day = 86_400_000
const utcDate = (time: number) => new Date(time).toISOString().slice(0, 10)

// Only open the ledger between service processes. Model four days of downtime
// without changing the system clock or teaching the installed service a test mode.
async function maintenanceState(state: string, seed?: number) {
  const db = await openStandaloneConversationStorage(state, "install-health")
  try {
    return await db.transaction(async tx => {
      if (seed !== undefined) {
        await tx.put("cursor", utcDate(seed))
        await tx.put("sample", seed)
      }
      const cursor = await tx.get<string>("cursor")
      const sample = await tx.get<number>("sample")
      assert.ok(typeof sample === "number")
      assert.equal(cursor, utcDate(sample))
      return { cursor, sample }
    })
  } finally { await db.close() }
}

async function verifyMaintenance(state: string, startedAt: number, disposition: unknown, previous: string | undefined) {
  const { cursor, sample } = await maintenanceState(state)
  assert.ok(sample >= startedAt && sample <= Date.now())
  // A restart may cross midnight; a new UTC day within the scheduler's
  // five-minute grace window is due, not a replay of the previous day.
  const expected = cursor === previous ? "current" : sample % day <= 300_000 ? "due" : "catch-up"
  assert.equal(disposition, expected)
  return cursor
}

async function lifecycle(trial: Trial, profile: FixtureProfile, evidence: Awaited<ReturnType<typeof heldTurn>>) {
  const { turnID } = evidence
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
  const seeded = await maintenanceState(state, Date.now() - 4 * day)
  const path = "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  const reader = { authorization: "Bearer " + profile.readerToken }
  const developer = { authorization: "Bearer " + profile.developerToken, "content-type": "application/json" }
  const home = mkdtempSync(join(stage, "local-"))
  const options = { binary: plan.executable, cwd: plan.workingDirectory, state, guard: guards.loopback, home, umask: plan.umask }
  const firstStart = Date.now()
  const running = launch(options)
  try {
    const startup = await running.started()
    assert.equal(startup.listening, loopbackAddress)
    assert.equal(startup.fixture, true)
    assert.equal(startup.recovered, true)
    assert.deepEqual(await health({ origin: loopbackOrigin }), { status: 200, body: "ok" })
    await retained(path, reader, turnID)
    assert.ok((await submit(path, developer, turnID)) === turnID, "Service replay returned a different turn")
    await retained(path, reader, turnID)
    await stream(path, reader)
    const beforeDuplicate = stateSnapshot(state)
    await duplicateRefused(launch(options))
    assert.deepEqual(stateSnapshot(state), beforeDuplicate, "duplicate instance wrote to the live state")
    assert.deepEqual(await health({ origin: loopbackOrigin }), { status: 200, body: "ok" })
    await retained(path, reader, turnID)
    await terminate(running.child, 0)
    await portClosed()
    const caughtUpCursor = await verifyMaintenance(state, firstStart, startup.maintenance, seeded.cursor)
    await verifyHeldTurn(state, evidence)
    const secondStart = Date.now()
    const restarted = launch(options)
    let secondMaintenance: unknown
    try {
      const again = await restarted.started()
      secondMaintenance = again.maintenance
      assert.equal(again.recovered, true)
      assert.equal(lstatSync(database).ino, inode)
      await retained(path, reader, turnID)
      assert.ok((await submit(path, developer, turnID)) === turnID, "Restart replay returned a different turn")
      await retained(path, reader, turnID)
      await stream(path, reader)
      await terminate(restarted.child, 0)
      await portClosed()
    } finally { restarted.child.kill("SIGKILL") }
    await verifyMaintenance(state, secondStart, secondMaintenance, caughtUpCursor)
    console.log(JSON.stringify({ service: {
      unit: "static-ok", systemd, verify, activation: "not-attempted",
      supervised: "start-stop-restart-state-preserved", duplicate: "refused",
      missedMaintenance: { first: startup.maintenance, second: secondMaintenance, cursor: caughtUpCursor },
    } }))
  } finally {
    running.child.kill("SIGKILL")
    await running.child.exited
  }
}

function parseOutput(output: string) {
  try {
    const result = JSON.parse(output)
    if (JSON.stringify(result) === output) return result
  } catch { /* Never echo command output on a parse failure. */ }
  throw new Error("Expected a single canonical JSON response")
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
    buildGuard(guards.offline)
    const guardDigest = fingerprint(guards.offline)
    if (sockets) buildGuard(guards.loopback, "scripts/portability/loopback-network.c")
    for (const trial of [1, 2]) {
      const space = statfsSync(stage)
      assert.ok(space.bavail * space.bsize > 512 * 1024 * 1024, "Insufficient storage")
      const root = join(stage, "root-" + trial)
      mkdirSync(root, { mode: 0o700 })
      const current = join(root, "current")
      const state = join(root, "state")
      function invoke(base: string, digest: string, command: string, options: { bundle?: string; expectedExit?: 1 | undefined } = {}) {
        const { bundle, expectedExit = 0 } = options
        const cwd = mkdtempSync(join(stage, "empty-"))
        const binary = realpathSync(executable(base))
        const args = [command, root]
        if (bundle) args.push(bundle)
        const output = runGuarded({
          label: command, guard: guards.offline, guardDigest, binary, binaryDigest: digest, args, cwd, expectedExit,
        })
        if (expectedExit === 1 && command !== "inspect") return
        const result = parseOutput(output)
        assert.ok(result?.ok === (expectedExit === 0), "Unexpected command status")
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
      let original: Awaited<ReturnType<typeof heldTurn>> | undefined
      async function check(version: string, digest: string, recovered: boolean) {
        const result = invoke(current, digest, "check")
        assert.equal(result.version, version)
        assert.equal(result.recovered, recovered)
        assert.equal(result.health, 200)
        assert.equal(result.syntheticLimit, 429)
        assert.equal(result.database, "private")
        assert.equal(lstatSync(database).ino, inode)
        if (sockets && profile) {
          original = await loopback({ root, state, stage, guards }, profile, !recovered, original)
        }
        console.log(JSON.stringify({ trial, version, digest, recovered, sockets, maintenance: result.maintenance }))
      }
      await check(old.version, before, false)
      assert.equal(invoke(first, before, "install", { bundle: first }).changed, false)
      await check(old.version, before, true)
      assert.equal(invoke(next, after, "install", { bundle: next }).changed, true)
      await check(update.version, after, true)
      // Exercise the compiled commands against a separate live lock holder.
      const held = await acquireStateLock(state, "serve.lock")
      try {
        const selected = realpathSync(current)
        const previous = realpathSync(join(root, "previous"))
        const snapshot = stateSnapshot(state)
        invoke(first, before, "install", { bundle: first, expectedExit: 1 })
        invoke(current, after, "rollback", { expectedExit: 1 })
        assert.equal(realpathSync(current), selected)
        assert.equal(realpathSync(join(root, "previous")), previous)
        assert.deepEqual(stateSnapshot(state), snapshot)
      } finally { await held.release() }
      invoke(current, after, "rollback")
      await check(old.version, before, true)
      inspectEvidence(root, expectedExit => invoke(current, before, "inspect", { expectedExit }))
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
