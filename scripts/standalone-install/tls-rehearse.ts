import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { RATE_LIMIT_MAX } from "../../src/rate-limit"
import { serviceAccountPlan, type ServiceAccountPlan } from "./account"
import { parseProcStatus } from "./activation"
import {
  accountEntryText, checked, initialAccountState, privilegedStat,
  privilegedStatIfPresent, provisionAccount, removeAccount, type AccountOps, type AccountState, type CommandResult,
} from "./activation-host"
import { installReceiptFindings } from "./activation"
import { caddyRelease, hostCaddyArch, type CaddyRelease } from "./caddy-release"
import { fixtureConversationKey, fixtureEnvironment, writeFixtureProfile, type FixtureProfile } from "./fixture"
import { executable } from "./invoke"
import { verifyBundle } from "./manifest"
import {
  caConfig, internalOrigin, serverConfig, subjectAltNameFindings, tlsBind, tlsCertificatePath, tlsDirectory,
  tlsInstalledFindings, tlsKeyPath, tlsOrigin, tlsRehearsalNames, type TlsRehearsalNames,
} from "./tls"
import { assertPortClosed, tcpOpen, tlsRequest } from "./tls-probes"
import { probeAcceptedWorkAndRateLimit, probeLogLeakage, probeRefusals, probeStreaming } from "./tls-checks"

interface Capture { text(): string; done: Promise<void> }
interface Running {
  service?: Child
  serviceOut?: Capture
  serviceErr?: Capture
  serviceStopped: boolean
  serviceExit?: number | "timeout"
  caddyChild?: Child
  caddyOut?: Capture
  caddyErr?: Capture
  caddyPid?: number
  caddyStopped: boolean
  caddyExit?: number | "timeout"
}
interface Artifacts {
  etc: boolean
  work: boolean
  certificate: boolean
  key: boolean
  plan: ServiceAccountPlan
  account: AccountState
  identity?: { user: string; group: string; uid: number; gid: number }
}
interface Context {
  names: TlsRehearsalNames
  scratch: string
  installRoot: string
  state: string
  profile: FixtureProfile
  caPath: string
  ops: AccountOps
  artifacts: Artifacts
  running: Running
}
type Child = ReturnType<typeof Bun.spawn>

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number) {
  return new Promise<void>(done => setTimeout(done, ms))
}

async function race<T>(promise: Promise<T>, fallback: T, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<T>(done => { timer = setTimeout(() => done(fallback), ms) })])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

function run(program: string, args: string[]): CommandResult {
  try {
    const result = Bun.spawnSync([program, ...args], { stdout: "pipe", stderr: "pipe" })
    return { status: result.exitCode, output: (result.stdout.toString() + result.stderr.toString()).trim().slice(0, 8000) }
  } catch { return { status: null, output: "unavailable" } }
}

function rootCommand(args: string[]) {
  return run("sudo", ["-n", ...args])
}

function accountEntry(database: "passwd" | "group", name: string) {
  return run("getent", [database, name])
}

type ChildStdout = ReturnType<typeof Bun.spawn>["stdout"]

function capture(stream: ChildStdout): Capture {
  let text = ""
  const decoder = new TextDecoder()
  const done = (async () => {
    if (stream === undefined || typeof stream === "number") return
    const reader = stream.getReader()
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        text += decoder.decode(chunk.value, { stream: true })
      }
    } catch { /* pipe closed with the process */ }
    text += decoder.decode()
  })()
  return { text: () => text, done }
}

function pathPresent(path: string) {
  try { lstatSync(path); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function assertPrerequisites(context: Context) {
  if (process.platform !== "linux" || process.getuid?.() === 0) {
    throw new Error("Run unprivileged on Linux: tls-rehearse.ts BUNDLE CADDY")
  }
  const sudo = run("sudo", ["-n", "true"])
  if (sudo.status !== 0) throw new Error("TLS rehearsal requires passwordless sudo for its temporary root setup")
  const conflicts = ["/etc/aboiteau", context.names.work].filter(pathPresent)
  if (accountEntryText(context.ops, "passwd", context.names.user) !== undefined) conflicts.push("passwd:" + context.names.user)
  if (accountEntryText(context.ops, "group", context.names.group) !== undefined) conflicts.push("group:" + context.names.group)
  if (conflicts.length > 0) throw new Error("Refusing TLS rehearsal; pre-existing paths or accounts: " + conflicts.join(", "))
}

async function assertPortsFree() {
  await assertPortClosed(8443, "Cannot start TLS rehearsal: 127.0.0.1:8443 is already listening")
  await assertPortClosed(8787, "Cannot start TLS rehearsal: 127.0.0.1:8787 is already listening")
  await assertPortClosed(2019, "Cannot start TLS rehearsal: 127.0.0.1:2019 is already listening")
}

function opensslPath() {
  const path = Bun.which("openssl")
  if (!path) throw new Error("Offline certificate generation requires openssl")
  return path
}

function generateCertificates(scratch: string) {
  const openssl = opensslPath()
  const caConf = join(scratch, "ca.cnf")
  const serverConf = join(scratch, "server.cnf")
  const caKey = join(scratch, "ca.key")
  const caCert = join(scratch, "ca.crt")
  const serverKey = join(scratch, "server.key")
  const serverCsr = join(scratch, "server.csr")
  const serverCert = join(scratch, "server.crt")
  writeFileSync(caConf, caConfig, { mode: 0o600 })
  writeFileSync(serverConf, serverConfig, { mode: 0o600 })
  checked("generate offline CA", run(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCert,
    "-config", caConf, "-days", "2", "-sha256",
  ]))
  checked("generate server key", run(openssl, [
    "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", serverKey, "-out", serverCsr, "-config", serverConf,
  ]))
  checked("sign server certificate", run(openssl, [
    "x509", "-req", "-in", serverCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", serverCert,
    "-days", "2", "-sha256", "-extfile", serverConf, "-extensions", "server_ext",
  ]))
  checked("verify offline certificate chain", run(openssl, ["verify", "-purpose", "sslserver", "-CAfile", caCert, serverCert]))
  const san = checked("inspect certificate SAN", run(openssl, ["x509", "-in", serverCert, "-noout", "-ext", "subjectAltName"]))
  const findings = subjectAltNameFindings(san.output)
  if (findings.length > 0) throw new Error(findings.join("; "))
  return { caCert, serverCert, serverKey }
}

function prepareAccount(context: Context) {
  const { names, ops, artifacts } = context
  const account = provisionAccount(artifacts.plan, artifacts.account, ops)
  artifacts.identity = { user: names.user, group: names.group, uid: account.uid, gid: account.gid }
  return account
}

function installCertificates(context: Context) {
  const { scratch, ops, artifacts } = context
  const identity = artifacts.identity
  if (!identity) throw new Error("Missing TLS rehearsal account")
  const generated = generateCertificates(scratch)
  artifacts.etc = true
  checked("create certificate root", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", "/etc/aboiteau"]))
  checked("create certificate directory", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", tlsDirectory]))
  artifacts.certificate = true
  artifacts.key = true
  checked("install certificate", rootCommand([
    "install", "-m", "0644", "-o", "root", "-g", "root", "--", generated.serverCert, tlsCertificatePath,
  ]))
  checked("install private key", rootCommand([
    "install", "-m", "0640", "-o", "root", "-g", identity.group, "--", generated.serverKey, tlsKeyPath,
  ]))
  const stats = {
    root: privilegedStat(ops.root, "/etc/aboiteau"),
    directory: privilegedStat(ops.root, tlsDirectory),
    certificate: privilegedStat(ops.root, tlsCertificatePath),
    key: privilegedStat(ops.root, tlsKeyPath),
  }
  const findings = tlsInstalledFindings(stats, identity.gid)
  if (findings.length > 0) throw new Error("Unsafe installed TLS files: " + findings.join("; "))
  return generated
}

function stageCaddy(context: Context, caddyPath: string, configSource: string) {
  const { names, artifacts } = context
  const identity = artifacts.identity
  if (!identity) throw new Error("Missing TLS rehearsal account")
  artifacts.work = true
  checked("create Caddy work directory", rootCommand(["install", "-d", "-m", "0755", "-o", "root", "-g", "root", names.work]))
  checked("install pinned Caddy binary", rootCommand([
    "install", "-m", "0755", "-o", "root", "-g", "root", "--", caddyPath, names.caddy,
  ]))
  checked("install product Caddyfile", rootCommand([
    "install", "-m", "0644", "-o", "root", "-g", "root", "--", configSource, names.config,
  ]))
  checked("create Caddy home", rootCommand(["install", "-d", "-m", "0700", "-o", identity.user, "-g", identity.group, names.home]))
  checked("verify installed Caddyfile", rootCommand(["cmp", "-s", "--", configSource, names.config]))
}

function installBundle(bundle: string, context: Context) {
  const binary = executable(bundle)
  const env = { PATH: "/usr/bin:/bin", HOME: context.scratch, TMPDIR: context.scratch, BUN_INSTALL_CACHE_DIR: context.scratch, XDG_CACHE_HOME: context.scratch }
  const previous = process.umask(0o077)
  let result
  try {
    result = Bun.spawnSync([binary, "install", context.installRoot, bundle], {
      cwd: context.scratch, env, stdout: "pipe", stderr: "pipe",
    })
  } finally { process.umask(previous) }
  if (result.exitCode !== 0) throw new Error("Packaged install failed: " + result.stderr.toString().trim().slice(0, 240))
  return result.stdout.toString().trim()
}

function startService(context: Context) {
  const cwd = join(context.scratch, "service-home")
  mkdirSync(cwd, { mode: 0o700 })
  const env = { HOME: cwd, TMPDIR: cwd, STATE_DIRECTORY: context.state, [fixtureEnvironment]: "1" }
  const previous = process.umask(0o077)
  let child: Child
  try {
    child = Bun.spawn([executable(join(context.installRoot, "current"))], {
      cwd, env, stdout: "pipe", stderr: "pipe",
    })
  } finally { process.umask(previous) }
  const serviceOut = capture(child.stdout)
  const serviceErr = capture(child.stderr)
  context.running.service = child
  context.running.serviceOut = serviceOut
  context.running.serviceErr = serviceErr
  return { child, serviceOut, serviceErr }
}

async function waitServiceStarted(child: Child, out: Capture, err: Capture) {
  const deadline = Date.now() + 10000
  for (;;) {
    if (out.text().includes("\n")) {
      const line = out.text().split("\n")[0] ?? ""
      return JSON.parse(line) as Record<string, unknown>
    }
    if (child.exitCode !== null) throw new Error("Service exited before listening: " + err.text().slice(0, 240))
    if (Date.now() >= deadline) throw new Error("Service did not report listening within 10s")
    await sleep(25)
  }
}

function spawnCaddy(context: Context) {
  const { names, artifacts, running } = context
  const identity = artifacts.identity
  if (!identity) throw new Error("Missing TLS rehearsal account")
  running.caddyChild = Bun.spawn([
    "sudo", "-n", "-u", identity.user, "--", "/usr/bin/env", "-i",
    "PATH=/usr/bin:/bin", "HOME=" + names.home, "TMPDIR=" + names.home,
    "XDG_CONFIG_HOME=" + names.home, "XDG_DATA_HOME=" + names.home,
    names.caddy, "run", "--config", names.config, "--adapter", "caddyfile",
  ], { cwd: names.work, stdout: "pipe", stderr: "pipe" })
  running.caddyOut = capture(running.caddyChild.stdout)
  running.caddyErr = capture(running.caddyChild.stderr)
}

function processesByUid(uid: number) {
  const pids: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const status = parseProcStatus(readFileSync("/proc/" + entry + "/status", "utf8"))
      if (Number((status.Uid ?? "").split(/\s+/)[0]) === uid) pids.push(Number(entry))
    } catch { /* process exited during scan */ }
  }
  return pids
}

function caddyProcessPids(caddyPath: string, uid: number) {
  const pids: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cmdline = readFileSync("/proc/" + entry + "/cmdline", "utf8")
      if (cmdline.split("\0")[0] !== caddyPath) continue
      const status = parseProcStatus(readFileSync("/proc/" + entry + "/status", "utf8"))
      if (Number((status.Uid ?? "").split(/\s+/)[0]) === uid) pids.push(Number(entry))
    } catch { /* process exited during scan */ }
  }
  return pids
}

async function caddyHealth(caPath: string) {
  try {
    const health = await tlsRequest({ path: "/health", ca: readFileSync(caPath, "utf8") })
    return health.status === 200 && health.body === "ok" ? "ok" : "health " + health.status
  } catch (error) { return message(error) }
}

async function observeCaddy(context: Context, uid: number) {
  const pids = caddyProcessPids(context.names.caddy, uid)
  if (pids.length > 1) throw new Error("Multiple Caddy processes started")
  const pid = pids[0]
  if (pid === undefined) return { detail: "not-running" }
  const health = await caddyHealth(context.caPath)
  return health === "ok" ? { pid, detail: "ok" } : { detail: health }
}

async function waitCaddyReady(context: Context) {
  const identity = context.artifacts.identity
  if (!identity) throw new Error("Missing TLS rehearsal account")
  const deadLine = Date.now() + 10000
  for (;;) {
    const observed = await observeCaddy(context, identity.uid)
    if (observed.pid !== undefined) return observed.pid
    const child = context.running.caddyChild
    if (child && child.exitCode !== null) {
      throw new Error("Caddy exited before serving TLS: " + (context.running.caddyErr?.text() ?? "").slice(0, 240))
    }
    if (Date.now() >= deadLine) throw new Error("Caddy did not become ready: " + observed.detail)
    await sleep(100)
  }
}

async function settleCaptures(...captures: (Capture | undefined)[]) {
  const pending = captures.filter((entry): entry is Capture => entry !== undefined).map(entry => entry.done.catch(() => {}))
  await Promise.race([Promise.all(pending), sleep(1000)])
}

async function stopService(context: Context) {
  const { running } = context
  if (running.serviceStopped) return
  running.serviceStopped = true
  const child = running.service
  if (!child) return
  child.kill("SIGTERM")
  const code = await race<number | "timeout">(child.exited, "timeout", 8000)
  if (code === "timeout") { child.kill("SIGKILL"); await child.exited }
  running.serviceExit = code
  await settleCaptures(running.serviceOut, running.serviceErr)
}

async function waitNoCaddyProcesses(caddyPath: string, uid: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (caddyProcessPids(caddyPath, uid).length === 0) return true
    if (Date.now() >= deadline) return false
    await sleep(50)
  }
}

async function terminateCaddyProcesses(names: TlsRehearsalNames, uid: number) {
  let pids = caddyProcessPids(names.caddy, uid)
  for (const pid of pids) rootCommand(["kill", "-TERM", String(pid)])
  if (pids.length === 0 || await waitNoCaddyProcesses(names.caddy, uid, 5000)) return
  pids = caddyProcessPids(names.caddy, uid)
  for (const pid of pids) rootCommand(["kill", "-KILL", String(pid)])
  await waitNoCaddyProcesses(names.caddy, uid, 3000)
}

async function stopCaddy(context: Context) {
  const { running, names, artifacts } = context
  if (running.caddyStopped) return
  running.caddyStopped = true
  const child = running.caddyChild
  if (child) {
    if (artifacts.identity) await terminateCaddyProcesses(names, artifacts.identity.uid)
    const code = await race<number | "timeout">(child.exited, "timeout", 5000)
    if (code === "timeout") { child.kill("SIGKILL"); await child.exited }
    running.caddyExit = code
  }
  await settleCaptures(running.caddyOut, running.caddyErr)
}

async function stopAll(context: Context, errors: string[]) {
  try { await stopService(context) }
  catch (error) { errors.push("stop service: " + message(error)) }
  try { await stopCaddy(context) }
  catch (error) { errors.push("stop Caddy: " + message(error)) }
}

async function cleanRootPaths(context: Context, errors: string[]) {
  const { artifacts, ops } = context
  if (artifacts.certificate || artifacts.key) {
    const result = rootCommand(["rm", "-f", "--", tlsCertificatePath, tlsKeyPath])
    if (result.status !== 0) errors.push("remove TLS files: " + result.output.slice(0, 120))
    artifacts.certificate = false
    artifacts.key = false
  }
  if (artifacts.etc) {
    for (const directory of [tlsDirectory, "/etc/aboiteau"]) {
      const present = privilegedStatIfPresent(ops.root, directory)
      if (!present) continue
      const result = rootCommand(["rmdir", "--", directory])
      if (result.status !== 0) errors.push("remove directory " + directory + ": " + result.output.slice(0, 120))
    }
    artifacts.etc = false
  }
  if (artifacts.work) {
    const result = rootCommand(["rm", "-rf", "--", context.names.work])
    if (result.status !== 0) errors.push("remove Caddy work tree: " + result.output.slice(0, 120))
    artifacts.work = false
  }
}

function cleanAccount(context: Context, errors: string[]) {
  const { artifacts, ops, names } = context
  const identity = artifacts.identity
  if (!identity) return
  if (processesByUid(identity.uid).length > 0) {
    errors.push("refusing account removal while processes remain for " + identity.user)
    return
  }
  errors.push(...removeAccount(artifacts.plan, artifacts.account, ops))
  try {
    if (accountEntryText(ops, "passwd", names.user) !== undefined) errors.push("service user remains: " + names.user)
    if (accountEntryText(ops, "group", names.group) !== undefined) errors.push("service group remains: " + names.group)
  } catch (error) { errors.push("verify account removal: " + message(error)) }
}

interface Teardown {
  certificate: string
  privateKey: string
  certificateDirectory: string
  workTree: string
  account: string
  group: string
  process: string
  caddyPort: string
  servicePort: string
  adminPort: string
}

function inspectPathAbsent(context: Context, path: string, errors: string[]) {
  try { return privilegedStatIfPresent(context.ops.root, path) === undefined }
  catch (error) { errors.push("inspect " + path + ": " + message(error)); return false }
}

function localPathAbsent(path: string, errors: string[]) {
  try { return !pathPresent(path) }
  catch (error) { errors.push("inspect " + path + ": " + message(error)); return false }
}

function accountEntryAbsent(context: Context, database: "passwd" | "group", name: string, errors: string[]) {
  try { return accountEntryText(context.ops, database, name) === undefined }
  catch (error) { errors.push("inspect " + database + " entry: " + message(error)); return false }
}

function accountChecks(context: Context, errors: string[]) {
  const identity = context.artifacts.identity
  if (!identity) return { accountGone: true, groupGone: true, noProcess: true }
  return {
    accountGone: accountEntryAbsent(context, "passwd", context.names.user, errors),
    groupGone: accountEntryAbsent(context, "group", context.names.group, errors),
    noProcess: processesByUid(identity.uid).length === 0,
  }
}

function pathState(ok: boolean) { return ok ? "removed" : "present" }
function portState(ok: boolean) { return ok ? "closed" : "open" }
function processState(ok: boolean) { return ok ? "none" : "present" }

async function inspectTeardown(context: Context, errors: string[]): Promise<Teardown> {
  const { names } = context
  const caddyClosed = !(await tcpOpen(8443))
  const serviceClosed = !(await tcpOpen(8787))
  const adminClosed = !(await tcpOpen(2019))
  const { accountGone, groupGone, noProcess } = accountChecks(context, errors)
  const certGone = inspectPathAbsent(context, tlsCertificatePath, errors)
  const keyGone = inspectPathAbsent(context, tlsKeyPath, errors)
  const tlsDirectoryGone = inspectPathAbsent(context, tlsDirectory, errors)
  const rootDirectoryGone = inspectPathAbsent(context, "/etc/aboiteau", errors)
  const directoryGone = tlsDirectoryGone && rootDirectoryGone
  const workGone = localPathAbsent(names.work, errors)
  const checks: [boolean, string][] = [
    [certGone, "TLS certificate remains after teardown"], [keyGone, "TLS private key remains after teardown"],
    [directoryGone, "TLS certificate directory remains after teardown"], [workGone, "Caddy work tree remains after teardown"],
    [accountGone, "rehearsal user remains after teardown"], [groupGone, "rehearsal group remains after teardown"],
    [noProcess, "rehearsal account process remains after teardown"], [caddyClosed, "TLS listener 8443 still open after teardown"],
    [serviceClosed, "service listener 8787 still open after teardown"], [adminClosed, "Caddy admin port 2019 still open"],
  ]
  for (const [passed, failure] of checks) if (!passed) errors.push(failure)
  return {
    certificate: pathState(certGone), privateKey: pathState(keyGone),
    certificateDirectory: pathState(directoryGone), workTree: pathState(workGone),
    account: pathState(accountGone), group: pathState(groupGone),
    process: processState(noProcess), caddyPort: portState(caddyClosed),
    servicePort: portState(serviceClosed), adminPort: portState(adminClosed),
  }
}

async function cleanup(context: Context, errors: string[]) {
  await stopAll(context, errors)
  try { cleanRootPaths(context, errors) }
  catch (error) { errors.push("cleanup root paths: " + message(error)) }
  try { cleanAccount(context, errors) }
  catch (error) { errors.push("cleanup account: " + message(error)) }
  try { return await inspectTeardown(context, errors) }
  catch (error) {
    errors.push("inspect teardown: " + message(error))
    return {
      certificate: "unknown", privateKey: "unknown", certificateDirectory: "unknown", workTree: "unknown",
      account: "unknown", group: "unknown", process: "unknown", caddyPort: "unknown", servicePort: "unknown", adminPort: "unknown",
    }
  }
}

function leakedSecret(text: string, secrets: string[]) {
  for (const secret of secrets) if (text.includes(secret)) return true
  return false
}

function assertNoLeak(label: string, logs: string, secrets: string[]) {
  if (leakedSecret(logs, secrets)) throw new Error(label + " output leaked a request secret or path")
}

function caddyLogStatus(logs: string) {
  return logs.includes("redirected default logger") ? "discarded-after-startup" : "unexpected"
}

function assertLogsClean(context: Context, marker: string) {
  const caddyLogs = (context.running.caddyOut?.text() ?? "") + "\n" + (context.running.caddyErr?.text() ?? "")
  const serviceLogs = (context.running.serviceOut?.text() ?? "") + "\n" + (context.running.serviceErr?.text() ?? "")
  const secrets = [
    marker, fixtureConversationKey(), context.profile.developerToken, context.profile.readerToken,
    "Bearer ", "api/conversations", "synthetic prompt",
  ]
  assertNoLeak("Caddy", caddyLogs, secrets)
  assertNoLeak("Service", serviceLogs, secrets)
  if (/http\.log\.access/.test(caddyLogs)) throw new Error("Caddy emitted an access log record")
  return { caddy: caddyLogStatus(caddyLogs), accessLog: "none", service: "sanitized-lifecycle-and-trace" }
}

function caddyHomeFindings(context: Context, errors: string[]) {
  const result = rootCommand(["find", context.names.home, "-mindepth", "1", "-maxdepth", "4", "-printf", "%P\n"])
  if (result.status !== 0) { errors.push("inspect Caddy home: " + result.output.slice(0, 120)); return [] }
  const files = result.output.split("\n").filter(Boolean)
  for (const file of files) {
    if (file.endsWith("autosave.json")) errors.push("Caddy persisted configuration: " + file)
    if (file.endsWith(".log") || file.includes("access")) errors.push("Caddy wrote a log file: " + file)
  }
  return files
}

function assertCaddyIdentity(context: Context, pid: number) {
  const identity = context.artifacts.identity
  if (!identity) throw new Error("Missing TLS rehearsal account")
  const status = parseProcStatus(readFileSync("/proc/" + pid + "/status", "utf8"))
  assert.equal((status.Uid ?? "").split(/\s+/)[0], String(identity.uid))
  assert.equal((status.Gid ?? "").split(/\s+/)[0], String(identity.gid))
  assert.notEqual(identity.uid, 0)
  const cmdline = readFileSync("/proc/" + pid + "/cmdline", "utf8")
  assert.equal(cmdline.split("\0")[0], context.names.caddy)
}

interface RehearsalInputs {
  bundle: string
  caddy: string
  manifest: Awaited<ReturnType<typeof verifyBundle>>
  release: CaddyRelease
}
interface ProbeResults {
  work: { conversation: string; turnID: string; reader: Record<string, string> }
  streaming: { heartbeatMs: number; disconnect: string }
  logs: { caddy: string; accessLog: string; service: string }
  homeFiles: string[]
}

async function pinnedInputs(bundleDir: string, caddyPath: string): Promise<RehearsalInputs> {
  const bundle = resolve(bundleDir)
  const caddy = resolve(caddyPath)
  if (process.platform !== "linux" || process.getuid?.() === 0) {
    throw new Error("Run unprivileged on Linux: tls-rehearse.ts BUNDLE CADDY")
  }
  const manifest = await verifyBundle(bundle)
  const release = caddyRelease(hostCaddyArch())
  const version = Bun.spawnSync([caddy, "version"], { stdout: "pipe", stderr: "pipe" })
  if (version.exitCode !== 0 || !version.stdout.toString().trim().startsWith("v" + release.version)) {
    throw new Error("Caddy binary does not match pinned version " + release.version)
  }
  return { bundle, caddy, manifest, release }
}

async function setupRehearsal(context: Context, inputs: RehearsalInputs, configSource: string) {
  assertPrerequisites(context)
  await assertPortsFree()
  prepareAccount(context)
  const certificates = installCertificates(context)
  context.caPath = certificates.caCert
  stageCaddy(context, inputs.caddy, configSource)
  const installOutput = installBundle(inputs.bundle, context)
  assert.deepEqual(installReceiptFindings(JSON.parse(installOutput), inputs.manifest.version), [])
  context.profile = writeFixtureProfile(context.state)
  const service = startService(context)
  const startup = await waitServiceStarted(service.child, service.serviceOut, service.serviceErr)
  assert.equal(startup.listening, "127.0.0.1:8787")
  assert.equal(startup.fixture, true)
  spawnCaddy(context)
  const pid = await waitCaddyReady(context)
  context.running.caddyPid = pid
  assertCaddyIdentity(context, pid)
}

async function runProbes(context: Context): Promise<ProbeResults> {
  const ca = readFileSync(context.caPath, "utf8")
  await probeRefusals(ca)
  const work = await probeAcceptedWorkAndRateLimit(ca, context.profile)
  const streaming = await probeStreaming(ca, work.conversation, work.turnID, work.reader)
  const marker = "leak-" + randomUUID()
  await probeLogLeakage(ca, marker)
  await stopService(context)
  assert.equal(context.running.serviceExit, 0, "service must stop with exit 0")
  await stopCaddy(context)
  const errors: string[] = []
  const logs = assertLogsClean(context, marker)
  const homeFiles = caddyHomeFindings(context, errors)
  await assertPortClosed(8443, "TLS listener still open after stop")
  await assertPortClosed(8787, "service listener still open after stop")
  await assertPortClosed(2019, "Caddy admin port still open")
  if (errors.length > 0) throw new Error(errors.join("; "))
  return { work, streaming, logs, homeFiles }
}

function buildReceipt(context: Context, release: CaddyRelease, probe: ProbeResults, teardown: Teardown) {
  return {
    tlsListener: {
      origin: tlsOrigin, bind: tlsBind, upstream: internalOrigin,
      certificate: { path: tlsCertificatePath, san: "DNS:localhost", mode: "0644 root:root" },
      privateKey: { path: tlsKeyPath, mode: "0640 root:" + context.names.group },
      caddy: {
        version: release.version, arch: release.arch, archiveSha256: release.sha256, archiveSha512: release.sha512,
        account: "dedicated-temporary-unprivileged", uid: context.artifacts.identity?.uid, gid: context.artifacts.identity?.gid,
      },
      trust: { offlineCa: "accepted", withoutCa: "rejected" },
      origins: { exact: "200", absent: "200", foreign: "403-empty", plainHttpOnTlsPort: "400-no-redirect" },
      addressClaims: "403-empty", adminEndpoint: "disabled", adminPort: "closed",
      sse: { connected: true, heartbeats: true, heartbeatMs: probe.streaming.heartbeatMs, disconnect: probe.streaming.disconnect },
      rateLimit: {
        credentialScope: "per-bearer", limit: RATE_LIMIT_MAX, limited: 429,
        separateCredential: 200, clientAddress: "untrusted",
      },
      logs: probe.logs, homeFiles: probe.homeFiles.filter(file => !file.endsWith("/")),
    },
    teardown,
  }
}

async function failWithCleanup(context: Context, failure: unknown): Promise<never> {
  const cleanupErrors: string[] = []
  const teardown = await cleanup(context, cleanupErrors)
  rmSync(context.scratch, { recursive: true, force: true })
  const details = [...cleanupErrors]
  if (details.length > 0) details.push("teardown: " + JSON.stringify(teardown))
  const caddyLogs = (context.running.caddyErr?.text() ?? "").trim().slice(0, 240)
  if (caddyLogs) details.push("caddy: " + caddyLogs)
  throw new Error(message(failure) + (details.length > 0 ? "; cleanup: " + details.join("; ") : ""))
}

async function rehearse(bundleDir: string, caddyPath: string) {
  const inputs = await pinnedInputs(bundleDir, caddyPath)
  const configSource = resolve(import.meta.dir, "../../deploy/standalone/Caddyfile")
  const scratch = mkdtempSync(join(tmpdir(), "aboiteau-tls-"))
  const names = tlsRehearsalNames(process.pid)
  const artifacts: Artifacts = {
    etc: false, work: false, certificate: false, key: false,
    plan: serviceAccountPlan(names.user, names.group), account: initialAccountState(),
  }
  const context: Context = {
    names, scratch, installRoot: join(scratch, "install-root"), state: join(scratch, "install-root", "state"),
    profile: { developerToken: "", readerToken: "" }, caPath: join(scratch, "ca.crt"),
    ops: { root: rootCommand, entry: accountEntry }, artifacts,
    running: { serviceStopped: false, caddyStopped: false },
  }
  let failure: unknown
  let receipt: Record<string, unknown> | undefined
  try {
    await setupRehearsal(context, inputs, configSource)
    const probe = await runProbes(context)
    const errors: string[] = []
    const teardown = await cleanup(context, errors)
    if (errors.length > 0) throw new Error("TLS rehearsal cleanup failed: " + errors.join("; "))
    receipt = buildReceipt(context, inputs.release, probe, teardown)
  } catch (error) { failure = error }
  if (failure !== undefined) await failWithCleanup(context, failure)
  rmSync(scratch, { recursive: true, force: true })
  if (!receipt) throw new Error("TLS rehearsal produced no receipt")
  return receipt
}

const [, , bundle, caddy, extra] = process.argv
if (import.meta.main) {
  if (!bundle || !caddy || extra !== undefined) throw new Error("Usage: tls-rehearse.ts BUNDLE CADDY")
  const result = await rehearse(bundle, caddy)
  console.log(JSON.stringify(result))
}
