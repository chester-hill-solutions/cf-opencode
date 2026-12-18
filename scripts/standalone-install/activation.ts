import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import {
  existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fingerprint } from "../portability/offline"
import {
  accountFindings, parseGroupEntry, parsePasswdEntry, serviceAccountPlan, type ServiceAccountPlan,
} from "./account"
import { fixtureEnvironment, fixtureProfileName, writeFixtureProfile, type FixtureProfile } from "./fixture"
import { buildGuard, executable, runGuarded } from "./invoke"
import { verifyBundle } from "./manifest"
import { health, listenerOpen, loopbackOrigin, refusals, retained, stream, submit } from "./probes"
import { renderUnit, unitFindings } from "./service"

export interface ActivationNames {
  name: string
  unit: string
  root: string
  work: string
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
    name, unit, root: "/opt/" + name, work: "/opt/" + name + "-work",
    unitFile: directory + unit,
    dropInDir: directory + unit + ".d",
    dropInFile: directory + unit + ".d/10-fixture.conf",
    wantsLink: directory + "multi-user.target.wants/" + unit,
  }
}

export function activationArtifactPaths(names: ActivationNames) {
  return [names.root, names.work, names.unitFile, names.dropInDir, names.dropInFile, names.wantsLink]
}

export function fixtureDropIn() {
  return "[Service]\nEnvironment=" + fixtureEnvironment + "=1\n"
}

export function digestText(text: string) {
  return createHash("sha256").update(text).digest("hex")
}

export function installReceiptFindings(value: unknown, expectedVersion: string) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["Expected install receipt object"]
  const receipt = value as Record<string, unknown>
  const findings: string[] = []
  if (Object.keys(receipt).sort().join(",") !== "changed,ok,version") findings.push("Unexpected install receipt fields")
  if (receipt.ok !== true) findings.push("Install did not succeed")
  if (receipt.changed !== true) findings.push("Expected initial release change")
  if (receipt.version !== expectedVersion) findings.push("Install version mismatch")
  return findings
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
interface ProvisionedAccount { identity: Identity; uid: number; gid: number }
interface ActivationArtifacts {
  root: boolean
  work: boolean
  unitFile: boolean
  dropInDir: boolean
  dropInFile: boolean
  enableAttempted: boolean
  reloaded: boolean
  accountGroup: boolean
  accountUser: boolean
}

interface ActivationContext {
  names: ActivationNames
  root: string
  state: string
  executable: string
  unitText: string
  unitDigest: string
  dropInDigest: string
  identity: Identity
  uid: number
  gid: number
  bundleVersion: string
  artifacts: ActivationArtifacts
}

interface ActivationReceiptBody {
  scope: string
  unit: string
  renderedBy: string
  bundle: string
  account: Identity
  provisioning: string
  fixture: string
  systemd: string
  artifactDigests: { unit: string; dropIn: string }
  constraints: { rootAndState: string; files: string; process: string; unitFiles: string }
  lifecycle: {
    start: string
    refusals: string
    sse: string
    acceptedTurn: string
    restart: string
    autoRestart: string
    stop: string
    listener: string
  }
}

interface ActivationTeardown {
  unit: string
  dropIn: string
  enableLink: string
  root: string
  work: string
  account: string
  group: string
  process: string
  listener: string
  loadState: string
  activeState: string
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

function accountEntry(database: "passwd" | "group", name: string) {
  return run("getent", [database, name])
}

function accountEntryPresent(database: "passwd" | "group", name: string) {
  const result = accountEntry(database, name)
  if (result.status === 0) return true
  if (result.status === 2) return false
  throw new Error("Cannot inspect " + database + " entry for " + name + ": " + result.output.slice(0, 120))
}

function assertAccountAbsent(plan: ServiceAccountPlan) {
  const conflicts: string[] = []
  if (accountEntryPresent("passwd", plan.user)) conflicts.push("passwd:" + plan.user)
  if (accountEntryPresent("group", plan.group)) conflicts.push("group:" + plan.group)
  if (conflicts.length > 0) throw new Error("Refusing systemd activation; pre-existing account entries: " + conflicts.join(", "))
}

function provisionAccount(plan: ServiceAccountPlan, artifacts: ActivationArtifacts): ProvisionedAccount {
  checked("create service group", rootCommand(plan.createGroup))
  artifacts.accountGroup = true
  checked("create service user", rootCommand(plan.createUser))
  artifacts.accountUser = true
  const passwd = checked("lookup service user", accountEntry("passwd", plan.user))
  const group = checked("lookup service group", accountEntry("group", plan.group))
  const findings = accountFindings(passwd.output, group.output, plan.user, plan.group)
  if (findings.length > 0) throw new Error("Invalid provisioned service account: " + findings.join("; "))
  const user = parsePasswdEntry(passwd.output)
  const entry = parseGroupEntry(group.output)
  if (!user || !entry) throw new Error("Missing provisioned service account")
  return { identity: { user: plan.user, group: plan.group }, uid: user.uid, gid: entry.gid }
}

function pathPresent(path: string) {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function assertTargetsAbsent(names: ActivationNames) {
  const conflicts = activationArtifactPaths(names).filter(pathPresent)
  if (conflicts.length > 0) throw new Error("Refusing systemd activation; pre-existing paths: " + conflicts.join(", "))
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

async function assertListenerClosed(message: string) {
  if (await listenerOpen()) throw new Error(message)
}

function assertRootOwned(path: string, directory: boolean, mode: number, message: string) {
  const info = lstatSync(path)
  const rightType = directory ? info.isDirectory() : info.isFile()
  assert.ok(rightType && !info.isSymbolicLink() && info.uid === 0 && info.gid === 0 &&
    (info.mode & 0o7777) === mode, message)
}

interface StagedInstall {
  bundleDir: string
  guard: string
  guardDigest: string
  binaryDigest: string
}

function installStagedBundle(context: ActivationContext, options: StagedInstall) {
  const { names, identity, artifacts } = context
  const bundle = join(names.work, "bundle")
  const cwd = join(names.work, "cwd")
  const guard = join(names.work, "guard")
  checked("create rehearsal work directory", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", names.work]))
  artifacts.work = true
  checked("create staged bundle", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", bundle]))
  checked("copy bundle for service account", rootCommand(["cp", "-a", "--", resolve(options.bundleDir) + "/.", bundle + "/"]))
  checked("set staged bundle ownership", rootCommand(["chown", "-R", "root:root", bundle]))
  checked("set staged bundle access", rootCommand(["chmod", "-R", "a+rX", bundle]))
  checked("install network guard", rootCommand(["install", "-m", "0755", "-o", "root", "-g", "root", options.guard, guard]))
  // Traversable so the runner can enter it before sudo drops to the service account; writable only by the account.
  checked("create service account workspace", rootCommand(["install", "-d", "-m", "0711", "-o", identity.user, "-g", identity.group, cwd]))
  const output = runGuarded({
    label: "Install", guard, guardDigest: options.guardDigest, binary: executable(bundle), binaryDigest: options.binaryDigest,
    args: ["install", names.root, bundle], cwd, runAs: identity.user,
  })
  checked("remove staged install inputs", rootCommand(["rm", "-rf", "--", names.work]))
  artifacts.work = false
  return output
}

function installFixtureProfile(context: ActivationContext, scratch: string) {
  const directory = mkdtempSync(join(scratch, "profile-"))
  const profile = writeFixtureProfile(directory)
  checked("install fixture profile", rootCommand([
    "install", "-m", "0600", "-o", context.identity.user, "-g", context.identity.group,
    join(directory, fixtureProfileName), join(context.state, fixtureProfileName),
  ]))
  return profile
}

function assertInstalledArtifacts(context: ActivationContext) {
  assertRootOwned(context.names.unitFile, false, 0o644, "Unit file must be root:root 0644")
  assertRootOwned(context.names.dropInFile, false, 0o644, "Fixture drop-in must be root:root 0644")
  assertRootOwned(context.names.dropInDir, true, 0o755, "Drop-in directory must be root:root 0755")
  const unitText = readFileSync(context.names.unitFile, "utf8")
  assert.equal(unitText, context.unitText)
  assert.equal(digestText(unitText), context.unitDigest)
  const dropInText = readFileSync(context.names.dropInFile, "utf8")
  assert.equal(dropInText, fixtureDropIn())
  assert.equal(digestText(dropInText), context.dropInDigest)
}

function setupSystemdUnit(context: ActivationContext, scratch: string) {
  const { names, artifacts } = context
  const unitTemp = join(scratch, "rendered.service")
  const dropInTemp = join(scratch, "10-fixture.conf")
  writeFileSync(unitTemp, context.unitText, { mode: 0o600 })
  writeFileSync(dropInTemp, fixtureDropIn(), { mode: 0o600 })
  checked("install systemd unit", rootCommand(["install", "-m", "0644", "-o", "root", "-g", "root", unitTemp, names.unitFile]))
  artifacts.unitFile = true
  checked("create drop-in directory", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", names.dropInDir]))
  artifacts.dropInDir = true
  checked("install fixture drop-in", rootCommand(["install", "-m", "0644", "-o", "root", "-g", "root", dropInTemp, names.dropInFile]))
  artifacts.dropInFile = true
  checked("set unit file mode", rootCommand(["chmod", "0644", names.unitFile]))
  checked("set drop-in directory mode", rootCommand(["chmod", "0755", names.dropInDir]))
  checked("set fixture drop-in mode", rootCommand(["chmod", "0644", names.dropInFile]))
  checked("systemctl daemon-reload", rootCommand(["systemctl", "daemon-reload"]))
  artifacts.reloaded = true
  assertInstalledArtifacts(context)
}

async function enableAndStart(context: ActivationContext) {
  await assertListenerClosed("Cannot start systemd activation: 127.0.0.1:8787 already accepts connections (bind conflict)")
  context.artifacts.enableAttempted = true
  checked("systemctl enable --now", rootCommand(["systemctl", "enable", "--now", context.names.unit]))
  const enabled = checked("systemctl is-enabled", run("systemctl", ["is-enabled", context.names.unit]))
  assert.equal(enabled.output.trim(), "enabled")
}

function statePrivacyFindings(state: string, uid: number, gid: number): string[] {
  const findings: string[] = []
  const pending = [state]
  while (pending.length > 0) {
    const path = pending.shift()
    if (path === undefined) continue
    const info = lstatSync(path)
    if (info.isSymbolicLink()) { findings.push("symbolic link: " + path); continue }
    if (info.uid !== uid || info.gid !== gid) findings.push("ownership: " + path)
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
  assert.deepEqual(statePrivacyFindings(context.state, context.uid, context.gid), [])
  const root = lstatSync(context.root)
  assert.ok(root.isDirectory() && !root.isSymbolicLink() && root.uid === context.uid && root.gid === context.gid &&
    (root.mode & 0o7777) === 0o700, "Installation root must be an owner-only directory")
  const lockPath = join(context.state, "serve.lock")
  const lock = lstatSync(lockPath)
  assert.ok(lock.isFile() && lock.uid === context.uid && lock.gid === context.gid &&
    (lock.mode & 0o7777) === 0o600, "Service lock must be private")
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

async function runLifecycle(context: ActivationContext, prerequisites: Prerequisites, profile: FixtureProfile) {
  const started = await waitActive(context)
  assertLoadedUnit(context, started.props, started.pid)
  assertProcess(context, started.pid)
  const { path, reader, developer } = await refusals(profile)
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
  await assertListenerClosed("Listener still reachable after systemd stop")
  assert.equal(existsSync(join(context.state, "serve.lock")), false)
  assert.deepEqual(statePrivacyFindings(context.state, context.uid, context.gid), [])
  assert.equal(lstatSync(database).ino, inode)
  assertInstalledArtifacts(context)

  return {
    systemdActivation: {
      scope: "system",
      unit: context.names.unit,
      renderedBy: "service.renderUnit",
      bundle: context.bundleVersion,
      account: context.identity,
      provisioning: "dedicated-unprivileged-account",
      fixture: "drop-in:" + fixtureEnvironment + "=1",
      systemd: prerequisites.version,
      artifactDigests: { unit: context.unitDigest, dropIn: context.dropInDigest },
      constraints: {
        rootAndState: "0700 uid/gid matched account",
        files: "group and other bits absent; umask 0077",
        process: "uid/gid matched account; unprivileged",
        unitFiles: "unit/drop-in 0644 root:root; drop-in dir 0755 root:root",
      },
      lifecycle: {
        start: "health-ok", refusals: "403/401/404", sse: "connected", acceptedTurn: turnID,
        restart: "systemctl-restart-state-preserved", autoRestart: "SIGKILL-state-preserved",
        stop: "graceful-exit-0", listener: "closed",
      },
    } satisfies ActivationReceiptBody,
  }
}

function removeAccount(plan: ServiceAccountPlan, artifacts: ActivationArtifacts) {
  const errors: string[] = []
  const remove = (label: string, args: string[], database: "passwd" | "group", name: string) => {
    const result = rootCommand(args)
    try {
      if (result.status !== 0 && accountEntryPresent(database, name)) {
        errors.push(label + ": " + result.output.slice(0, 120))
      }
    } catch (error) {
      errors.push(label + ": " + (error instanceof Error ? error.message : String(error)))
    }
  }
  if (artifacts.accountUser) remove("remove service user", plan.removeUser, "passwd", plan.user)
  if (artifacts.accountGroup) remove("remove service group", plan.removeGroup, "group", plan.group)
  return errors
}

function cleanupActivation(plan: ServiceAccountPlan, names: ActivationNames, artifacts: ActivationArtifacts) {
  const errors: string[] = []
  const benign = /not loaded|not found|not-found|does not exist|No such file or directory/i
  const attempt = (label: string, result: CommandResult, allowBenign = false) => {
    if (result.status === 0) return
    if (allowBenign && benign.test(result.output)) return
    errors.push(label + ": " + result.output.slice(0, 120))
  }
  if (artifacts.enableAttempted) {
    attempt("stop", rootCommand(["systemctl", "stop", names.unit]), true)
    attempt("disable", rootCommand(["systemctl", "disable", names.unit]), true)
    attempt("remove enable link", rootCommand(["rm", "-f", "--", names.wantsLink]))
  }
  const removals: [string, string, boolean][] = [
    ["remove unit file", names.unitFile, artifacts.unitFile],
    ["remove drop-in file", names.dropInFile, artifacts.dropInFile],
    ["remove drop-in directory", names.dropInDir, artifacts.dropInDir],
    ["remove installation root", names.root, artifacts.root],
    ["remove rehearsal work directory", names.work, artifacts.work],
  ]
  for (const [label, path, present] of removals) {
    if (present) attempt(label, rootCommand(["rm", "-rf", "--", path]))
  }
  errors.push(...removeAccount(plan, artifacts))
  if (artifacts.reloaded || artifacts.unitFile || artifacts.dropInDir || artifacts.enableAttempted) {
    attempt("daemon-reload", rootCommand(["systemctl", "daemon-reload"]))
  }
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

function removalState(removed: boolean) {
  return removed ? "removed" : "present"
}

async function assertTeardown(plan: ServiceAccountPlan, names: ActivationNames): Promise<ActivationTeardown> {
  const unitFileRemoved = !pathPresent(names.unitFile)
  const dropInFileRemoved = !pathPresent(names.dropInFile)
  const dropInDirRemoved = !pathPresent(names.dropInDir)
  const enableLinkRemoved = !pathPresent(names.wantsLink)
  const rootRemoved = !pathPresent(names.root)
  const workRemoved = !pathPresent(names.work)
  const userRemoved = !accountEntryPresent("passwd", plan.user)
  const groupRemoved = !accountEntryPresent("group", plan.group)
  const matches = processesMatching(executable(join(names.root, "current")))
  assert.equal(unitFileRemoved, true)
  assert.equal(dropInFileRemoved, true)
  assert.equal(dropInDirRemoved, true)
  assert.equal(enableLinkRemoved, true)
  assert.equal(rootRemoved, true)
  assert.equal(workRemoved, true)
  assert.equal(userRemoved, true)
  assert.equal(groupRemoved, true)
  assert.deepEqual(matches, [])
  await assertListenerClosed("Listener still reachable after systemd activation teardown")
  const active = run("systemctl", ["is-active", names.unit])
  const activeState = active.output.trim()
  assert.notEqual(active.status, 0)
  assert.notEqual(activeState, "active")
  const load = run("systemctl", ["show", "--no-pager", "-p", "LoadState", "--value", names.unit])
  assert.equal(load.status, 0)
  const loadState = load.output.trim()
  assert.equal(loadState, "not-found")
  return {
    unit: removalState(unitFileRemoved && loadState === "not-found"),
    dropIn: removalState(dropInFileRemoved && dropInDirRemoved),
    enableLink: removalState(enableLinkRemoved),
    root: removalState(rootRemoved),
    work: removalState(workRemoved),
    account: removalState(userRemoved),
    group: removalState(groupRemoved),
    process: matches.length === 0 ? "none" : "present",
    listener: "closed",
    loadState,
    activeState,
  }
}

interface ActivationContextSeed {
  names: ActivationNames
  account: ProvisionedAccount
  unitText: string
  version: string
  artifacts: ActivationArtifacts
}

function activationContext(seed: ActivationContextSeed): ActivationContext {
  const { names, account, unitText, version, artifacts } = seed
  const state = join(names.root, "state")
  return {
    names, root: names.root, state, executable: executable(join(names.root, "current")),
    unitText, unitDigest: digestText(unitText), dropInDigest: digestText(fixtureDropIn()),
    identity: account.identity, uid: account.uid, gid: account.gid, bundleVersion: version, artifacts,
  }
}

export async function rehearseSystemdActivation(bundleDir: string) {
  const manifest = await verifyBundle(bundleDir)
  const plan = serviceAccountPlan()
  const names = activationNames(process.pid)
  assertTargetsAbsent(names)
  const prerequisites = probePrerequisites()
  assertAccountAbsent(plan)
  const state = join(names.root, "state")
  const artifacts: ActivationArtifacts = {
    root: false, work: false, unitFile: false, dropInDir: false, dropInFile: false, enableAttempted: false, reloaded: false,
    accountGroup: false, accountUser: false,
  }
  const scratch = mkdtempSync(join(tmpdir(), "aboiteau-activation-"))
  let failed = false
  let failure: unknown
  let receipt: { systemdActivation: ActivationReceiptBody } | undefined
  try {
    const account = provisionAccount(plan, artifacts)
    const unitText = renderUnit({
      root: names.root, user: account.identity.user, group: account.identity.group, statePath: state,
    })
    assert.deepEqual(unitFindings(unitText, {
      executable: executable(join(names.root, "current")), workingDirectory: state, statePath: state,
    }), [])
    const guard = join(scratch, "deny")
    buildGuard(guard)
    const guardDigest = fingerprint(guard)
    const binaryDigest = fingerprint(executable(bundleDir))
    checked("create installation root", rootCommand([
      "install", "-d", "-m", "0700", "-o", account.identity.user, "-g", account.identity.group, names.root,
    ]))
    artifacts.root = true
    const context = activationContext({ names, account, unitText, version: manifest.version, artifacts })
    const output = installStagedBundle(context, { bundleDir, guard, guardDigest, binaryDigest })
    const installReceipt: unknown = JSON.parse(output)
    assert.deepEqual(installReceiptFindings(installReceipt, manifest.version), [])
    const profile = installFixtureProfile(context, scratch)
    setupSystemdUnit(context, scratch)
    await enableAndStart(context)
    receipt = await runLifecycle(context, prerequisites, profile)
  } catch (error) {
    failed = true
    failure = error
  }
  const cleanupErrors = cleanupActivation(plan, names, artifacts)
  rmSync(scratch, { recursive: true, force: true })
  if (failed) {
    const message = failure instanceof Error ? failure.message : String(failure)
    throw new Error(cleanupErrors.length > 0 ? message + "; cleanup: " + cleanupErrors.join("; ") : message)
  }
  if (cleanupErrors.length > 0) throw new Error("Systemd activation cleanup failed: " + cleanupErrors.join("; "))
  if (receipt === undefined) throw new Error("Systemd activation produced no receipt")
  const teardown = await assertTeardown(plan, names)
  return { systemdActivation: { ...receipt.systemdActivation, teardown } }
}
