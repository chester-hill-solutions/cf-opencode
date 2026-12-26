import { observeCheckContainment } from "./workspace-check-containment"
import { createHash } from "node:crypto"
import { constants as fsConstants } from "node:fs"
import { lstat, open, readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { sameWorkspaceCheckRequest, parseWorkspaceCheckLocalReceipt, parseLocalCheckRequest, type WorkspaceCheckLocalReceipt, type WorkspaceCheckLog, type WorkspaceCheckRequest } from "../src/workspace-check"
import { workspaceCheckStdin, WORKSPACE_CHECK_SNAPSHOT_LIMITS, type VerifiedWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { isWorkspaceOfflineSetup, workspaceOfflineSetupInputs, WORKSPACE_OFFLINE_SETUP_PROFILE } from "../src/workspace-offline-setup"

export const CHECK_PROFILE = "committed-offline-v1"
export const CHECK_ENTRYPOINT = ["/usr/local/bin/bun", "--no-env-file", "--no-install", "--config=/opt/aboiteau-check/bunfig.toml", "/opt/aboiteau-check/runtime/check/bootstrap.ts"]
const CAPTURE_LIMIT = 65536
const OBSERVED_LIMIT = 1024 * 1024
export type Freshness = "matched" | "stale" | "unknown"
export interface DockerResult {
  exitCode: number | null
  cancelled?: boolean
  timedOut: boolean
  outputExceeded: boolean
  stdout: Uint8Array
  stderr: Uint8Array
  stdoutBytes: number
  stderrBytes: number
}
export interface DockerOptions {
  timeoutMs: number
  input?: string
  inputStream?: ReadableStream<Uint8Array>
  retainedOutput?: string
  signal?: AbortSignal
}
export type DockerRunner = (args: string[], options: DockerOptions) => Promise<DockerResult>
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes)

function dockerInput(options: DockerOptions): "pipe" | "ignore" | Blob {
  if (options.inputStream) return "pipe"
  return options.input === undefined ? "ignore" : new Blob([options.input])
}

async function sendDockerInput(sink: Bun.FileSink | number | undefined, stream?: ReadableStream<Uint8Array>) {
  if (!stream) return
  if (!sink || typeof sink === "number") throw new Error("Docker input was unavailable.")
  const reader = stream.getReader()
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      sink.write(part.value)
      await sink.flush()
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
    await sink.end()
  }
}

async function retainedFile(directory: string | undefined, stream: string) {
  if (!directory) return undefined
  return open(join(directory, stream + ".stream"), fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW)
}

async function markOverflow(directory: string | undefined, stream: string, before: number, after: number) {
  if (directory && before <= CAPTURE_LIMIT && after > CAPTURE_LIMIT) await atomicJSON(directory, stream + ".overflow", true)
}

/** Only Docker client configuration is inherited; no host variables enter Linux. */
export function boundedDockerRunner(command: readonly string[] = ["docker"]): DockerRunner {
  return async (args, options) => {
    const env: Record<string, string> = { PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" }
    for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_API_VERSION"]) {
      if (process.env[key]) env[key] = process.env[key]!
    }
    options.signal?.throwIfAborted()
    const child = Bun.spawn([...command, ...args], { env, detached: true, stdin: dockerInput(options), stdout: "pipe", stderr: "pipe" })
    let timedOut = false, outputExceeded = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const readers: { cancel(reason?: unknown): Promise<void> }[] = []
    const stdout = { bytes: 0, captured: 0, chunks: [] as Uint8Array[] }, stderr = { bytes: 0, captured: 0, chunks: [] as Uint8Array[] }
    const killClient = () => {
      try { process.kill(-child.pid, "SIGKILL") } catch { try { child.kill("SIGKILL") } catch {} }
    }
    const collect = async (stream: ReadableStream<Uint8Array>, sink: typeof stdout) => {
      const reader = stream.getReader()
      readers.push(reader)
      const name = sink === stdout ? "stdout" : "stderr"
      const file = await retainedFile(options.retainedOutput, name)
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          sink.bytes += part.value.byteLength
          if (sink.captured < CAPTURE_LIMIT) {
            const piece = part.value.subarray(0, CAPTURE_LIMIT - sink.captured)
            sink.chunks.push(piece); sink.captured += piece.byteLength
            await file?.writeFile(piece)
            await file?.sync()
          }
          await markOverflow(options.retainedOutput, name, sink.bytes - part.value.byteLength, sink.bytes)
          if (sink.bytes > OBSERVED_LIMIT) { outputExceeded = true; killClient(); break }
        }
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); await file?.close() }
    }
    let cancelled = false
    const abort = () => {
      if (child.exitCode !== null || timedOut || outputExceeded) return
      cancelled = true
      killClient()
    }
    options.signal?.addEventListener("abort", abort, { once: true })
    const result = (exitCode: number | null): DockerResult => ({ exitCode, ...(cancelled ? { cancelled } : {}), timedOut, outputExceeded, stdout: new Uint8Array(Buffer.concat(stdout.chunks)), stderr: new Uint8Array(Buffer.concat(stderr.chunks)), stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes })
    try {
      const complete = Promise.all([child.exited, collect(child.stdout, stdout), collect(child.stderr, stderr),
        sendDockerInput(child.stdin, options.inputStream)]).then(([exitCode]) => result(exitCode))
      return await Promise.race([complete, new Promise<DockerResult>(resolve => {
        timer = setTimeout(() => { timedOut = true; killClient(); resolve(result(null)) }, options.timeoutMs)
      })])
    } finally {
      options.signal?.removeEventListener("abort", abort)
      if (timer) clearTimeout(timer)
      killClient()
      for (const reader of readers) { try { void reader.cancel().catch(() => {}) } catch {} }
    }
  }
}
export const runDocker = boundedDockerRunner()

function successful(result: DockerResult): boolean { return result.exitCode === 0 && !result.timedOut && !result.outputExceeded }
function json(result: DockerResult): unknown {
  if (!successful(result) || result.stdoutBytes > CAPTURE_LIMIT) throw new Error("Docker observation unavailable")
  return JSON.parse(text(result.stdout)) as unknown
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Docker metadata invalid")
  return value as Record<string, unknown>
}

/** The label selects our owned image profile; the pinned ID remains operator trust. */
export interface CheckerImageProfile { label: string; value: string; entrypoint: readonly string[] }
const defaultCheckerProfile = { label: "org.aboiteau.check.profile", value: CHECK_PROFILE, entrypoint: CHECK_ENTRYPOINT }

export function inspectCheckerImage(value: unknown, expectedID: string, profile?: CheckerImageProfile): string {
  if (!Array.isArray(value) || value.length !== 1) throw new Error("Checker image invalid")
  const image = object(value[0]), config = object(image.Config), labels = object(config.Labels)
  const expected = { ...defaultCheckerProfile, ...profile }
  const command = config.Cmd ?? []
  if (image.Id !== expectedID || labels[expected.label] !== expected.value || config.User !== "65532:65532" || JSON.stringify(config.Entrypoint) !== JSON.stringify(expected.entrypoint) || !Array.isArray(command) || command.length || (config.Volumes !== null && config.Volumes !== undefined) || (config.OnBuild !== null && config.OnBuild !== undefined && (!Array.isArray(config.OnBuild) || config.OnBuild.length)) || config.Healthcheck) throw new Error("Checker profile mismatch")
  if (!Array.isArray(config.Env) || config.Env.length > 16) throw new Error("Checker environment invalid")
  const names = new Set<string>()
  for (const entry of config.Env) {
    if (typeof entry !== "string") throw new Error("Checker environment invalid")
    const match = /^([A-Z_]+)=(.*)$/.exec(entry)
    if (!match || names.has(match[1])) throw new Error("Checker environment invalid")
    names.add(match[1])
    const [name, value] = [match[1], match[2]]
    if (!(name === "PATH" && value === "/usr/local/bin:/usr/bin:/bin") && !(name === "BUN_OPTIONS" && value === "") && !(name === "BUN_RUNTIME_TRANSPILER_CACHE_PATH" && value === "0") && !(name === "BUN_INSTALL_BIN" && value === "/usr/local/bin")) throw new Error("Checker environment not allowed")
  }
  if (!names.has("PATH") || !names.has("BUN_OPTIONS") || typeof image.Os !== "string" || typeof image.Architecture !== "string" || !/^[a-z0-9_]+$/.test(image.Os) || !/^[a-z0-9_]+$/.test(image.Architecture)) throw new Error("Checker platform invalid")
  return image.Os + "/" + image.Architecture
}

async function inspectPinnedChecker(docker: DockerRunner, imageID: string, offlineSetup: boolean): Promise<string> {
  const value = json(await docker(["image", "inspect", imageID], { timeoutMs: 10000 }))
  const platform = inspectCheckerImage(value, imageID)
  if (offlineSetup) {
    const [image] = value as unknown[]
    const labels = object(object(object(image).Config).Labels)
    if (labels["org.aboiteau.setup.profile"] !== WORKSPACE_OFFLINE_SETUP_PROFILE) throw new Error("Offline setup profile unavailable")
  }
  return platform
}

export function checkerCreateArgs(request: WorkspaceCheckRequest, collectorID: string): string[] {
  parseLocalCheckRequest(request)
  parseLocalCheckRequest({ ...request, requestID: collectorID })
  return ["create", "--pull=never", "--name", "aboiteau-check-" + collectorID,
    "--label", "org.aboiteau.check.request=" + request.requestID, "--label", "org.aboiteau.check.profile=" + CHECK_PROFILE,
    "--label", "org.aboiteau.check.collector=" + collectorID,
    "--user", "65532:65532", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "536870912", "--memory-swap", "536870912", "--cpus", "1", "--pids-limit", "64", "--ulimit", "nofile=128:128",
    "--tmpfs", "/workspace:rw,nosuid,nodev,size=134217728,uid=65532,gid=65532,mode=0700",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=67108864,uid=65532,gid=65532,mode=0700",
    "--workdir", "/workspace", "--log-driver", "none", "--interactive", request.imageID]
}

async function atomicJSON(directory: string, name: string, value: unknown): Promise<void> {
  const temporary = join(directory, "." + name + "." + crypto.randomUUID())
  await durableCreate(directory, temporary, JSON.stringify(value, null, 2) + "\n")
  await rename(temporary, join(directory, name))
  await syncDirectory(directory)
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r")
  try { await handle.sync() } finally { await handle.close() }
}
export async function durableCreate(directory: string, path: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(path, "wx", 0o600)
  try { await handle.writeFile(content); await handle.sync() } finally { await handle.close() }
  await syncDirectory(directory)
}

export interface CheckJournal {
  schemaVersion: 1
  provenance: "local_operator"
  request: WorkspaceCheckRequest
  collectorID: string
  sourceSHA256: string
  containerName: string
  containerID?: string
  phase: "prepared" | "create_requested" | "start_requested" | "settled"
}

function journalContainer(journal: Record<string, unknown>) {
  return typeof journal.containerID === "string" ? { containerID: journal.containerID } : {}
}
function validJournalKeys(journal: Record<string, unknown>) {
  const keys = Object.keys(journal).sort().join(",")
  if (keys === "collectorID,containerName,phase,provenance,request,schemaVersion,sourceSHA256") return true
  return keys === "collectorID,containerID,containerName,phase,provenance,request,schemaVersion,sourceSHA256" &&
    typeof journal.containerID === "string" && /^[a-f0-9]{64}$/.test(journal.containerID)
}
export async function readLocalCheck(directory: string): Promise<{ receipt?: WorkspaceCheckLocalReceipt; journal?: CheckJournal }> {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077)) throw new Error("Evidence directory must be private")
  const read = async (name: string): Promise<unknown | undefined> => {
    try {
      const path = join(directory, name), stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 32768) throw new Error("Evidence metadata invalid")
      return JSON.parse(await readFile(path, "utf8")) as unknown
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
      throw error
    }
  }
  const rawReceipt = await read("receipt.json")
  if (rawReceipt !== undefined) {
    const receipt = parseWorkspaceCheckLocalReceipt(rawReceipt), hash = await read("receipt-sha256.json")
    if (!hash || object(hash).sha256 !== sha256(JSON.stringify(receipt))) throw new Error("Receipt digest mismatch")
    return { receipt }
  }
  const raw = await read("journal.json")
  return raw === undefined ? {} : { journal: parseJournal(raw) }
}

function parseJournal(raw: unknown): CheckJournal {
  const journal = object(raw), request = parseLocalCheckRequest(journal.request)
  if (!validJournalKeys(journal) || journal.schemaVersion !== 1 || journal.provenance !== "local_operator" || typeof journal.collectorID !== "string" ||
    journal.containerName !== "aboiteau-check-" + journal.collectorID ||
    typeof journal.sourceSHA256 !== "string" || !/^[0-9a-f]{64}$/.test(journal.sourceSHA256) ||
    !["prepared", "create_requested", "start_requested", "settled"].includes(String(journal.phase))) throw new Error("Journal invalid")
  parseLocalCheckRequest({ ...request, requestID: journal.collectorID })
  return { schemaVersion: 1, provenance: "local_operator", request, collectorID: journal.collectorID, sourceSHA256: journal.sourceSHA256, containerName: journal.containerName,
    ...journalContainer(journal), phase: journal.phase as CheckJournal["phase"] }
}

async function absent(docker: DockerRunner, name: string): Promise<boolean> {
  const result = await docker(["container", "ls", "--all", "--filter", "name=^/" + name + "$", "--format", "{{.ID}}"], { timeoutMs: 10000 })
  return successful(result) && result.stdoutBytes === 0
}
function inspected(value: unknown, expectedID?: string) {
  if (!Array.isArray(value) || value.length !== 1) throw new Error("Container state unavailable")
  const container = object(value[0])
  if (expectedID && container.Id !== expectedID) throw new Error("Foreign container")
  return container
}

async function cleanupWitness(containerID: string, state: Record<string, unknown>) {
  if (state.Running === true) return observeCheckContainment(containerID, Number(state.Pid)).catch(() => undefined)
  if (state.Running === false && (state.Status === "exited" || state.Status === "created")) return () => true
  return undefined
}

export async function removeOwned(docker: DockerRunner, name: string, requestID: string, owner: string | { collectorID: string; containerID: string; enforceDeadline?: true }): Promise<boolean> {
  const expectedID = typeof owner === "string" ? undefined : owner.containerID
  const collectorID = typeof owner === "string" ? owner : owner.collectorID
  if (!expectedID && await absent(docker, name)) return true
  const container = inspected(json(await docker(["inspect", expectedID ?? name], { timeoutMs: 10000 })), expectedID)
  const labels = object(object(container.Config).Labels)
  if (labels["org.aboiteau.check.request"] !== requestID || labels["org.aboiteau.check.collector"] !== collectorID) return false
  return removeInspected(docker, name, container, typeof owner === "string" ? undefined : owner)
}

async function removeInspected(docker: DockerRunner, name: string, container: Record<string, unknown>, owner?: { enforceDeadline?: true; containerID: string }) {
  if (typeof container.Id !== "string" || !/^[a-f0-9]{64}$/.test(container.Id)) return false
  const empty = owner ? await cleanupWitness(container.Id, object(container.State)) : () => true
  if (!empty) {
    // The original collector must bound its own workload even on a host
    // without a witness. Preserve the object and keep the fence unresolved.
    if (owner?.enforceDeadline) await docker(["kill", container.Id], { timeoutMs: 10000 })
    return false
  }
  const removal = await docker(["rm", "--force", container.Id], { timeoutMs: 10000 })
  return successful(removal) && await absent(docker, name) && empty()
}

export interface WorkspaceCheckHandle {
  schemaVersion: 1
  requestID: string
  collectorID: string
  containerID: string
  sourceSHA256: string
}
export interface WorkspaceCheckByteCursors { stdout: number; stderr: number }
export interface WorkspaceCheckRetainedOutput {
  source: "retained"
  stdout: Uint8Array
  stderr: Uint8Array
  cursors: WorkspaceCheckByteCursors
  streams: {
    stdout: { truncation: "proven" | "unknown"; eof: false }
    stderr: { truncation: "proven" | "unknown"; eof: false }
  }
}

function validOffset(start: number, size: number) {
  return Number.isSafeInteger(start) && start >= 0 && start <= size
}
async function privateBytes(path: string, limit: number, start = 0) {
  const fd = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > limit ||
      !validOffset(start, stat.size)) throw new Error("Invalid retained evidence")
    const bytes = new Uint8Array(stat.size - start)
    if (bytes.length && (await fd.read(bytes, 0, bytes.length, start)).bytesRead !== bytes.length) throw new Error("Incomplete retained evidence")
    return bytes
  } finally { await fd.close() }
}

export function sameHandle(a: WorkspaceCheckHandle, b: WorkspaceCheckHandle | Record<string, unknown>) {
  return a.schemaVersion === b.schemaVersion && a.requestID === b.requestID && a.collectorID === b.collectorID &&
    a.containerID === b.containerID && a.sourceSHA256 === b.sourceSHA256
}

// A receipt settles the command result, but an unresolved removal still
// needs the original handle. Never infer cleanup from a missing container.
async function cleanupJournal(directory: string, receipt: WorkspaceCheckLocalReceipt) {
  if (receipt.cleanupConfirmed || receipt.outcome !== "cleanup_unknown") return
  const journal = parseJournal(JSON.parse(text(await privateBytes(join(directory, "journal.json"), 32768))))
  if (journal.phase !== "settled" && journal.phase !== "start_requested") return
  if (!sameWorkspaceCheckRequest(receipt.request, journal.request) || receipt.sourceSHA256 !== journal.sourceSHA256) {
    throw new Error("Cleanup journal identity mismatch")
  }
  return journal
}

export async function readWorkspaceCheckHandle(directory: string): Promise<WorkspaceCheckHandle> {
  const saved = await readLocalCheck(directory)
  const journal = saved.receipt ? await cleanupJournal(directory, saved.receipt) : saved.journal
  if (!journal?.containerID || (!saved.receipt && journal.phase !== "start_requested")) throw new Error("Retained output handle unavailable")
  const expected = { schemaVersion: 1 as const, requestID: journal.request.requestID, collectorID: journal.collectorID,
    containerID: journal.containerID, sourceSHA256: journal.sourceSHA256 }
  const handle = JSON.parse(text(await privateBytes(join(directory, "handle.json"), 4096)))
  if (!sameHandle(expected, handle)) throw new Error("Retained output identity mismatch")
  if (sha256(await privateBytes(join(directory, "snapshot.json"), WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes)) !== journal.sourceSHA256) {
    throw new Error("Retained output source snapshot mismatch")
  }
  return expected
}

/** The captured prefix can outlive the collector. Its end never implies EOF. */
export async function resumeWorkspaceCheckOutput(directory: string, expected: WorkspaceCheckHandle,
  saved: WorkspaceCheckByteCursors): Promise<WorkspaceCheckRetainedOutput | { source: "unavailable"; outcome: "unknown" }> {
  try {
    if (!sameHandle(await readWorkspaceCheckHandle(directory), expected)) throw new Error("Foreign check")
    const [stdout, stderr] = await Promise.all([
      privateBytes(join(directory, "stdout.stream"), CAPTURE_LIMIT, saved.stdout),
      privateBytes(join(directory, "stderr.stream"), CAPTURE_LIMIT, saved.stderr),
    ])
    const overflow = async (stream: "stdout" | "stderr") => {
      try {
        const evidence = await privateBytes(join(directory, stream + ".overflow"), 128)
        if (text(evidence) !== "true\n") throw new Error("Invalid overflow evidence")
        return "proven" as const
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "unknown" as const
        throw error
      }
    }
    const [stdoutOverflow, stderrOverflow] = await Promise.all([overflow("stdout"), overflow("stderr")])
    return { source: "retained", stdout, stderr,
      cursors: { stdout: saved.stdout + stdout.length, stderr: saved.stderr + stderr.length },
      streams: { stdout: { truncation: stdoutOverflow, eof: false }, stderr: { truncation: stderrOverflow, eof: false } } }
  } catch { return { source: "unavailable", outcome: "unknown" } }
}

/** Explicit operator cleanup, separate from observation and reconciliation.
 * A missing container is not a witness. Save only confirmed owned removal. */
export async function stopWorkspaceCheck(directory: string, expected: WorkspaceCheckHandle, docker: DockerRunner = runDocker) {
  const handle = await readWorkspaceCheckHandle(directory)
  if (!sameHandle(handle, expected)) return false
  if (!await removeOwned(docker, "aboiteau-check-" + handle.collectorID, handle.requestID, handle)) return false
  await atomicJSON(directory, "removed.json", handle)
  return true
}

function logReceipt(data: Uint8Array, bytes: number): WorkspaceCheckLog {
  return { sha256: sha256(data), bytes, capturedBytes: data.byteLength, truncated: bytes > data.byteLength }
}

/** Persist both logs and their checksum before the receipt becomes visible to recovery. */
export async function saveWorkspaceCheckOutput(directory: string, value: Omit<WorkspaceCheckLocalReceipt, "logs">,
  output: Pick<DockerResult, "stdout" | "stderr" | "stdoutBytes" | "stderrBytes">) {
  const { stdout, stderr, stdoutBytes, stderrBytes } = output
  const receipt = parseWorkspaceCheckLocalReceipt({ ...value, logs: { stdout: logReceipt(stdout, stdoutBytes), stderr: logReceipt(stderr, stderrBytes) } })
  await durableCreate(directory, join(directory, "stdout.log"), stdout)
  await durableCreate(directory, join(directory, "stderr.log"), stderr)
  await atomicJSON(directory, "receipt-sha256.json", { sha256: sha256(JSON.stringify(receipt)) })
  await atomicJSON(directory, "receipt.json", receipt)
  return receipt
}

export interface CollectCheckOptions {
  directory: string
  request: WorkspaceCheckRequest
  snapshot: VerifiedWorkspaceCheckSnapshot
  before: Freshness
  after: () => Promise<Freshness>
  docker?: DockerRunner
  /** Cancels this invocation only. No lookup or stop-by-name capability. */
  signal?: AbortSignal
  /** Reserved for the explicit local operator setup flow. */
  allowOfflineSetup?: true
}

async function checkCollectionProfile(options: CollectCheckOptions): Promise<boolean> {
  const setup = isWorkspaceOfflineSetup(options.request.argv)
  if (setup !== (options.allowOfflineSetup === true)) throw new Error("Offline setup requires explicit local operator approval")
  if (options.request.stdinPath !== undefined) {
    if (setup) throw new Error("Setup does not accept stdin")
    workspaceCheckStdin(options.snapshot, options.request.stdinPath)
  }
  if (setup) await workspaceOfflineSetupInputs(options.snapshot)
  return setup
}

/** Collector-owned state/exit/logs; repository output is never parsed as proof. */
function removalOwner(journal: CheckJournal) {
  return journal.containerID ? { collectorID: journal.collectorID, containerID: journal.containerID, enforceDeadline: true as const } : journal.collectorID
}
function terminalState(state: Record<string, unknown>) {
  const exitCode = Number(state.ExitCode)
  if (state.Running !== false || state.Status !== "exited" || typeof state.OOMKilled !== "boolean" ||
    !Number.isInteger(state.ExitCode) || exitCode < 0 || exitCode > 255) throw new Error("Container exit unavailable")
  const outcome = state.OOMKilled ? "oom" : exitCode === 125 ? "collector_error" : exitCode === 0 ? "passed" : "failed"
  return { outcome, exitCode } as const
}

function collectionFailure(options: CollectCheckOptions, phase: CheckJournal["phase"], execution?: DockerResult) {
  if (options.before !== "matched" || (options.signal?.aborted && !execution && phase !== "start_requested")) return "not_run"
  return execution?.timedOut ? "timeout" : "collector_error"
}

export async function collectWorkspaceCheck(options: CollectCheckOptions): Promise<WorkspaceCheckLocalReceipt> {
  const { directory, snapshot } = options, request = parseLocalCheckRequest(options.request)
  if (snapshot.commit !== request.commitOID || snapshot.workspaceRepository.bindingID !== request.expectedBindingID) throw new Error("Source identity mismatch")
  const setup = await checkCollectionProfile(options)
  const existing = await readLocalCheck(directory)
  if (existing.receipt || existing.journal) throw new Error("Existing evidence is never rerun")
  const docker = options.docker ?? runDocker, startedAt = Date.now(), collectorID = crypto.randomUUID(), name = "aboiteau-check-" + collectorID
  const journal: CheckJournal = { schemaVersion: 1, provenance: "local_operator", request, collectorID, sourceSHA256: snapshot.snapshotSHA256, containerName: name, phase: "prepared" }
  await durableCreate(directory, join(directory, "journal.json"), JSON.stringify(journal, null, 2) + "\n")
  await durableCreate(directory, join(directory, "snapshot.json"), snapshot.canonicalJSON)
  let platform = "unknown/unknown", attempted = false, cleanupConfirmed = true
  let outcome: WorkspaceCheckLocalReceipt["outcome"] = "not_run", exitCode: number | null = null
  let execution: DockerResult | undefined
  let cancelledEmpty: (() => Promise<boolean>) | undefined
  let after: Freshness = "unknown"
  try {
    options.signal?.throwIfAborted()
    if (options.before !== "matched") throw new Error("Committed HEAD not current")
    platform = await inspectPinnedChecker(docker, request.imageID, setup)
    if (!await absent(docker, name)) throw new Error("Existing container requires review")
    options.signal?.throwIfAborted()
    journal.phase = "create_requested"; await atomicJSON(directory, "journal.json", journal)
    attempted = true; cleanupConfirmed = false
    const created = await docker(checkerCreateArgs(request, collectorID), { timeoutMs: 10000 })
    const createdID = text(created.stdout).trim()
    if (!successful(created) || created.stdoutBytes !== created.stdout.byteLength || !/^[a-f0-9]{64}$/.test(createdID)) throw new Error("Create acknowledgement unavailable")
    journal.containerID = createdID
    await atomicJSON(directory, "journal.json", journal)
    await durableCreate(directory, join(directory, "stdout.stream"), new Uint8Array())
    await durableCreate(directory, join(directory, "stderr.stream"), new Uint8Array())
    const handle: WorkspaceCheckHandle = { schemaVersion: 1, requestID: request.requestID, collectorID, containerID: createdID, sourceSHA256: snapshot.snapshotSHA256 }
    await atomicJSON(directory, "handle.json", handle)
    journal.phase = "start_requested"; await atomicJSON(directory, "journal.json", journal)
    options.signal?.throwIfAborted()
    const stdin = request.stdinPath ? `,"stdinPath":${JSON.stringify(request.stdinPath)}` : ""
    execution = await docker(["start", "--attach", "--interactive", createdID], { timeoutMs: request.timeoutMs,
      input: `{"argv":${JSON.stringify(request.argv)},"snapshot":${snapshot.canonicalJSON}${stdin}}`, signal: options.signal,
      retainedOutput: directory })
    const inspection = json(await docker(["inspect", createdID], { timeoutMs: 10000 }))
    const state = object(inspected(inspection, createdID).State)
    if (execution.cancelled && options.signal?.aborted && state.Running === true) {
      // Abort interrupts only the local attach client. Retain the exact handle
      // before native cleanup; a lost stop reply cannot synthesize cancellation.
      await durableCreate(directory, join(directory, "cancel-requested.json"), JSON.stringify(handle))
      cancelledEmpty = await observeCheckContainment(createdID, Number(state.Pid))
      outcome = "cancelled"
    } else if (execution.timedOut) outcome = "timeout"
    else if (execution.outputExceeded) outcome = "collector_error"
    else ({ outcome, exitCode } = terminalState(state))
  } catch {
    outcome = collectionFailure(options, journal.phase, execution)
  } finally {
    if (attempted) {
      try { cleanupConfirmed = await removeOwned(docker, name, request.requestID, removalOwner(journal)) } catch { cleanupConfirmed = false }
    }
    if (cancelledEmpty && cleanupConfirmed) cleanupConfirmed = await cancelledEmpty().catch(() => false)
    try { after = await options.after() } catch { after = "unknown" }
  }
  if (!cleanupConfirmed) outcome = "cleanup_unknown"
  const stdout = execution?.stdout ?? new Uint8Array(), stderr = execution?.stderr ?? new Uint8Array()
  const receipt = await saveWorkspaceCheckOutput(directory, { schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding: snapshot.workspaceRepository,
    treeOID: snapshot.tree, sourceSHA256: snapshot.snapshotSHA256, platform, startedAt, finishedAt: Date.now(), outcome, exitCode, cleanupConfirmed,
    freshness: { before: options.before, after }, worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated",
  }, { stdout, stderr, stdoutBytes: execution?.stdoutBytes ?? 0, stderrBytes: execution?.stderrBytes ?? 0 })
  journal.phase = "settled"; await atomicJSON(directory, "journal.json", journal)
  return receipt
}

/** Recovery observes only. It never starts a container or repeats a command. */
export async function observeWorkspaceCheck(directory: string, docker: DockerRunner = runDocker): Promise<unknown> {
  const saved = await readLocalCheck(directory)
  if (saved.receipt) return { receipt: saved.receipt }
  if (!saved.journal) return { status: "unknown", executionRetried: false }
  try {
    const value = json(await docker(["inspect", saved.journal.containerID ?? saved.journal.containerName], { timeoutMs: 10000 }))
    const container = inspected(value, saved.journal.containerID)
    const state = object(container.State), labels = object(object(container.Config).Labels)
    if (labels["org.aboiteau.check.request"] !== saved.journal.request.requestID || labels["org.aboiteau.check.collector"] !== saved.journal.collectorID) throw new Error()
    return { status: state.Running === true ? "running" : "stopped_unsettled", requestID: saved.journal.request.requestID, executionRetried: false }
  } catch { return { status: "unknown", requestID: saved.journal.request.requestID, executionRetried: false } }
}
