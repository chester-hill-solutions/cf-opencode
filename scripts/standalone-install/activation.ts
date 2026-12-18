import { strict as assert } from "node:assert"
import {
  existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fingerprint } from "../portability/offline"
import { fixtureEnvironment, writeFixtureProfile, type FixtureProfile } from "./fixture"
import { buildGuard, executable, runGuarded } from "./invoke"
import { verifyBundle } from "./manifest"
import { health, loopbackOrigin, portClosed, refusals, retained, stream, submit } from "./probes"
import { currentIdentity, renderUnit, unitFindings } from "./service"

export interface ActivationNames {
  name: string
  unit: string
  root: string
  unitFile: string
  dropInDir: string
  dropInFile: string
  wantsLink: string
}

export function activationNames(pid: number): ActivationNames {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Unsafe rehearsal PID")
  const name = "aboiteau-rehearsal-" + pid
  const unit = name + ".service"
  const directory = "/etc/systemd/system/"
  return {
    name, unit, root: "/opt/" + name,
    unitFile: directory + unit,
    dropInDir: directory + unit + ".d",
    dropInFile: directory + unit + ".d/10-fixture.conf",
    wantsLink: directory + "multi-user.target.wants/" + unit,
  }
}

export function fixtureDropIn() {
  return "[Service]\nEnvironment=" + fixtureEnvironment + "=1\n"
}

export function parseProcStatus(text: string) {
  const fields: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const index = line.indexOf(":")
    if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1).trim()
  }
  return fields
}

export function parseUmask(statusText: string) {
  const raw = parseProcStatus(statusText).Umask
  return raw !== undefined && /^[0-7]{4}$/.test(raw) ? Number.parseInt(raw, 8) : undefined
}

export function parseSystemctlShow(text: string) {
  const properties: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const index = line.indexOf("=")
    if (index > 0) properties[line.slice(0, index)] = line.slice(index + 1)
  }
  return properties
}

interface CommandResult { status: number | null; output: string }
interface Prerequisites { version: string }
interface Identity { user: string; group: string }
interface ActivationContext {
  names: ActivationNames
  root: string
  state: string
  executable: string
  unitText: string
  identity: Identity
  profile: FixtureProfile
  uid: number
  gid: number
  bundleVersion: string
}

function run(program: string, args: string[]): CommandResult {
  try {
    const result = Bun.spawnSync([program, ...args], { stdout: "pipe", stderr: "pipe" })
    return {
      status: result.exitCode,
      output: (result.stdout.toString() + result.stderr.toString()).trim().slice(0, 8000),
    }
  } catch { return { status: null, output: "unavailable" } }
}

function rootCommand(args: string[]) {
  return run("sudo", ["-n", ...args])
}

function checked(label: string, result: CommandResult) {
  if (result.status !== 0) throw new Error(label + " failed (" + String(result.status) + "): " + result.output.slice(0, 240))
  return result
}

function probePrerequisites(): Prerequisites {
  if (!existsSync("/run/systemd/system")) throw new Error("System-scope systemd activation requires systemd pid 1")
  const version = checked("systemctl --version", run("systemctl", ["--version"]))
  const sudo = run("sudo", ["-n", "true"])
  if (sudo.status !== 0) throw new Error("System-scope systemd activation requires passwordless sudo: " + sudo.output.slice(0, 120))
  return { version: version.output.split("\n")[0]?.slice(0, 80) ?? "systemd" }
}

const showProperties = [
  "ActiveState", "SubState", "MainPID", "Result", "ExecMainStatus", "NRestarts", "User", "Group",
  "WorkingDirectory", "Environment", "FragmentPath", "DropInPaths", "ProtectSystem", "ProtectHome",
  "NoNewPrivileges", "Restart", "ExecStart",
]

function showUnit(unit: string) {
  const args = ["show", "--no-pager"]
  for (const property of showProperties) args.push("-p", property)
  args.push(unit)
  return parseSystemctlShow(checked("systemctl show", run("systemctl", args)).output)
}

function serviceDiagnostics(unit: string) {
  const show = run("systemctl", [
    "show", "--no-pager", "-p", "ActiveState", "-p", "SubState", "-p", "Result", "-p", "ExecMainStatus", "-p", "MainPID", unit,
  ])
  const log = rootCommand(["journalctl", "-u", unit, "-n", "6", "--no-pager", "-o", "cat"])
  return " [" + (show.output + " " + log.output).replace(/\s+/g, " ").slice(0, 300) + "]"
}

function activeCandidate(props: Record<string, string>, pid: number, differentPid?: number) {
  return props.ActiveState === "active" && pid > 0 && pid !== differentPid
}

async function waitActive(context: ActivationContext, differentPid?: number, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let last = "not-probed"
  for (;;) {
    const props = showUnit(context.names.unit)
    const pid = Number(props.MainPID ?? "0")
    last = (props.ActiveState ?? "?") + "/" + (props.SubState ?? "?") + " pid=" + pid
    if (activeCandidate(props, pid, differentPid)) {
      const ready = await health({ origin: loopbackOrigin }).then(response => response.status === 200 && response.body === "ok", () => false)
      if (ready) return { props, pid }
    }
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error("systemd service did not become healthy: " + last + serviceDiagnostics(context.names.unit))
}

function setupSystemdUnit(context: ActivationContext, scratch: string) {
  const unitTemp = join(scratch, "rendered.service")
  const dropInTemp = join(scratch, "10-fixture.conf")
  writeFileSync(unitTemp, context.unitText, { mode: 0o600 })
  writeFileSync(dropInTemp, fixtureDropIn(), { mode: 0o600 })
  checked("install systemd unit", rootCommand(["install", "-m", "0644", "-o", "root", "-g", "root", unitTemp, context.names.unitFile]))
  checked("create drop-in directory", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", context.names.dropInDir]))
  checked("install fixture drop-in", rootCommand(["install", "-m", "0644", "-o", "root", "-g", "root", dropInTemp, context.names.dropInFile]))
  checked("systemctl daemon-reload", rootCommand(["systemctl", "daemon-reload"]))
}

function enableAndStart(context: ActivationContext) {
  checked("systemctl enable --now", rootCommand(["systemctl", "enable", "--now", context.names.unit]))
  const enabled = checked("systemctl is-enabled", run("systemctl", ["is-enabled", context.names.unit]))
  assert.equal(enabled.output.trim(), "enabled")
}

function statePrivacyFindings(state: string, uid: number): string[] {
  const findings: string[] = []
  const pending = [state]
  while (pending.length > 0) {
    const path = pending.shift()
    if (path === undefined) continue
    const info = lstatSync(path)
    if (info.isSymbolicLink()) { findings.push("symbolic link: " + path); continue }
    if (info.uid !== uid) findings.push("owner: " + path)
    if (info.isDirectory()) {
      if ((info.mode & 0o7777) !== 0o700) findings.push("directory mode: " + path)
      for (const name of readdirSync(path)) pending.push(join(path, name))
      continue
    }
    if ((info.mode & 0o077) !== 0) findings.push("file mode: " + path)
  }
  return findings
}

function assertProcess(context: ActivationContext, pid: number) {
  const statusText = readFileSync(join("/proc", String(pid), "status"), "utf8")
  const status = parseProcStatus(statusText)
  assert.equal((status.Uid ?? "").split(/\s+/)[0], String(context.uid))
  assert.equal((status.Gid ?? "").split(/\s+/)[0], String(context.gid))
  assert.equal(parseUmask(statusText), 0o077)
  assert.deepEqual(statePrivacyFindings(context.state, context.uid), [])
  const root = lstatSync(context.root)
  assert.ok(root.isDirectory() && !root.isSymbolicLink() && root.uid === context.uid && (root.mode & 0o7777) === 0o700,
    "Installation root must be an owner-only directory")
  const lockPath = join(context.state, "serve.lock")
  const lock = lstatSync(lockPath)
  assert.ok(lock.isFile() && lock.uid === context.uid && (lock.mode & 0o7777) === 0o600, "Service lock must be private")
  assert.ok(readFileSync(lockPath, "utf8").startsWith(pid + " "), "Service lock must name the running process")
}

function assertLoadedUnit(context: ActivationContext, props: Record<string, string>, pid: number) {
  assert.equal(props.ActiveState, "active")
  assert.equal(props.SubState, "running")
  assert.equal(props.MainPID, String(pid))
  assert.equal(props.FragmentPath, context.names.unitFile)
  assert.ok((props.DropInPaths ?? "").split(/\s+/).includes(context.names.dropInFile), "Fixture drop-in not loaded")
  assert.equal(props.User, context.identity.user)
  assert.equal(props.Group, context.identity.group)
  assert.equal(props.WorkingDirectory, context.state)
  assert.ok((props.Environment ?? "").includes("STATE_DIRECTORY=" + context.state), "State environment missing")
  assert.ok((props.Environment ?? "").includes(fixtureEnvironment + "=1"), "Fixture opt-in missing")
  assert.equal(props.ProtectSystem, "strict")
  assert.equal(props.ProtectHome, "yes")
  assert.equal(props.NoNewPrivileges, "yes")
  assert.equal(props.Restart, "on-failure")
  assert.ok((props.ExecStart ?? "").includes(context.executable), "Unexpected executable")
}

async function runLifecycle(context: ActivationContext, prerequisites: Prerequisites) {
  const started = await waitActive(context)
  assertLoadedUnit(context, started.props, started.pid)
  assertProcess(context, started.pid)
  const { path, reader, developer } = await refusals(context.profile)
  const turnID = await submit(path, developer)
  await stream(path, reader)
  await retained(path, reader, turnID)
  const database = join(context.state, "workspace-tools.sqlite")
  const inode = lstatSync(database).ino

  checked("systemctl restart", rootCommand(["systemctl", "restart", context.names.unit]))
  const restarted = await waitActive(context, started.pid)
  assert.notEqual(restarted.pid, started.pid)
  assertLoadedUnit(context, restarted.props, restarted.pid)
  assertProcess(context, restarted.pid)
  await retained(path, reader, turnID)
  await stream(path, reader)
  assert.equal(lstatSync(database).ino, inode)

  process.kill(restarted.pid, "SIGKILL")
  const recovered = await waitActive(context, restarted.pid, 25000)
  assert.ok(Number(recovered.props.NRestarts) >= 1, "systemd did not restart the failed unit")
  assertLoadedUnit(context, recovered.props, recovered.pid)
  assertProcess(context, recovered.pid)
  await retained(path, reader, turnID)
  await stream(path, reader)
  assert.equal(lstatSync(database).ino, inode)

  checked("systemctl stop", rootCommand(["systemctl", "stop", context.names.unit]))
  const stopped = showUnit(context.names.unit)
  assert.equal(stopped.ActiveState, "inactive")
  assert.equal(stopped.SubState, "dead")
  assert.equal(stopped.MainPID, "0")
  assert.equal(stopped.ExecMainStatus, "0")
  assert.equal(stopped.Result, "success")
  await portClosed()
  assert.equal(existsSync(join(context.state, "serve.lock")), false)
  assert.deepEqual(statePrivacyFindings(context.state, context.uid), [])
  assert.equal(lstatSync(database).ino, inode)

  return {
    systemdActivation: {
      scope: "system",
      unit: context.names.unit,
      renderedBy: "service.renderUnit",
      bundle: context.bundleVersion,
      account: context.identity,
      provisioning: "existing-unprivileged-account",
      fixture: "drop-in:" + fixtureEnvironment + "=1",
      systemd: prerequisites.version,
      constraints: { stateDirectory: "0700-owner", files: "umask-0077", process: "unprivileged" },
      lifecycle: {
        start: "health-ok", refusals: "403/401/404", sse: "connected", acceptedTurn: turnID,
        restart: "systemctl-restart-state-preserved", autoRestart: "SIGKILL-state-preserved",
        stop: "graceful-exit-0", listener: "closed",
      },
      teardown: {
        unit: "removed", dropIn: "removed", enableLink: "removed",
        root: "removed", process: "none", listener: "closed",
      },
    },
  }
}

function cleanupActivation(names: ActivationNames, root: string) {
  const errors: string[] = []
  const attempt = (label: string, result: CommandResult) => {
    if (result.status !== 0) errors.push(label + ": " + result.output.slice(0, 120))
  }
  attempt("stop", rootCommand(["systemctl", "stop", names.unit]))
  attempt("disable", rootCommand(["systemctl", "disable", names.unit]))
  attempt("remove unit files", rootCommand(["rm", "-f", "--", names.unitFile, names.dropInFile]))
  attempt("remove drop-in directory", rootCommand(["rm", "-rf", "--", names.dropInDir]))
  attempt("remove installation root", rootCommand(["rm", "-rf", "--", root]))
  attempt("daemon-reload", rootCommand(["systemctl", "daemon-reload"]))
  return errors
}

function procCmdline(pid: string) {
  try { return readFileSync(join("/proc", pid, "cmdline"), "utf8") }
  catch { return undefined }
}

function processesMatching(fragment: string): number[] {
  const matches: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    if (procCmdline(entry)?.includes(fragment)) matches.push(Number(entry))
  }
  return matches
}

async function assertTeardown(names: ActivationNames, root: string) {
  assert.equal(existsSync(names.unitFile), false)
  assert.equal(existsSync(names.dropInDir), false)
  assert.equal(existsSync(names.wantsLink), false)
  assert.equal(existsSync(root), false)
  assert.deepEqual(processesMatching(executable(join(root, "current"))), [])
  await portClosed()
  const active = run("systemctl", ["is-active", names.unit])
  assert.notEqual(active.status, 0)
  assert.notEqual(active.output.trim(), "active")
  const load = run("systemctl", ["show", "--no-pager", "-p", "LoadState", "--value", names.unit])
  assert.equal(load.status, 0)
  assert.equal(load.output.trim(), "not-found")
}

function currentIds() {
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (uid === undefined || gid === undefined || uid === 0) throw new Error("Unprivileged Linux user required")
  return { uid, gid }
}

export async function rehearseSystemdActivation(bundleDir: string) {
  const manifest = await verifyBundle(bundleDir)
  const identity = currentIdentity()
  const { uid, gid } = currentIds()
  const names = activationNames(process.pid)
  const prerequisites = probePrerequisites()
  const state = join(names.root, "state")
  const unitText = renderUnit({ root: names.root, user: identity.user, group: identity.group, statePath: state })
  assert.deepEqual(unitFindings(unitText, {
    executable: executable(join(names.root, "current")), workingDirectory: state, statePath: state,
  }), [])
  const scratch = mkdtempSync(join(tmpdir(), "aboiteau-activation-"))
  let failed = false
  let failure: unknown
  let receipt: unknown
  try {
    const guard = join(scratch, "deny")
    buildGuard(guard)
    const guardDigest = fingerprint(guard)
    const binaryDigest = fingerprint(executable(bundleDir))
    checked("create installation root", rootCommand([
      "install", "-d", "-m", "0700", "-o", identity.user, "-g", identity.group, names.root,
    ]))
    const cwd = mkdtempSync(join(scratch, "install-"))
    const binary = realpathSync(executable(bundleDir))
    const output = runGuarded({
      label: "Install", guard, guardDigest, binary, binaryDigest,
      args: ["install", names.root, resolve(bundleDir)], cwd,
    })
    assert.deepEqual(JSON.parse(output), { ok: true, changed: true })
    const profile = writeFixtureProfile(state)
    const context: ActivationContext = {
      names, root: names.root, state, executable: executable(join(names.root, "current")),
      unitText, identity, profile, uid, gid, bundleVersion: manifest.version,
    }
    setupSystemdUnit(context, scratch)
    enableAndStart(context)
    receipt = await runLifecycle(context, prerequisites)
  } catch (error) {
    failed = true
    failure = error
  }
  const cleanupErrors = cleanupActivation(names, names.root)
  rmSync(scratch, { recursive: true, force: true })
  if (failed) {
    const message = failure instanceof Error ? failure.message : String(failure)
    throw new Error(cleanupErrors.length > 0 ? message + "; cleanup: " + cleanupErrors.join("; ") : message)
  }
  if (cleanupErrors.length > 0) throw new Error("Systemd activation cleanup failed: " + cleanupErrors.join("; "))
  await assertTeardown(names, names.root)
  return receipt
}
