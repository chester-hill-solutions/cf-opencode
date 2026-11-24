import { spawn } from "bun"
import { constants, chmodSync, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from "node:fs"
import { lstat, readlink, readdir, realpath, rm } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import {
  parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt, sameWorkspaceRepositorySelection,
  WorkspaceRepositoryConflictError, type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt,
} from "./src/workspace-repository"
import { workspaceSyncCommit, workspaceSyncOutcome, type WorkspaceSyncOutcome } from "./src/workspace-sync"
import { applyWorkspaceSync, withSyncBundle, type SyncCommits } from "./workspace-sync"

const conflict = () => new WorkspaceRepositoryConflictError()
const BOUND_FILE = "workspace-repository.json"
const environment = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "https",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null",
}
type Action = { action: "empty" | "clone" | "copy" | "verify" | "cleanup" | "publish" | "sync"; workspace: string; staging: string; binding: WorkspaceRepositoryBinding; authorization?: string; commits?: SyncCommits; bundle?: string }
type ActionResult = { baseCommit?: string; commit?: string; pushed?: boolean; sync?: WorkspaceSyncOutcome }
export type RepositoryGitRunner = (args: string[], cwd: string) => Promise<string>

async function observedExit(exited: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([exited.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_000) })])
  } finally { if (timer) clearTimeout(timer) }
}

async function boundedCommand(command: string[], cwd: string, timeout = 90_000, env = environment): Promise<string> {
  const child = spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  let timer: ReturnType<typeof setTimeout> | undefined
  const reader = child.stdout.getReader()
  const output = async () => {
    let bytes = 0, value = ""
    const decoder = new TextDecoder()
    for (;;) {
      const part = await reader.read()
      if (part.done) return value
      bytes += part.value.byteLength
      if (bytes > 64 * 1024) throw conflict()
      value += decoder.decode(part.value, { stream: true })
    }
  }
  try {
    const [code, stdout] = await Promise.race([
      Promise.all([child.exited, output()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(conflict()), timeout) }),
    ])
    if (code !== 0) throw conflict()
    return stdout.trim()
  } finally {
    if (timer) clearTimeout(timer)
    if (child.exitCode === null) child.kill("SIGKILL")
    void reader.cancel().catch(() => {})
    const exited = await observedExit(child.exited)
    if (!exited) throw conflict()
  }
}

const gitCommand = [
  "git", "--no-pager", "--no-optional-locks", "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false", "-c", "http.followRedirects=false", "-c", "credential.helper=",
  "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
]

const git: RepositoryGitRunner = (args, cwd) => boundedCommand([...gitCommand, ...args], cwd, 90_000, {
  ...environment, GIT_ALLOW_PROTOCOL: ["clone", "push"].includes(gitSubcommand(args) ?? "") ? "https" : "",
})

/** Runs outside the agent checkout. Git credentials stay in the controller child's environment. */
function syncGit(token?: string): RepositoryGitRunner {
  return (args, cwd) => {
    const fetch = gitSubcommand(args) === "fetch"
    const auth = fetch && token ? githubAuthorization(token) : undefined
    return boundedCommand([...gitCommand, ...args], cwd, 30_000, {
      ...environment, GIT_ALLOW_PROTOCOL: fetch ? "https" : "",
      ...(auth ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: auth } : {}),
    })
  }
}

/** A bounded, single-line reason from a failed action. */
function boundedDetail(text: string): string | undefined {
  const detail = text.trim().replace(/\s+/g, " ").slice(-600)
  return detail.length === 0 ? undefined : detail
}

/** The first non-option argument, skipping the value of `-c` and `-C`. */
function gitSubcommand(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "-c" || arg === "-C") { index++; continue }
    if (arg !== undefined && !arg.startsWith("-")) return arg
  }
  return undefined
}

/**
 * The GitHub token for one network command, or undefined.
 *
 * Only clone and push get it, and only as an HTTP header for github.com:
 * nothing is written to `.git/config`, so the checkout carries no credential
 * and the agent's own Git calls stay unauthenticated. Private repository work
 * is an explicit binding the operator selects, not ambient access.
 */
function cloneAuthorization(input: Action, binding: WorkspaceRepositoryBinding): string | undefined {
  if (input.authorization === undefined) return undefined
  if (typeof input.authorization !== "string" || !/^[A-Za-z0-9_]{20,255}$/.test(input.authorization)) throw conflict()
  return /^https:\/\/github\.com\//.test(binding.repository) ? input.authorization : undefined
}

/** A one-shot credential header for github.com; never persisted by Git. */
function authorizationHeader(authorization: string): string[] {
  return ["-c", `http.https://github.com/.extraheader=${githubAuthorization(authorization)}`]
}

function githubAuthorization(authorization: string) {
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${authorization}`).toString("base64")}`
}

/** Clone arguments. A credential, when present, is a one-shot HTTP header. */
function cloneArguments(binding: WorkspaceRepositoryBinding, authorization: string | undefined, staging: string): string[] {
  const header = authorization === undefined ? [] : authorizationHeader(authorization)
  return [
    ...header,
    "clone", "--no-checkout", "--no-recurse-submodules", "--no-local", "--no-hardlinks", "--single-branch", "--no-tags", "--template=", "--branch", binding.baseBranch, "--", binding.repository, staging,
  ]
}

/** Push the working branch and report what moved. */
async function publishBound(
  input: Action,
  binding: WorkspaceRepositoryBinding,
  root: string,
  run: RepositoryGitRunner,
): Promise<ActionResult> {
  const receipt = parseWorkspaceRepositoryReceipt(binding)
  await verifyCheckout(root, receipt, run)
  const commit = await run(["-C", root, "rev-parse", "HEAD"], root)
  const ahead = Number(await run(["-C", root, "rev-list", "--count", `${receipt.baseCommit}..HEAD`], root))
  if (!Number.isSafeInteger(ahead) || ahead < 0) throw conflict()
  // Nothing to publish is a refusal, not an empty pull request.
  if (ahead === 0) return { commit, pushed: false }
  const authorization = cloneAuthorization(input, binding)
  await run([
    "-C", root,
    ...(authorization === undefined ? [] : authorizationHeader(authorization)),
    "push", "--set-upstream", "origin", `HEAD:refs/heads/${binding.workingBranch}`,
  ], root)
  return { commit, pushed: true }
}

function contained(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith("../"))
}

async function safeCheckout(root: string): Promise<void> {
  // Native workspace metadata is never part of a repository checkout.
  if (existsSync(join(root, ".stow"))) throw conflict()
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        if (!contained(root, resolve(dirname(path), await readlink(path)))) throw conflict()
      } else if (entry.isDirectory()) await walk(path)
      else if (!entry.isFile()) throw conflict()
    }
  }
  await walk(root)
}

async function verifyCheckout(root: string, binding: WorkspaceRepositoryReceipt, run: RepositoryGitRunner): Promise<void> {
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw conflict()
  root = await realpath(root)
  const stat = await lstat(join(root, ".git"))
  if (!stat.isDirectory() || stat.isSymbolicLink() || !contained(root, await realpath(join(root, ".git"))) || existsSync(join(root, ".git", "commondir"))) throw conflict()
  const topLevel = await run(["-C", root, "rev-parse", "--show-toplevel"], root)
  const gitDirectory = await run(["-C", root, "rev-parse", "--absolute-git-dir"], root)
  if (await realpath(topLevel) !== root || await realpath(gitDirectory) !== await realpath(join(root, ".git"))) throw conflict()
  const keys = await run(["-C", root, "config", "--no-includes", "--local", "--name-only", "--list"], root)
  if (keys.split("\n").some(key => /^include(?:if\..*)?\.path$/i.test(key))) throw conflict()
  const origin = await run(["-C", root, "config", "--no-includes", "--local", "--get-all", "remote.origin.url"], root)
  const branch = await run(["-C", root, "symbolic-ref", "--quiet", "--short", "HEAD"], root)
  if (origin !== binding.repository || branch !== binding.workingBranch) throw conflict()
  await run(["-C", root, "merge-base", "--is-ancestor", binding.baseCommit, "HEAD"], root)
}

function repositoryActionPaths(input: Action) {
  const root = resolve(input.workspace), staging = resolve(input.staging)
  if (!isAbsolute(input.workspace) || !isAbsolute(input.staging) || !/^aboiteau-bound-[0-9a-f-]{36}$/.test(staging.split("/").pop() ?? "")) throw conflict()
  return { root, staging }
}

async function cloneRepository(input: Action, binding: WorkspaceRepositoryBinding, staging: string, run: RepositoryGitRunner) {
  await rm(staging, { recursive: true, force: true })
  await run(cloneArguments(binding, cloneAuthorization(input, binding), staging), dirname(staging))
  // Keep the canonical credential-free URL even when a test transport is used.
  await run(["-C", staging, "remote", "set-url", "origin", binding.repository], staging)
  const baseCommit = await run(["-C", staging, "rev-parse", "--verify", `refs/remotes/origin/${binding.baseBranch}`], staging)
  const receipt = parseWorkspaceRepositoryReceipt({ ...binding, status: "bound", baseCommit })
  await run(["-C", staging, "checkout", "--no-recurse-submodules", "--no-track", "-b", binding.workingBranch, receipt.baseCommit], staging)
  await safeCheckout(staging)
  await verifyCheckout(staging, receipt, run)
  return { baseCommit }
}

async function syncRepository(input: Action, binding: WorkspaceRepositoryBinding, root: string, run: RepositoryGitRunner) {
  const { commits, bundle } = input
  if (!commits || !workspaceSyncCommit(commits.expected) || !workspaceSyncCommit(commits.target) ||
    (bundle !== undefined && !/^\/tmp\/aboiteau-sync-[a-zA-Z0-9]+\/remote\.bundle$/.test(bundle))) throw conflict()
  await verifyCheckout(root, parseWorkspaceRepositoryReceipt(binding), run)
  return { sync: await applyWorkspaceSync(run, root, commits, bundle) }
}

async function emptyWorkspace(root: string) {
  const stat = await lstat(root)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await readdir(root)).some(name => name !== ".stow")) throw conflict()
  return {}
}

/** Fixed agent-side operations. Test injection maps only the clone transport. */
export async function executeRepositoryAction(input: Action, run: RepositoryGitRunner = git): Promise<ActionResult> {
  const binding = parseWorkspaceRepositoryBinding(input.binding)
  const { root, staging } = repositoryActionPaths(input)
  if (input.action === "cleanup") { await rm(staging, { recursive: true, force: true }); return {} }
  if (input.action === "empty") return emptyWorkspace(root)
  if (input.action === "clone") return cloneRepository(input, binding, staging, run)
  if (input.action === "publish") return publishBound(input, binding, root, run)
  if (input.action === "sync") return syncRepository(input, binding, root, run)
  if (input.action === "copy") {
    await emptyWorkspace(root)
    await boundedCommand(["cp", "-a", `${staging}/.`, root], dirname(root), 30_000)
    return {}
  }
  if (input.action === "verify") { await verifyCheckout(root, parseWorkspaceRepositoryReceipt(binding), run); return {} }
  throw conflict()
}

export async function invokeRepositoryAction(input: Action, agentCommand: (args: string[]) => string[]): Promise<ActionResult> {
  const child = spawn(agentCommand([process.execPath, import.meta.path, "--agent-action"]), {
    cwd: import.meta.dir, env: environment, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "pipe", detached: true,
  })
  // Drain stderr while the action runs; a full pipe would block a chatty Git.
  const errors = new Response(child.stderr as ReadableStream).text().catch(() => "")
  let timer: ReturnType<typeof setTimeout> | undefined
  const reader = child.stdout.getReader()
  try {
    const output = async () => {
      let bytes = 0, text = ""
      const decoder = new TextDecoder()
      for (;;) { const part = await reader.read(); if (part.done) return text; bytes += part.value.byteLength; if (bytes > 16_384) throw conflict(); text += decoder.decode(part.value, { stream: true }) }
    }
    const [code, text] = await Promise.race([
      Promise.all([child.exited, output()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(conflict()), 120_000) }),
    ])
    if (code !== 0) throw new WorkspaceRepositoryConflictError(boundedDetail(await errors))
    const result: unknown = JSON.parse(text)
    if (!result || typeof result !== "object" || Array.isArray(result)) throw conflict()
    if ("baseCommit" in result && (typeof result.baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.baseCommit))) throw conflict()
    return result as ActionResult
  } finally {
    if (timer) clearTimeout(timer)
    try { process.kill(-child.pid, "SIGKILL") } catch { if (child.exitCode === null) child.kill("SIGKILL") }
    void reader.cancel().catch(() => {})
    if (!await observedExit(child.exited)) throw conflict()
  }
}

type Intent = { phase: "intent" | "copying" | "bound"; binding: WorkspaceRepositoryBinding; staging: string }
interface HostOptions { workspace: string; stateRoot: string; runDir: string; perform: (input: Action) => Promise<ActionResult>; authorization?: () => string; syncGit?: RepositoryGitRunner }

/** Root-owned receipt survives controller restarts; archived mirror is untrusted. */
export class WorkspaceRepositoryHost {
  private requested: WorkspaceRepositoryBinding | undefined
  constructor(private readonly options: HostOptions) {}
  private path() { return join(this.options.runDir, BOUND_FILE) }
  private mirror() { return join(this.options.stateRoot, BOUND_FILE) }
  private read(path: string, trusted = false): unknown {
    if (!existsSync(path)) return undefined
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384 || (trusted && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) throw conflict()
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.size > 16_384 || (trusted && (opened.uid !== process.getuid?.() || (opened.mode & 0o077) !== 0))) throw conflict()
      const data = Buffer.alloc(16_385), bytes = readSync(fd, data, 0, data.length, 0)
      if (bytes > 16_384) throw conflict()
      return JSON.parse(data.subarray(0, bytes).toString("utf8"))
    } finally { closeSync(fd) }
  }
  private intent(): Intent | undefined {
    const value = this.read(this.path(), true)
    if (value === undefined) return undefined
    if (!value || typeof value !== "object" || !("phase" in value) || !["intent", "copying", "bound"].includes(String(value.phase)) || !("binding" in value) || !("staging" in value) || typeof value.staging !== "string" || !/^\/tmp\/aboiteau-bound-[0-9a-f-]{36}$/.test(value.staging)) throw conflict()
    const binding = parseWorkspaceRepositoryBinding(value.binding)
    if ((value.phase === "bound") !== (binding.status === "bound") && value.phase !== "copying") throw conflict()
    return { phase: value.phase as Intent["phase"], binding, staging: value.staging }
  }
  private publish(intent: Intent) {
    mkdirSync(this.options.runDir, { recursive: true, mode: 0o700 })
    const directory = lstatSync(this.options.runDir)
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.()) throw conflict()
    chmodSync(this.options.runDir, 0o700)
    const temp = `${this.path()}.${randomUUID()}.tmp`
    const fd = openSync(temp, "wx", 0o600)
    try { writeFileSync(fd, JSON.stringify(intent)); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temp, this.path())
    const dir = openSync(this.options.runDir, "r")
    try { fsyncSync(dir) } finally { closeSync(dir) }
  }
  private matching(left: WorkspaceRepositoryBinding, right: WorkspaceRepositoryBinding) {
    if (left.bindingID !== right.bindingID || !sameWorkspaceRepositorySelection(left, right) || (left.status === "bound" && right.status === "bound" && left.baseCommit !== right.baseCommit)) throw conflict()
  }
  configure(value: unknown): WorkspaceRepositoryBinding {
    const binding = parseWorkspaceRepositoryBinding(value)
    if (this.requested) this.matching(this.requested, binding)
    const current = this.intent()
    if (current) this.matching(current.binding, binding)
    this.requested = binding
    return binding
  }
  hasBinding(): boolean { return Boolean(this.requested || this.intent() || existsSync(this.mirror())) }
  /** Protected identity only; no Git, archived-mirror adoption or filesystem writes. */
  boundReceipt(value: unknown): WorkspaceRepositoryReceipt {
    const expected = parseWorkspaceRepositoryReceipt(value), intent = this.intent()
    if (!intent || intent.phase !== "bound") throw conflict()
    const receipt = parseWorkspaceRepositoryReceipt(intent.binding)
    this.matching(receipt, expected)
    return receipt
  }
  /** Verify the checkout when a caller has not already performed that check. */
  async verifiedReceipt(value: unknown): Promise<WorkspaceRepositoryReceipt> {
    const receipt = this.boundReceipt(value), intent = this.intent()
    if (!intent) throw conflict()
    await this.options.perform({ action: "verify", workspace: this.options.workspace, staging: intent.staging, binding: receipt })
    return receipt
  }
  /**
   * Push the working branch. The checkout is verified first, so a changed
   * remote, branch or base refuses instead of publishing something else.
   */
  async publishBranch(): Promise<{ commit: string; pushed: boolean }> {
    const intent = this.intent()
    if (!intent || intent.phase !== "bound") throw conflict()
    const receipt = parseWorkspaceRepositoryReceipt(intent.binding)
    const authorization = this.options.authorization?.()
    const result = await this.options.perform({
      action: "publish", workspace: this.options.workspace, staging: intent.staging, binding: receipt,
      ...(authorization ? { authorization } : {}),
    })
    if (typeof result.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.commit) ||
      typeof result.pushed !== "boolean") throw conflict()
    return { commit: result.commit, pushed: result.pushed }
  }
  async syncBranch(binding: WorkspaceRepositoryReceipt, commits: SyncCommits, token?: string, signal?: AbortSignal): Promise<WorkspaceSyncOutcome> {
    const receipt = this.boundReceipt(binding), intent = this.intent()
    if (!intent || (token !== undefined && !/^[A-Za-z0-9_]{20,255}$/.test(token))) throw conflict()
    const input: Action = { action: "sync", workspace: this.options.workspace, staging: intent.staging, binding: receipt, commits }
    const initial = (await this.options.perform(input)).sync
    if (initial === "dirty" || initial === "changed") return initial
    if (initial !== "current") throw conflict()
    signal?.throwIfAborted()
    return withSyncBundle(receipt, commits.target, this.options.syncGit ?? syncGit(token), async (bundle) => {
      if (!bundle) return "changed"
      signal?.throwIfAborted()
      const { sync } = await this.options.perform({ ...input, bundle })
      if (workspaceSyncOutcome(sync)) return sync
      throw conflict()
    })
  }
  selection(): WorkspaceRepositoryBinding | undefined { const intent = this.intent(); return intent?.phase === "bound" ? intent.binding : this.requested ?? intent?.binding }
  async prepare(): Promise<WorkspaceRepositoryReceipt> {
    let intent = this.intent()
    const binding = this.requested ?? intent?.binding
    if (!binding) throw conflict()
    if (intent) this.matching(intent.binding, binding)
    if (intent?.phase === "copying") throw conflict()
    if (intent?.phase === "bound") {
      const mirror = this.read(this.mirror())
      if (mirror !== undefined) this.matching(intent.binding, parseWorkspaceRepositoryReceipt(mirror))
    }
    const action = (kind: Action["action"], selected = intent?.binding ?? binding) => {
      const authorization = kind === "clone" ? this.options.authorization?.() : undefined
      return this.options.perform({ action: kind, workspace: this.options.workspace, staging: intent?.staging ?? `/tmp/aboiteau-bound-${randomUUID()}`, binding: selected, ...(authorization ? { authorization } : {}) })
    }
    if (!intent) {
      const mirror = this.read(this.mirror())
      if (mirror !== undefined) {
        if (binding.status !== "bound") throw conflict()
        const receipt = parseWorkspaceRepositoryReceipt(mirror)
        this.matching(receipt, binding)
        await action("verify", receipt)
        intent = { phase: "bound", binding: receipt, staging: `/tmp/aboiteau-bound-${randomUUID()}` }
        this.publish(intent)
      } else {
        if (binding.status !== "pending") throw conflict()
        await action("empty")
        intent = { phase: "intent", binding, staging: `/tmp/aboiteau-bound-${randomUUID()}` }
        this.publish(intent)
      }
    }
    if (intent.phase === "intent") {
      if (binding.status !== "pending") throw conflict()
      const cloned = await action("clone")
      const receipt = parseWorkspaceRepositoryReceipt({ ...binding, status: "bound", baseCommit: cloned.baseCommit })
      intent = { ...intent, phase: "copying", binding: receipt }
      this.publish(intent)
      await action("copy", receipt)
      await action("verify", receipt)
      intent = { ...intent, phase: "bound" }
      this.publish(intent)
      await action("cleanup", receipt).catch(() => {})
    }
    const receipt = parseWorkspaceRepositoryReceipt(intent.binding)
    await action("verify", receipt)
    mkdirSync(this.options.stateRoot, { recursive: true })
    const stateDirectory = lstatSync(this.options.stateRoot)
    if (!stateDirectory.isDirectory() || stateDirectory.isSymbolicLink() || stateDirectory.uid !== process.getuid?.()) throw conflict()
    // STATE_ROOT is agent-writable. Never follow the mirror path, even after a
    // preceding lstat: write a fresh exclusive inode and atomically replace it.
    const mirror = this.mirror(), temporaryMirror = `${mirror}.${randomUUID()}.tmp`
    const fd = openSync(temporaryMirror, "wx", 0o644)
    try { writeFileSync(fd, JSON.stringify(receipt)); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporaryMirror, mirror)
    return receipt
  }
}

if (import.meta.main && process.argv[2] === "--agent-action") {
  try {
    const reader = Bun.stdin.stream().getReader(), decoder = new TextDecoder()
    let input = "", bytes = 0
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 16_384) throw conflict(); input += decoder.decode(part.value, { stream: true }) }
    } finally { void reader.cancel().catch(() => {}) }
    const result = await executeRepositoryAction(JSON.parse(input))
    process.stdout.write(JSON.stringify(result))
  } catch { process.exitCode = 1 }
}
