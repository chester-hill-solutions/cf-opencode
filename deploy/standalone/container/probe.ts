import { randomUUID } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, readdir, readFile, writeFile } from "node:fs/promises"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { join } from "node:path"

// Container-local qualification probe. Runs inside the container over
// loopback only, reads the ephemeral synthetic profile without printing it and
// emits sanitized booleans/statuses only. Never logs credentials.
const AUTHORITY = "127.0.0.1:8787"
const ORIGIN = "http://" + AUTHORITY
const INSTALL_ROOT = "/data/aboiteau"
const STATE_DIR = join(INSTALL_ROOT, "state")
const DATABASE = join(STATE_DIR, "workspace-tools.sqlite")
const PROFILE = join(STATE_DIR, "fixture-binding.json")
const REFERENCE = "/data/railway-qualification.json"
const CONVERSATION = "/api/conversations/" + encodeURIComponent("tenant:rehearsal:agent:default:portable:session")
const APP_UID = 10001
const APP_GID = 10001
const LISTENER = "0100007F:2253"
const EXPECTED_LISTENERS = ["tcp4:" + LISTENER]
const SOCKET_TABLES: readonly [string, "tcp4" | "tcp6" | "udp4" | "udp6"][] = [
  ["/proc/net/tcp", "tcp4"],
  ["/proc/net/tcp6", "tcp6"],
  ["/proc/net/udp", "udp4"],
  ["/proc/net/udp6", "udp6"],
]
const CLAIM_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "origin", "host"]

type Profile = { developerToken: string; readerToken: string }
type Reply = { status: number; contentType: string; body: string }
type Reference = { turnID: string; inode: string }
type SseResult = { status: number; contentType: string; connected: boolean }

function assertProfile(value: unknown): Profile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid fixture profile")
  const record = value as Record<string, unknown>
  if (Object.keys(record).sort().join(",") !== "developerToken,readerToken") throw new Error("Invalid fixture profile")
  const { developerToken, readerToken } = record
  if (typeof developerToken !== "string" || typeof readerToken !== "string" ||
    developerToken.length < 32 || readerToken.length < 32 || developerToken === readerToken) {
    throw new Error("Invalid fixture profile")
  }
  return { developerToken, readerToken }
}

function send(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { method = "GET", headers = {}, body } = options
  return new Promise<{ status: number; contentType: string; response: IncomingMessage }>((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1", port: 8787, path, method, agent: false,
      headers: { host: AUTHORITY, ...headers },
    }, response => resolve({
      status: response.statusCode ?? 0,
      contentType: String(response.headers["content-type"] ?? ""),
      response,
    }))
    request.on("error", reject)
    request.setTimeout(3000, () => request.destroy(new Error("Probe timed out")))
    request.end(body)
  })
}

function collect(response: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    let body = ""
    response.setEncoding("utf8")
    response.on("data", (chunk: string) => { body += chunk })
    response.on("error", reject)
    response.on("end", () => resolve(body))
  })
}

async function request(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  const { status, contentType, response } = await send(path, options)
  return { status, contentType, body: await collect(response) }
}

function waitForConnected(response: IncomingMessage, status: number, contentType: string) {
  return new Promise<SseResult>((resolve, reject) => {
    let body = ""
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (connected: boolean) => {
      if (timer) clearTimeout(timer)
      response.destroy()
      resolve({ status, contentType, connected })
    }
    timer = setTimeout(() => finish(false), 5000)
    response.setEncoding("utf8")
    response.on("data", (chunk: string) => {
      body += chunk
      if (body.includes(": connected")) finish(true)
    })
    response.on("end", () => finish(body.includes(": connected")))
    response.on("error", error => { if (timer) clearTimeout(timer); reject(error) })
  })
}

function sseProbe(headers: Record<string, string>) {
  return new Promise<SseResult>((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1", port: 8787, path: CONVERSATION + "/events", method: "GET", agent: false,
      headers: { host: AUTHORITY, ...headers },
    }, response => {
      const status = response.statusCode ?? 0
      const contentType = String(response.headers["content-type"] ?? "")
      if (status !== 200 || contentType !== "text/event-stream") {
        collect(response).then(() => resolve({ status, contentType, connected: false }), reject)
        return
      }
      waitForConnected(response, status, contentType).then(resolve, reject)
    })
    request.on("error", reject)
    request.setTimeout(6000, () => request.destroy(new Error("SSE probe timed out")))
    request.end()
  })
}

function json(body: string): unknown {
  try { return JSON.parse(body) } catch { return undefined }
}

function field(status: string, name: string) {
  return status.split("\n").find(line => line.startsWith(name + ":"))?.split(":")[1]?.trim() ?? ""
}

function modeOf(entry: Stats) {
  return entry.mode & 0o7777
}

function ownedByApp(entry: Stats) {
  return entry.uid === APP_UID && entry.gid === APP_GID
}

function privateDirectory(entry: Stats) {
  return entry.isDirectory() && ownedByApp(entry) && modeOf(entry) === 0o700
}

function privateFile(entry: Stats) {
  return entry.isFile() && entry.nlink === 1 && ownedByApp(entry) && modeOf(entry) === 0o600
}

async function processChecks() {
  const status = await readFile("/proc/1/status", "utf8")
  const uid = field(status, "Uid").split(/\s+/)
  const gid = field(status, "Gid").split(/\s+/)
  const umask = field(status, "Umask")
  const cmdline = (await readFile("/proc/1/cmdline")).toString("utf8").split("\0").filter(Boolean)
  const lock = await readFile(join(STATE_DIR, "serve.lock"), "utf8").catch(() => "")
  const uidMatches = uid.every(value => Number(value) === APP_UID)
  const gidMatches = gid.every(value => Number(value) === APP_GID)
  const privateUmask = umask === "0077"
  const directExec = cmdline.length === 1 && (cmdline[0]?.endsWith("/current/bin/aboiteau") ?? false)
  const lockNamesPid1 = Number(lock.split(" ")[0]) === 1
  const ok = [uidMatches, gidMatches, privateUmask, directExec, lockNamesPid1].every(Boolean)
  return {
    ok,
    value: {
      pid1UidMatches: uidMatches, pid1GidMatches: gidMatches, pid1PrivateUmask: privateUmask,
      pid1DirectProductExec: directExec, lockNamesPid1: lockNamesPid1,
    },
  }
}

function optionalFile(path: string) {
  return lstat(path).catch(() => undefined)
}

async function databasePrivate() {
  const paths = [DATABASE, DATABASE + "-journal", DATABASE + "-wal", DATABASE + "-shm"]
  const checks = await Promise.all(paths.map(async path => {
    const entry = await optionalFile(path)
    return entry === undefined || privateFile(entry)
  }))
  return checks.every(Boolean)
}

async function stateChecks() {
  const stateDirectory = await lstat(STATE_DIR)
  const profile = await lstat(PROFILE)
  const database = await lstat(DATABASE)
  const versionEntry = await lstat(join(STATE_DIR, "data-version"))
  const versionText = await readFile(join(STATE_DIR, "data-version"), "utf8")
  const entries = await readdir(STATE_DIR)
  const entryTypes = await Promise.all(entries.map(async entry => (await lstat(join(STATE_DIR, entry))).isFile()))
  const entriesRegular = entryTypes.every(Boolean)
  const dbPrivate = await databasePrivate()
  const checks = [
    privateDirectory(stateDirectory), privateFile(profile), privateFile(database), privateFile(versionEntry),
    dbPrivate, versionText.trim() === "1", entriesRegular,
  ]
  return {
    ok: checks.every(Boolean),
    value: {
      stateDirectoryOwnerOnly: privateDirectory(stateDirectory),
      profileOwnerOnly: privateFile(profile),
      databaseOwnerOnly: privateFile(database) && dbPrivate,
      dataVersion: versionText.trim(),
      stateEntriesRegular: entriesRegular,
      stateEntryCount: entries.length,
    },
    inode: database.ino.toString(),
  }
}

async function volumeCheck() {
  const mounts = await readFile("/proc/mounts", "utf8")
  const mount = mounts.split("\n").map(line => line.split(" ")).find(parts => parts[1] === "/data")
  return { ok: Boolean(mount), value: { mountPath: "/data", mounted: Boolean(mount), filesystem: mount?.[2] ?? null } }
}

type SocketFamily = "tcp4" | "tcp6" | "udp4" | "udp6"
type SocketEntry = { local: string; state: string }

function socketEntries(text: string): SocketEntry[] {
  return text.split("\n").slice(1).flatMap(line => {
    const parts = line.trim().split(/\s+/)
    const local = parts[1]
    const state = parts[3]
    return local && state ? [{ local, state }] : []
  })
}

function socketPort(local: string) {
  const separator = local.lastIndexOf(":")
  return separator < 0 ? "" : local.slice(separator + 1)
}

function boundSockets(text: string, family: SocketFamily) {
  const entries = socketEntries(text)
  const tcp = family === "tcp4" || family === "tcp6"
  const selected = tcp
    ? entries.filter(entry => entry.state === "0A")
    : entries.filter(entry => socketPort(entry.local) !== "0000")
  return selected.map(entry => family + ":" + entry.local)
}

function readSocketTable(file: string) {
  return readFile(file, "utf8").catch(() => "")
}

async function listenerCheck() {
  const tables = await Promise.all(SOCKET_TABLES.map(async ([file, family]) => {
    const text = await readSocketTable(file)
    return [family, boundSockets(text, family)] as const
  }))
  const tcp = tables.filter(([family]) => family.startsWith("tcp")).flatMap(([, entries]) => entries)
  const udp = tables.filter(([family]) => family.startsWith("udp")).flatMap(([, entries]) => entries)
  const exactSet = [
    tcp.length === EXPECTED_LISTENERS.length,
    udp.length === 0,
    tcp.every((entry, index) => entry === EXPECTED_LISTENERS[index]),
  ].every(Boolean)
  return {
    ok: exactSet,
    value: {
      exactSet, loopbackOnly: exactSet, tcpListeners: tcp.length, udpBound: udp.length,
      count: tcp.length + udp.length,
    },
  }
}

async function platformChecks() {
  const [process, state, volume, listener] = await Promise.all([
    processChecks(), stateChecks(), volumeCheck(), listenerCheck(),
  ])
  const checks = [process.ok, state.ok, volume.ok, listener.ok]
  return {
    ok: checks.every(Boolean),
    process: process.value,
    statePrivacy: state.value,
    volume: volume.value,
    listener: listener.value,
    databaseInode: state.inode,
  }
}

async function refusalChecks() {
  const entries = await Promise.all(CLAIM_HEADERS.map(async header => {
    const reply = await request("/health", { headers: { [header]: "untrusted.invalid" } })
    return [header, reply.status] as const
  }))
  return Object.fromEntries(entries) as Record<string, number>
}

async function httpChecks(profile: Profile) {
  const reader = { authorization: "Bearer " + profile.readerToken }
  const developer = { authorization: "Bearer " + profile.developerToken, "content-type": "application/json" }
  const health = await request("/health")
  const refusals = await refusalChecks()
  const exactOrigin = await request("/health", { headers: { origin: ORIGIN } })
  const unauthorized = await request(CONVERSATION + "/events")
  const wrong = await request(CONVERSATION + "/events", { headers: { authorization: "Bearer " + "x".repeat(43) } })
  const readerPost = await request(CONVERSATION + "/messages", {
    method: "POST", headers: { ...reader, "content-type": "application/json" },
    body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
  })
  const unknown = await request("/api/conversations/" +
    encodeURIComponent("tenant:other:agent:default:portable:session") + "/events", { headers: reader })
  const healthOk = [health.status === 200, health.body === "ok"].every(Boolean)
  const refusalOk = Object.values(refusals).every(status => status === 403)
  const exactOriginOk = [exactOrigin.status === 200, exactOrigin.body === "ok"].every(Boolean)
  const body = json(unauthorized.body) as { error?: string } | undefined
  const wrongBody = json(wrong.body) as { error?: string } | undefined
  const readerBody = json(readerPost.body) as { error?: string } | undefined
  const unauthorizedOk = [
    unauthorized.status === 401, !unauthorized.contentType.includes("event-stream"), body?.error === "access denied",
  ].every(Boolean)
  const wrongOk = [wrong.status === 401, wrongBody?.error === "access denied"].every(Boolean)
  const readerPostOk = [readerPost.status === 403, readerBody?.error === "access denied"].every(Boolean)
  const checks = [healthOk, refusalOk, exactOriginOk, unauthorizedOk, wrongOk, readerPostOk, unknown.status === 404]
  return {
    ok: checks.every(Boolean),
    health: { status: health.status, body: health.body === "ok" ? "ok" : "unexpected" },
    exactOriginHealth: exactOrigin.status,
    refusals,
    unauthorizedEvents: { status: unauthorized.status, eventStream: unauthorized.contentType.includes("event-stream") },
    wrongBearer: wrong.status,
    readerPost: readerPost.status,
    unknownConversation: unknown.status,
    reader,
    developer,
  }
}

function sseSummary(sse: SseResult) {
  return { status: sse.status, contentType: sse.contentType, connected: sse.connected }
}

function ssePassed(sse: SseResult) {
  return sse.status === 200 && sse.contentType === "text/event-stream" && sse.connected
}

function httpSummary(http: Awaited<ReturnType<typeof httpChecks>>) {
  return {
    health: http.health, exactOriginHealth: http.exactOriginHealth, refusals: http.refusals,
    unauthorizedEvents: http.unauthorizedEvents, wrongBearer: http.wrongBearer,
    readerPost: http.readerPost, unknownConversation: http.unknownConversation,
  }
}

async function readProfile() {
  const raw = await readFile(PROFILE, "utf8")
  return assertProfile(JSON.parse(raw))
}

function wait(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

type TurnBody = { ok?: boolean; turn?: { id?: string; state?: string } }

async function submitTurn(http: Awaited<ReturnType<typeof httpChecks>>) {
  const submit = await request(CONVERSATION + "/messages", {
    method: "POST", headers: http.developer,
    body: JSON.stringify({ text: "synthetic container prompt", idempotencyKey: randomUUID() }),
  })
  const receipt = json(submit.body) as TurnBody | undefined
  const turnID = receipt?.turn?.id
  const accepted = submit.status === 200 && receipt?.ok === true && typeof turnID === "string"
  if (!accepted || typeof turnID !== "string") throw new Error("Synthetic submit was not accepted")
  return { submit, receipt, turnID }
}

async function first() {
  const profile = await readProfile()
  const platform = await platformChecks()
  const http = await httpChecks(profile)
  const { submit, receipt, turnID } = await submitTurn(http)
  const retained = await request(CONVERSATION + "/turns/" + encodeURIComponent(turnID), { headers: http.reader })
  const retainedBody = json(retained.body) as TurnBody | undefined
  const turnOk = retained.status === 200 && retainedBody?.turn?.id === turnID
  const sse = await sseProbe(http.reader)
  const sseOk = ssePassed(sse)
  await wait(2200)
  await writeFile(REFERENCE, JSON.stringify({ turnID, inode: platform.databaseInode }), { mode: 0o600, flag: "wx" })
  const checks = [platform.ok, http.ok, turnOk, sseOk]
  return {
    mode: "first", ok: checks.every(Boolean), platform: { os: process.platform, arch: process.arch, bun: Bun.version },
    volume: platform.volume, process: platform.process, statePrivacy: platform.statePrivacy,
    listener: platform.listener,
    http: { ...httpSummary(http), sse: sseSummary(sse) },
    turn: { submitStatus: submit.status, state: receipt.turn?.state ?? "unknown", retainedBeforeRestart: turnOk },
  }
}

async function verify() {
  const reference = JSON.parse(await readFile(REFERENCE, "utf8")) as Reference
  if (typeof reference.turnID !== "string" || typeof reference.inode !== "string") throw new Error("Invalid reference")
  const profile = await readProfile()
  const platform = await platformChecks()
  const http = await httpChecks(profile)
  const retained = await request(CONVERSATION + "/turns/" + encodeURIComponent(reference.turnID), { headers: http.reader })
  const retainedBody = json(retained.body) as { turn?: { id?: string; state?: string } } | undefined
  const turnRetained = retained.status === 200 && retainedBody?.turn?.id === reference.turnID
  const sse = await sseProbe(http.reader)
  const sseOk = ssePassed(sse)
  const inodeSame = platform.databaseInode === reference.inode
  const checks = [platform.ok, http.ok, turnRetained, sseOk, inodeSame]
  return {
    mode: "verify", ok: checks.every(Boolean), platform: { os: process.platform, arch: process.arch, bun: Bun.version },
    volume: platform.volume, process: platform.process, statePrivacy: platform.statePrivacy,
    listener: platform.listener,
    http: { ...httpSummary(http), sse: sseSummary(sse) },
    persistence: { sqliteInodeUnchanged: inodeSame, turnRetainedAfterRestart: turnRetained,
      turnState: retainedBody?.turn?.state ?? "unknown" },
  }
}

export function redactError(error: unknown) {
  // Redact token-shaped runs across the full message before truncating so a
  // token straddling the length boundary cannot leak a prefix.
  const raw = error instanceof Error ? error.message : "unknown failure"
  const redacted = raw.replace(/[A-Za-z0-9_-]{32,}/g, "<redacted>")
  return redacted.slice(0, 120)
}

async function main() {
  const command = process.argv[2] ?? "verify"
  if (command !== "first" && command !== "verify") throw new Error("Expected first or verify")
  const result = command === "first" ? await first() : await verify()
  process.stdout.write(JSON.stringify(result) + "\n")
  if (!result.ok) process.exitCode = 1
}

if (import.meta.main) {
  main().catch(error => {
    process.stderr.write(JSON.stringify({ ok: false, error: redactError(error) }) + "\n")
    process.exitCode = 1
  })
}
