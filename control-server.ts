/**
 * Container control server. The Durable Object talks to this on :4001 so the
 * container never needs R2 credentials: the DO streams checkpoints to R2.
 *
 * Local S3 ("hot"): native stow-s3 serves the registered workspace and reports
 * its private endpoint credentials over an inherited readiness descriptor.
 * R2 ("cold"): checkpoints are tar.gz streams the DO stores in R2.
 *
 * Snapshots (durable_object policy): the DO captures the writable root on
 * recycle and restores it on the next start. Image-bound, so a deploy that
 * changes the image makes the previous snapshot unusable.
 *
 * Trust split: this process runs as root; only creation of synthetic empty
 * Workspace infrastructure runs as root. Stow serving, OpenCode and every
 * operation that touches user files run as `agent`. Harness state lives outside the
 * checkout. Trusted mode still shares the agent UID with repository tools.
 *
 *   GET  /health      liveness
 *   GET  /status      { initialized, running, s3, stateCheckpoint }
 *   GET  /workspace/preflight  passive repository prerequisites; never starts runtime
 *   POST /start       start stow-s3 and opencode serve, wait until ready
 *   POST /restore?part=workspace|state   body = tar.gz, replaces that root
 *   POST /seed-state  body = tar.gz of the state root, seeds config + credentials
 *   GET  /checkpoint?part=workspace|state&since=  tar.gz or 204
 *   GET  /state-checkpoint  tar.gz of the state root (account seeding)
 *   ANY  /opencode/*  authenticated proxy to OpenCode on 127.0.0.1:4000
 *   GET  /integrations               OpenCode provider integrations
 *   POST /integrations/:id/connect/oauth            begin OAuth
 *   GET  /integrations/:id/connect/oauth/:attempt   poll attempt
 *   POST /integrations/:id/connect/oauth/:attempt/complete
 *   POST /integrations/:id/connect/key              save an API key
 *   GET  /models                     live model catalogue
 */

import { spawn } from "bun"
import { brokerConfig } from "./src/provider-proxy-config"
import { createHash, randomBytes } from "node:crypto"
import {
  constants,
  chownSync,
  chmodSync,
  existsSync,
  lchownSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { posix, relative } from "node:path"
import { buildPermissionRules, type PermissionLists } from "./src/permissions"
import {
  ACCOUNTING_POLICY_CONTENT,
  ACCOUNTING_POLICY_ID,
} from "./src/accounting-policy"
import { bearerAuthorized } from "./src/control-auth"
import { browserMcpEnvironment } from "./src/browser-mcp"
import { BROWSER_TUNNEL_ENV, browserTunnelFromEnv, startBrowserTunnel, type BrowserTunnel } from "./src/browser-tunnel"
import {
  browserAttachmentConfig,
  browserAttachmentEnv,
  clearBrowserAttachmentEnv,
  waitForBrowserDiscovery,
  type BrowserAttachmentConfig,
  type BrowserAttachmentState,
} from "./src/browser-attachment"
import { logEvent } from "./src/log"
import { parseWorkspacePreflight, type WorkspacePreflight } from "./src/workspace-preflight"
import { WorkspacePublishStale, WorkspaceRepositoryHost, invokeRepositoryAction } from "./workspace-repository"
import { parseWorkspaceRevision } from "./src/workspace-revision"
import { parseCommitRequest } from "./src/workspace-commit"
import { parseWorkspaceRepositoryBinding, repositoryConflictDetail, WorkspaceRepositoryConflictError, WorkspaceRepositoryValidationError, type WorkspaceRepositoryReceipt } from "./src/workspace-repository"
import { invokeWorkspaceCheckSnapshot, workspaceCheckSnapshotInput } from "./workspace-check-snapshot"
import { WORKSPACE_BASE_CHECK_HEAD_PATH, WORKSPACE_BASE_CHECK_SNAPSHOT_PATH } from "./src/workspace-check-snapshot"
import { invokeWorkspacePatch, readPatchBytes, WorkspacePatchSizeLimit, WorkspacePatchStale } from "./workspace-patch"
import { invokeWorkspaceSourceCapture, invokeWorkspaceSourceRestore, WorkspaceSourceCaptureTimeout } from "./workspace-source-checkpoint"
import { SOURCE_PATCH_LIMIT, WORKSPACE_SOURCE_CHECKPOINT, WORKSPACE_SOURCE_RESTORE } from "./src/workspace-source-checkpoint"
import { WorkspaceCompositeError } from "./workspace-composite"
import { parseWorkspacePatchRevision } from "./src/workspace-patch"
import { streamWorkspaceCheckSnapshot, WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER, WORKSPACE_CHECK_FORMAT_HEADER, WORKSPACE_CHECK_STREAM_FORMAT } from "./src/workspace-check-stream"
import { WORKSPACE_REVIEW_CHANGES_PATH } from "./src/workspace-review-changes"
import { createLifecycleGate, launchOpenCode, openCodeRunning, stopChild } from "./control-lifecycle"
import { assertSafeArchiveMembers, linkStaysInside, safeRelativeLink } from "./src/tar"
import {
  parseWorkspaceIdentity,
  parseWorkspaceReadiness,
  type WorkspaceIdentity,
  type WorkspaceReadiness,
} from "./stow-workspace"

const WORKSPACE = process.env.WORKSPACE ?? "/workspace"
/** Harness state: OpenCode config, credentials and database. Never the repo. */
const STATE_ROOT = process.env.ABOITEAU_STATE_DIR ?? "/var/lib/aboiteau/state"
const RUN_DIR = process.env.ABOITEAU_RUN_DIR ?? "/var/lib/aboiteau/run"
const STATE_DIR = process.env.XDG_DATA_HOME ?? `${STATE_ROOT}/data`
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT ?? 4000)
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? 4001)
const STOW_ROOT = `${STATE_ROOT}/stow`
const STOW_REGISTRY = `${STOW_ROOT}/registry`
const STOW_IDENTITY = `${STOW_ROOT}/identity.json`
const STOW_READY = `${process.env.ABOITEAU_RUN_DIR ?? "/var/lib/aboiteau/run"}/stow-ready.json`
const STOW_BUCKET = "aboiteau-workspace"
const STOW_BINARY = "/usr/local/bin/stow-s3"
/** Per-container bearer token supplied by the Durable Object at start. */
const CONTROL_TOKEN = process.env.CONTROL_TOKEN ?? ""
let workspaceRepo = process.env.WORKSPACE_REPO ?? ""
let workspaceBranch = process.env.WORKSPACE_BRANCH ?? "main"
/** GitHub token for cloning private repositories; memory only, never persisted. */
let githubToken = ""
const MARKER = `${STATE_ROOT}/initialized`
/** The unprivileged user that owns the workspace and runs OpenCode. */
const AGENT_UID = Number(process.env.AGENT_UID ?? 1001)
const AGENT_GID = Number(process.env.AGENT_GID ?? 1001)

let opencode: ReturnType<typeof spawn> | undefined
let opencodeGeneration: string | undefined
let opencodeEventPersistence = false
let stow: ReturnType<typeof spawn> | undefined
let stowReadiness: WorkspaceReadiness | undefined
let browserAttachment: BrowserAttachmentState = { enabled: false, ready: false, reason: "disabled" }
let browserTunnel: BrowserTunnel | undefined
let workspaceIdentity: WorkspaceIdentity | undefined
let opencodePassword = ""
const runLifecycle = createLifecycleGate()
const enqueueLifecycle = runLifecycle
const repositoryHost = new WorkspaceRepositoryHost({
  workspace: WORKSPACE, stateRoot: STATE_ROOT, runDir: RUN_DIR,
  perform: input => invokeRepositoryAction(input, asAgentCommand),
  // Read at clone time: /configure may set the token after this host is built.
  // A scoped proxy grant is preferred for the bound clone too; the real token
  // remains only for runtimes without GitEgress (explicit fallback).
  authorization: () => process.env.GIT_PROXY_TOKEN || githubToken,
})

/** The binding-conflict response, with the container's bounded reason. */
function repositoryConflictBody(error: unknown): Record<string, unknown> {
  const detail = repositoryConflictDetail(error)
  return { error: "Workspace repository binding conflicts with existing workspace state.", code: "WORKSPACE_REPOSITORY_CONFLICT", ...(detail ? { detail } : {}) }
}

/** Passive repository prerequisites; never starts a runtime. */
function workspacePreflightRoute(request: Request): Promise<Response> {
  if (request.method !== "GET") return Promise.resolve(new Response("method not allowed", { status: 405, headers: { allow: "GET" } }))
  return enqueueLifecycle(async () => {
    try {
      return Response.json(await workspacePreflight(), { headers: { "cache-control": "no-store" } })
    } catch {
      return Response.json({ error: "workspace preflight unavailable" }, { status: 503, headers: { "cache-control": "no-store" } })
    }
  })
}

/** Push the bound branch and report what moved. */
function workspacePublishRoute(request: Request, host: WorkspaceRepositoryHost): Promise<Response> {
  if (request.method !== "POST") return Promise.resolve(new Response("method not allowed", { status: 405, headers: { allow: "POST" } }))
  return enqueueLifecycle(async () => {
    try {
      const input = await workspaceCheckRequest(request)
      if (typeof input.token !== "string") throw new WorkspacePublishStale()
      const revision = parseWorkspaceRevision(input.revision)
      request.signal.throwIfAborted()
      return Response.json(await host.publishBranch(revision, input.token), { headers: { "cache-control": "no-store" } })
    } catch (error) {
      const stale = error instanceof WorkspacePublishStale
      return Response.json({ code: stale ? "WORKSPACE_PUBLICATION_STALE" : "WORKSPACE_PUBLISH_UNAVAILABLE" }, {
        status: stale ? 409 : 503, headers: { "cache-control": "no-store" },
      })
    }
  })
}

/** Committed snapshot or head for a bound checkout. */
function workspaceCheckSnapshotRoute(request: Request, mode: Parameters<typeof workspaceCheckSnapshotInput>[0], host: WorkspaceRepositoryHost): Promise<Response> {
  if (request.method !== "POST") return Promise.resolve(new Response("method not allowed", { status: 405, headers: { allow: "POST" } }))
  return enqueueLifecycle(async () => {
    try {
      const body = await workspaceCheckRequest(request)
      const receipt = host.boundReceipt(body.workspaceRepository)
      const input = workspaceCheckSnapshotInput(mode, body, WORKSPACE, receipt)
      const result = await invokeWorkspaceCheckSnapshot(input, asAgentCommand)
      host.boundReceipt(receipt)
      if (mode === "snapshot" || mode === "base-snapshot") {
        if (!("canonicalJSON" in result)) throw new Error("invalid snapshot result")
        const headMode = mode === "snapshot" ? "head" : "base-head"
        const after = await invokeWorkspaceCheckSnapshot({ mode: headMode, workspace: WORKSPACE, workspaceRepository: receipt }, asAgentCommand)
        if (after.commit !== result.commit || after.tree !== result.tree) throw new Error("workspace moved during capture")
        if (request.headers.get(WORKSPACE_CHECK_FORMAT_HEADER) !== WORKSPACE_CHECK_STREAM_FORMAT) {
          return new Response(result.canonicalJSON, { headers: { "content-type": "application/json", "cache-control": "no-store" } })
        }
        const { bytes, body: source } = streamWorkspaceCheckSnapshot(result)
        return new Response(source, { headers: { "content-type": "application/json", "cache-control": "no-store", [WORKSPACE_CHECK_BYTES_HEADER]: String(bytes),
          [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT, [WORKSPACE_CHECK_DIGEST_HEADER]: result.snapshotSHA256 } })
      }
      return Response.json(result, { headers: { "cache-control": "no-store" } })
    } catch {
      return Response.json({ error: "Committed workspace inspection is unavailable or no longer matches the bound repository.", code: "WORKSPACE_CHECK_SNAPSHOT_UNAVAILABLE" }, { status: 409, headers: { "cache-control": "no-store" } })
    }
  })
}

function workspacePatchRoute(request: Request, host: WorkspaceRepositoryHost): Promise<Response> {
  if (request.method !== "POST") return Promise.resolve(new Response("method not allowed", { status: 405, headers: { allow: "POST" } }))
  return enqueueLifecycle(async () => {
    const headers = { "cache-control": "no-store" }
    try {
      request.signal.throwIfAborted()
      const body = await workspaceCheckRequest(request)
      const workspaceRepository = host.boundReceipt(body.workspaceRepository)
      const revision = parseWorkspacePatchRevision(body.base, body.commit, body.tree)
      const mode = new URL(request.url).pathname === WORKSPACE_REVIEW_CHANGES_PATH ? "changes" : "patch"
      const diff = await invokeWorkspacePatch({ workspace: WORKSPACE, workspaceRepository, revision }, asAgentCommand, mode)
      host.boundReceipt(workspaceRepository)
      return new Response(diff, { headers: { ...headers, "content-type": mode === "changes" ? "application/json" : "application/octet-stream" } })
    } catch (error) {
      const stale = error instanceof WorkspacePatchStale || error instanceof WorkspaceRepositoryConflictError
      return new Response(null, { status: error instanceof WorkspacePatchSizeLimit ? 413 : stale ? 409 : 503, headers })
    }
  })
}

const COMMIT_OUTPUT_LIMIT = 8192
const COMMIT_DEADLINE_MS = 20_000

/** Run one git command as the agent user, with bounded output and no hooks. */
async function runCommitGit(args: string[]): Promise<{ code: number; output: string }> {
  const child = spawn(asAgentCommand(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", WORKSPACE, ...args]), {
    cwd: WORKSPACE, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin", HOME: STATE_ROOT, LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Aboiteau", GIT_AUTHOR_EMAIL: "aboiteau@chesterhill.ca",
      GIT_COMMITTER_NAME: "Aboiteau", GIT_COMMITTER_EMAIL: "aboiteau@chesterhill.ca",
    },
  })
  const read = async (stream: ReadableStream<Uint8Array> | null): Promise<string> => {
    if (!stream) return ""
    let size = 0, output = ""
    const reader = stream.getReader(), decoder = new TextDecoder()
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) return output
        size += part.value.byteLength
        if (size > COMMIT_OUTPUT_LIMIT) return output
        output += decoder.decode(part.value, { stream: true })
      }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
  }
  const timer = setTimeout(() => child.kill("SIGKILL"), COMMIT_DEADLINE_MS)
  try {
    const [code, out, err] = await Promise.all([child.exited, read(child.stdout), read(child.stderr)])
    return { code, output: (out + err).slice(0, COMMIT_OUTPUT_LIMIT) }
  } finally { clearTimeout(timer) }
}

/** Commit only the files the agent named. No amend, all, force or pathspec expansion. */
function workspaceCommitRoute(request: Request): Promise<Response> {
  const headers = { "cache-control": "no-store" }
  if (request.method !== "POST") return Promise.resolve(new Response(null, { status: 405, headers: { ...headers, allow: "POST" } }))
  return enqueueLifecycle(async () => {
    const parsed = parseCommitRequest(await request.json().catch(() => undefined))
    if (typeof parsed === "string") return Response.json({ error: parsed }, { status: 400, headers })
    try {
      const added = await runCommitGit(["add", "--", ...parsed.paths])
      if (added.code !== 0) return Response.json({ error: "git add refused the paths", detail: added.output }, { status: 409, headers })
      const committed = await runCommitGit(["commit", "--no-verify", "-m", parsed.message, "--", ...parsed.paths])
      if (committed.code !== 0) return Response.json({ error: "nothing to commit or the commit was refused", detail: committed.output }, { status: 409, headers })
      const head = await runCommitGit(["rev-parse", "HEAD"])
      return Response.json({ committed: true, commit: head.code === 0 ? head.output.trim() : "", paths: parsed.paths }, { headers })
    } catch { return Response.json({ error: "commit unavailable" }, { status: 503, headers }) }
  })
}

const workspaceDeliveryRoutes = new Map([
  ["/workspace/publish-reviewed", workspacePublishRoute],
  ["/workspace/commit", workspaceCommitRoute],
  ["/workspace/review/patch", workspacePatchRoute],
  [WORKSPACE_REVIEW_CHANGES_PATH, workspacePatchRoute],
  [WORKSPACE_BASE_CHECK_HEAD_PATH, (request, host) => workspaceCheckSnapshotRoute(request, "base-head", host)],
  [WORKSPACE_BASE_CHECK_SNAPSHOT_PATH, (request, host) => workspaceCheckSnapshotRoute(request, "base-snapshot", host)],
  ["/workspace/sync", workspaceSyncRoute],
  [WORKSPACE_SOURCE_CHECKPOINT, workspaceSourceCheckpointRoute],
  [WORKSPACE_SOURCE_RESTORE, workspaceSourceRestoreRoute],
])

async function workspaceSourceCheckpointRoute(request: Request, host: WorkspaceRepositoryHost): Promise<Response> {
  const headers = { "cache-control": "no-store" }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, allow: "POST" } })
  // The source read has its own scratch index. A slow full archive cannot hold its lock.
  try {
    request.signal.throwIfAborted()
    const body = await workspaceCheckRequest(request)
    const workspaceRepository = host.boundReceipt(body.workspaceRepository)
    const patch = await invokeWorkspaceSourceCapture({ workspace: WORKSPACE, workspaceRepository }, asAgentCommand)
    host.boundReceipt(workspaceRepository)
    return new Response(patch, { headers: { ...headers, "content-type": "application/octet-stream" } })
  } catch (error) {
    if (error instanceof WorkspaceSourceCaptureTimeout) return new Response(null, { status: 504, headers })
    if (error instanceof WorkspacePatchSizeLimit) return new Response(null, { status: 413, headers })
    if (error instanceof WorkspacePatchStale || error instanceof WorkspaceRepositoryConflictError) return new Response(null, { status: 409, headers })
    return new Response(null, { status: 503, headers })
  }
}

/**
 * Reconcile Git-owned entries after the Stow (regular-file) side of a restore.
 * The body is the verified source patch; Stow never receives a symlink.
 */
function workspaceSourceRestoreRoute(request: Request): Promise<Response> {
  const headers = { "cache-control": "no-store" }
  if (request.method !== "POST") return Promise.resolve(new Response(null, { status: 405, headers: { ...headers, allow: "POST" } }))
  return enqueueLifecycle(async () => {
    try {
      request.signal.throwIfAborted()
      if (!request.body) return new Response(null, { status: 400, headers })
      const patch = await readPatchBytes(request.body, SOURCE_PATCH_LIMIT)
      if (patch.byteLength === 0) return new Response(null, { status: 400, headers })
      return Response.json(await invokeWorkspaceSourceRestore({ workspace: WORKSPACE }, patch, asAgentCommand), { headers })
    } catch (error) {
      if (error instanceof WorkspaceCompositeError) return new Response(null, { status: 409, headers })
      if (error instanceof WorkspacePatchSizeLimit) return new Response(null, { status: 413, headers })
      if (error instanceof WorkspaceSourceCaptureTimeout) return new Response(null, { status: 504, headers })
      return new Response(null, { status: 503, headers })
    }
  })
}

function workspaceSyncRoute(request: Request, host: WorkspaceRepositoryHost): Promise<Response> {
  if (request.method !== "POST") return Promise.resolve(new Response(null, { status: 405, headers: { allow: "POST" } }))
  return enqueueLifecycle(async () => {
    try {
      request.signal.throwIfAborted()
      const body = await workspaceCheckRequest(request)
      const receipt = host.boundReceipt(body.workspaceRepository)
      const { expected, target, token } = body
      if (typeof expected !== "string" || typeof target !== "string" || (token !== undefined && typeof token !== "string")) {
        return new Response(null, { status: 400 })
      }
      return Response.json(await host.syncBranch(receipt, { expected, target }, token, request.signal))
    } catch { return new Response(null, { status: 409 }) }
  })
}

/** Fixed, trusted inspector only; repository scripts are never executed here. */
async function workspacePreflight(): Promise<WorkspacePreflight> {
  const child = spawn(asAgentCommand([process.execPath, `${import.meta.dir}/workspace-preflight.ts`, WORKSPACE]), {
    cwd: import.meta.dir,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/nonexistent",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  })
  const reader = child.stdout.getReader()
  let deadline: ReturnType<typeof setTimeout> | undefined
  const output = async () => {
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > 64 * 1024) throw new Error("preflight output limit")
      chunks.push(next.value)
    }
    return Buffer.concat(chunks).toString("utf8")
  }
  try {
    const [code, stdout] = await Promise.race([
      Promise.all([child.exited, output()]),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("preflight timed out")), 10_000)
      }),
    ])
    if (code !== 0) throw new Error("preflight inspector failed")
    return parseWorkspacePreflight(JSON.parse(stdout))
  } finally {
    if (deadline !== undefined) clearTimeout(deadline)
    // The trusted inspector and its fixed git probes share this process group.
    // A timeout/output failure must not leave descendants holding lifecycle work.
    try { process.kill(-child.pid, "SIGKILL") } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
        child.kill("SIGKILL")
      }
    }
    void reader.cancel().catch(() => {})
    const stopped = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(2_000).then(() => false),
    ])
    if (!stopped) throw new Error("preflight inspector stop unconfirmed")
  }
}

async function workspaceCheckRequest(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) throw new Error("missing check request")
  const reader = request.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const read = async () => {
      let bytes = 0, text = ""
      for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 4096) throw new Error("check request limit"); text += decoder.decode(part.value, { stream: true }) }
      const value: unknown = JSON.parse(text + decoder.decode())
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid check request")
      return value as Record<string, unknown>
    }
    return await Promise.race([read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("check request timeout")), 5_000) })])
  } finally { if (timer) clearTimeout(timer); void reader.cancel().catch(() => {}) }
}

function basicAuth(password: string): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
}

function nativeWorkspaceAvailable(): boolean {
  if (!stow || stow.exitCode !== null) {
    stowReadiness = undefined
    rmSync(STOW_READY, { force: true })
    return false
  }
  return stowReadiness !== undefined
}

/**
 * Drop privileges for a command.
 *
 * Bun's `spawn` accepts `uid`/`gid` but ignores them on Linux (verified in the
 * image: a child spawned with uid 1001 still ran as root). `setpriv` is part of
 * util-linux and performs the setuid/setgid exec reliably, while preserving the
 * curated environment Bun passes.
 */
export function buildAgentCommand(
  command: string[],
  uid = AGENT_UID,
  gid = AGENT_GID,
): string[] {
  return [
    "setpriv",
    "--reuid",
    String(uid),
    "--regid",
    String(gid),
    "--init-groups",
    "--",
    ...command,
  ]
}

/** Drop privileges only when running as root (the container); local tests run
 * unprivileged already and setpriv is Linux-only. */
export function asAgentCommand(command: string[]): string[] {
  if (typeof process.getuid === "function" && process.getuid() !== 0) return command
  return buildAgentCommand(command)
}

/**
 * OpenCode's own HTTP API, for onboarding: provider integrations and the live
 * model catalogue. The DO is the only caller; never exposed publicly.
 */
async function opencodeFetch(path: string, init?: { method?: string; body?: unknown }): Promise<Response> {
  if (!nativeWorkspaceAvailable()) {
    return Response.json({ error: "native workspace is not ready" }, { status: 503 })
  }
  if (!openCodeRunning(opencode)) {
    return Response.json({ error: "OpenCode is not running" }, { status: 503 })
  }
  return fetch(`http://127.0.0.1:${OPENCODE_PORT}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      ...basicAuth(opencodePassword),
      ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(60_000),
  })
}

/**
 * Credential header for one private clone.
 *
 * Git accepts the same config through GIT_CONFIG_COUNT/KEY/VALUE. The token is
 * deliberately not an argument: the clone runs as root, and argv is visible to
 * every UID. A root-only environment is not readable by the agent.
 */
export function cloneEnvironment(token: string): Record<string, string> {
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64")
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${encoded}`,
  }
}

/** Clone arguments; credentials travel in {@link cloneEnvironment}, never argv. */
export function cloneArgs(repo: string, branch = workspaceBranch): string[] {
  return ["clone", "--depth", "1", "--branch", branch, repo]
}

/** GitHub-only credential injection for a clone of `repo`. */
export function gitCloneEnvironment(repo: string, proxyToken: string | undefined, fallbackToken: string): Record<string, string> {
  if (!/^https:\/\/github\.com\//.test(repo)) return {}
  if (proxyToken) {
    const encoded = Buffer.from(`x-access-token:${proxyToken}`).toString("base64")
    return {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "url.http://git.aboiteau/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_CONFIG_KEY_1: "http.http://git.aboiteau/.extraheader",
      GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${encoded}`,
    }
  }
  return fallbackToken ? cloneEnvironment(fallbackToken) : {}
}

function cloneEnvironmentFor(repo: string): Record<string, string> {
  return gitCloneEnvironment(repo, process.env.GIT_PROXY_TOKEN, githubToken)
}

/**
 * Clone as root so the credential environment stays outside the agent's UID.
 * The caller copies the result into /workspace and hands ownership back.
 */
function cloneWorkspace(repo: string, target: string) {
  return spawn(["git", ...cloneArgs(repo), target], {
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: STATE_ROOT,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      ...cloneEnvironmentFor(repo),
    },
    stdout: "ignore",
    stderr: "pipe",
  })
}

export async function waitFor(url: string, attempts = 150, headers?: Record<string, string>, child?: Bun.Subprocess): Promise<void> {
  const deadline = performance.now() + attempts * 200
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (child && !openCodeRunning(child)) throw new Error("OpenCode exited during readiness")
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, Math.ceil(remaining)))),
      })
      if (res.ok) return
    } catch {
      /* not ready */
    }
    const pause = Math.min(200, deadline - performance.now())
    if (attempt + 1 < attempts && pause > 0) await Bun.sleep(pause)
  }
  throw new Error("OpenCode did not become ready")
}

function expectedWorkspace() {
  return { root: WORKSPACE, registryDir: STOW_REGISTRY, bucket: STOW_BUCKET }
}

type PhaseTimings = Record<string, number>

/**
 * Per-operation phase timings for the cold path. They are deliberately
 * best-effort and additive: a slow phase must not change control flow. The
 * DO logs them with `container.ready` so a deployed cold start can be split
 * into image start, restore, stow readiness and OpenCode readiness.
 */
function phaseTimer() {
  const startedAt = performance.now()
  const marks: PhaseTimings = {}
  return {
    mark(name: string): void {
      marks[name] = Math.round(performance.now() - startedAt)
    },
    snapshot(): PhaseTimings {
      return { ...marks, totalMs: Math.round(performance.now() - startedAt) }
    },
  }
}

function loadWorkspaceIdentity(): WorkspaceIdentity {
  if (workspaceIdentity) return workspaceIdentity
  const identityStat = tryLstat(STOW_IDENTITY)
  if (!identityStat || !identityStat.isFile() || identityStat.isSymbolicLink()) {
    throw new Error("native workspace identity is missing or unsafe")
  }
  try {
    const value = JSON.parse(readFileSync(STOW_IDENTITY, "utf8")) as unknown
    workspaceIdentity = parseWorkspaceIdentity(value, expectedWorkspace())
  } catch {
    throw new Error("native workspace identity is invalid")
  }
  const rootStat = tryLstat(WORKSPACE)
  const metadataStat = tryLstat(`${WORKSPACE}/.stow`)
  const manifestStat = tryLstat(`${WORKSPACE}/.stow/manifest.json`)
  const registryStat = tryLstat(STOW_REGISTRY)
  if (
    !rootStat?.isDirectory() || rootStat.isSymbolicLink() ||
    !metadataStat?.isDirectory() || metadataStat.isSymbolicLink() ||
    !manifestStat?.isFile() || manifestStat.isSymbolicLink() ||
    !registryStat?.isDirectory() || registryStat.isSymbolicLink()
  ) {
    workspaceIdentity = undefined
    throw new Error("native workspace identity does not match restored workspace data")
  }
  return workspaceIdentity
}

async function prepareWorkspaceIdentity(): Promise<WorkspaceIdentity> {
  if (tryLstat(STOW_IDENTITY)) return loadWorkspaceIdentity()
  if (initialized() || tryLstat(STOW_ROOT)) {
    throw new Error("native workspace identity is missing from existing state")
  }

  let rootExists = false
  try {
    const rootStat = lstatSync(WORKSPACE)
    rootExists = true
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || readdirSync(WORKSPACE).length !== 0) {
      throw new Error("native workspace cannot initialize a nonempty or unsafe workspace root")
    }
  } catch (error) {
    if (isENOENT(error)) rootExists = false
    else throw error
  }
  if (rootExists) rmdirSync(WORKSPACE)

  const inputDir = `${RUN_DIR}/stow-empty-input-${randomBytes(8).toString("hex")}`
  const manifestPath = `${RUN_DIR}/stow-manifest-${randomBytes(8).toString("hex")}.json`
  mkdirSync(inputDir, { recursive: false, mode: 0o700 })
  const manifest = {
    version: 1,
    root: WORKSPACE,
    working_directory: ".",
    registry_dir: STOW_REGISTRY,
    bucket: STOW_BUCKET,
    // Stow records these at prepare and refuses to widen them on resume, so a
    // fresh workspace must be created with room for a repository checkout.
    // Its defaults (64 MiB / 10k objects) are smaller than a normal clone.
    max_bytes: stowLimit("STOW_MAX_BYTES", 1 << 30),
    max_objects: stowLimit("STOW_MAX_OBJECTS", 200_000),
    inputs: [{ source: inputDir, destination: "." }],
  }
  writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600, flag: "wx" })
  try {
    const proc = spawn([STOW_BINARY, "workspace", "prepare", "--manifest", manifestPath], {
      stdout: "pipe",
      stderr: "ignore",
    })
    const outputPromise = new Response(proc.stdout as ReadableStream).text()
    const result = await awaitChildExitBounded(proc, 30_000, "native workspace prepare")
    if (result.timedOut || result.code !== 0) throw new Error("native workspace prepare failed")
    const output = await outputPromise
    let identity: WorkspaceIdentity
    try {
      identity = parseWorkspaceIdentity(JSON.parse(output) as unknown, expectedWorkspace())
    } catch {
      throw new Error("native workspace prepare returned invalid identity")
    }
    // Root creates only the empty Workspace infrastructure. Native workspace
    // files and all serving/writer operations are owned by the agent.
    chownTreeRequired(WORKSPACE, AGENT_UID, AGENT_GID)
    chownTreeRequired(STOW_ROOT, AGENT_UID, AGENT_GID)
    const temporaryIdentity = `${STOW_IDENTITY}.${randomBytes(6).toString("hex")}.tmp`
    writeFileSync(temporaryIdentity, JSON.stringify(identity), { mode: 0o600, flag: "wx" })
    chownSync(temporaryIdentity, AGENT_UID, AGENT_GID)
    renameSync(temporaryIdentity, STOW_IDENTITY)
    workspaceIdentity = identity
    return identity
  } finally {
    rmSync(inputDir, { recursive: true, force: true })
    rmSync(manifestPath, { force: true })
  }
}

export function buildStowEnv(source: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: source.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: source.HOME ?? STATE_ROOT,
    WORKSPACE,
    XDG_DATA_HOME: source.XDG_DATA_HOME ?? `${STATE_ROOT}/data`,
    XDG_CONFIG_HOME: source.XDG_CONFIG_HOME ?? `${STATE_ROOT}/config`,
    XDG_CACHE_HOME: source.XDG_CACHE_HOME ?? `${STATE_ROOT}/cache`,
  }
  if (source.LANG) env.LANG = source.LANG
  if (source.TERM) env.TERM = source.TERM
  return env
}

/** A positive integer from the environment, or the default. */
function stowLimit(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/** The last few lines the native server printed, bounded and single-line. */
function boundedStowDetail(text: string): string {
  return text.trim().split("\n").slice(-3).join(" | ").slice(-600)
}

/** The readiness failure with the native server's own reason appended. */
function withStowDetail(error: unknown, detail: string): Error {
  const message = error instanceof Error ? error.message : "native workspace failed"
  return new Error(detail ? `${message}: ${detail}` : message)
}

function waitForWorkspaceReadiness(
  processHandle: ReturnType<typeof spawn>,
  identity: WorkspaceIdentity,
  // First serve indexes the whole workspace tree before writing readiness;
  // a large bound checkout (tens of thousands of files) legitimately takes
  // minutes on a single-vCPU container. Ceiling only, not a wait.
  timeoutMs = 600_000,
): Promise<WorkspaceReadiness> {
  const deadline = performance.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (processHandle.exitCode !== null) return reject(new Error("native workspace server exited before readiness"))
      try {
        const readiness = parseWorkspaceReadiness(JSON.parse(readFileSync(STOW_READY, "utf8")) as unknown, identity)
        resolve(readiness)
        return
      } catch (error) {
        if (error instanceof SyntaxError || isENOENT(error)) {
          // The descriptor is written atomically by the native process to its
          // inherited pipe-backed file. Partial JSON is retried until deadline.
        } else if (error instanceof Error && error.message === "invalid workspace readiness") {
          reject(error)
          return
        }
      }
      if (performance.now() >= deadline) {
        reject(new Error("native workspace readiness timed out"))
        return
      }
      setTimeout(poll, 100)
    }
    poll()
  })
}

async function ensureStow(): Promise<void> {
  if (stow && stow.exitCode === null && stowReadiness) return
  if (openCodeRunning(opencode)) {
    await stopChild(opencode, "OpenCode")
    opencode = undefined
    opencodePassword = ""
    opencodeGeneration = undefined
    opencodeEventPersistence = false
  }
  if (stow && stow.exitCode === null) await stopChild(stow, "native workspace")
  if (stow) stow = undefined
  stowReadiness = undefined
  const identity = await prepareWorkspaceIdentity()
  rmSync(STOW_READY, { force: true })
  const launcher = [
    "umask 077; : > \"$1\"; chmod 0600 \"$1\"; exec 3>\"$1\"; uid=$2; gid=$3; shift 3; exec setpriv --reuid \"$uid\" --regid \"$gid\" --init-groups -- \"$@\"",
    "stow-workspace-launcher",
    STOW_READY,
    String(AGENT_UID),
    String(AGENT_GID),
    STOW_BINARY,
    "workspace",
    "serve",
    "--id",
    identity.workspace_id,
    "--registry-dir",
    STOW_REGISTRY,
    "--ready-fd",
    "3",
  ]
  stow = spawn(["bash", "-c", ...launcher], {
    cwd: WORKSPACE,
    env: buildStowEnv(process.env),
    stdout: "ignore",
    // Its own words are the only way to know why it refused a workspace.
    stderr: "pipe",
  })
  const stowErrors = new Response(stow.stderr as ReadableStream).text().catch(() => "")
  try {
    stowReadiness = await waitForWorkspaceReadiness(stow, identity)
    if (!nativeWorkspaceAvailable()) throw new Error("native workspace server exited after readiness")
  } catch (error) {
    const detail = boundedStowDetail(await stowErrors)
    await stopChild(stow, "native workspace")
    stow = undefined
    stowReadiness = undefined
    rmSync(STOW_READY, { force: true })
    throw withStowDetail(error, detail)
  }
}

/**
 * Validate the externally provisioned CrabScape endpoint before OpenCode starts.
 * A missing or stale browser is a degraded capability, not an admission failure,
 * unless the operator explicitly marks it required.
 */
async function ensureBrowserAttachment(): Promise<void> {
  if (process.env.CRAB_BROWSER_ENABLED !== "1") {
    browserAttachment = {
      enabled: false,
      ready: false,
      reason: process.env.CRAB_BROWSER_MCP ? "unmanaged (CRAB_BROWSER_ENABLED is not 1)" : "disabled",
    }
    return
  }
  if (!(await ensureBrowserTunnel())) return
  const config = parseBrowserAttachment()
  if (config) await attachBrowser(config)
}

/**
 * A tunnel replaces the direct endpoint: `cloudflared access tcp` opens a
 * loopback port and the attachment uses it. The service-token secrets and the
 * browser token are cleared from this process once they are consumed, so the
 * agent never inherits them.
 */
async function ensureBrowserTunnel(): Promise<boolean> {
  if (browserTunnel) return true
  let spec
  try {
    spec = browserTunnelFromEnv(process.env)
  } catch (error) {
    return tunnelUnavailable(error)
  }
  if (!spec) return true
  try {
    browserTunnel = await startBrowserTunnel(spec, {
      spawn: (tunnel) => Bun.spawn([tunnel.binary, ...tunnel.args], {
        env: { ...process.env, ...tunnel.env },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    })
    process.env.CRAB_BROWSER_TCP = `127.0.0.1:${spec.port}`
    process.env.CRAB_BROWSER_TOKEN_FILE = spec.tokenFile
    process.once("exit", () => browserTunnel?.stop())
    logEvent("browser.tunnel", { hostname: spec.hostname, port: spec.port })
  } catch (error) {
    return tunnelUnavailable(error)
  } finally {
    for (const name of BROWSER_TUNNEL_ENV) delete process.env[name]
  }
  return true
}

function tunnelUnavailable(error: unknown): false {
  const reason = error instanceof Error ? error.message : String(error)
  setBrowserUnavailable(reason)
  if (process.env.CRAB_BROWSER_REQUIRED === "1") throw error
  logEvent("browser.unavailable", { reason })
  return false
}

function parseBrowserAttachment(): BrowserAttachmentConfig | undefined {
  try {
    const config = browserAttachmentConfig(process.env)
    if (config.enabled) return config
    setBrowserUnavailable(config.reason)
    return
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    setBrowserUnavailable(reason)
    if (process.env.CRAB_BROWSER_REQUIRED === "1") throw error
    logEvent("browser.unavailable", { reason })
    return
  }
}

async function attachBrowser(config: BrowserAttachmentConfig): Promise<void> {
  try {
    if (config.transport === "support-dir") await waitForBrowserDiscovery(config.supportDir)
    for (const [name, value] of Object.entries(browserAttachmentEnv(config))) process.env[name] = value
    browserAttachment = {
      enabled: true,
      ready: true,
      mode: config.mode,
      transport: config.transport,
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    setBrowserUnavailable(reason, config)
    if (config.required) throw error
    logEvent("browser.unavailable", { reason })
  }
}

function setBrowserUnavailable(reason: string, config?: BrowserAttachmentConfig): void {
  clearBrowserAttachmentEnv(process.env)
  browserAttachment = {
    enabled: Boolean(config),
    ready: false,
    ...(config ? { mode: config.mode, transport: config.transport } : {}),
    reason,
  }
}

async function startOpencode(): Promise<void> {
  if (!nativeWorkspaceAvailable()) throw new Error("native workspace readiness is required before OpenCode")
  if (!openCodeRunning(opencode)) {
    if (opencode) {
      opencode = undefined
      opencodeGeneration = undefined
      opencodeEventPersistence = false
    }
    // OpenCode v2 requires a password. Use the configured one if present so the
    // Worker and container can share it; otherwise generate a per-start secret.
    opencodePassword = process.env.OPENCODE_PASSWORD ?? randomBytes(32).toString("base64url")
    opencodeGeneration = randomBytes(24).toString("base64url")
    opencode = launchOpenCode(
      asAgentCommand(["bun", "/app/runtime/opencode/server.ts"]),
      WORKSPACE, buildOpencodeEnv(process.env, opencodePassword, stowReadiness),
    )
  }
  // A surviving process still needs a fresh health proof after a previous
  // readiness timeout before readiness is advertised again.
  opencodeEventPersistence = false
  // 900 attempts x 200ms: first boot in a large bound workspace legitimately
  // takes longer than the old 60s window to answer /api/info.
  await verifyOpenCode(opencode)
  opencodeEventPersistence = true
}

async function verifyOpenCode(child: Bun.Subprocess): Promise<void> {
  const start = performance.now()
  try {
    await waitFor(`http://127.0.0.1:${OPENCODE_PORT}/api/info`, 900, basicAuth(opencodePassword), child)
    if (!nativeWorkspaceAvailable()) throw new Error("native workspace exited during OpenCode readiness")
    if (!openCodeRunning(child)) throw new Error("OpenCode exited during readiness")
  } catch {
    const reasonCode = !openCodeRunning(child) ? "early_exit"
      : nativeWorkspaceAvailable() ? "timeout" : "workspace_unavailable"
    logEvent("opencode.failed", { stage: "readiness", reasonCode, durationMs: Math.round(performance.now() - start) })
    throw new Error("OpenCode failed readiness")
  }
  logEvent("opencode.ready", { durationMs: Math.round(performance.now() - start) })
}

/**
 * Environment handed to OpenCode. Explicitly allowlisted: the agent's tools
 * inherit this, so the control-plane token and unrelated Worker secrets must
 * never be included.
 */
export function buildOpencodeEnv(
  source: Record<string, string | undefined>,
  password: string,
  readiness: WorkspaceReadiness | undefined,
): Record<string, string> {
  if (!readiness) throw new Error("validated native workspace readiness is required")
  const env: Record<string, string> = {
    PATH: source.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: source.HOME ?? STATE_ROOT,
    WORKSPACE,
    XDG_DATA_HOME: source.XDG_DATA_HOME ?? `${STATE_ROOT}/data`,
    XDG_CONFIG_HOME: source.XDG_CONFIG_HOME ?? `${STATE_ROOT}/config`,
    XDG_CACHE_HOME: source.XDG_CACHE_HOME ?? `${STATE_ROOT}/cache`,
    XDG_STATE_HOME: source.XDG_STATE_HOME ?? `${source.HOME ?? STATE_ROOT}/.local/state`,
    OPENCODE_PORT: String(OPENCODE_PORT),
    OPENCODE_PASSWORD: password,
    OPENCODE_SERVER_PASSWORD: password,
    // Fixed by the harness so project config cannot re-enable detached billing.
    // Caller-provided OPENCODE_CONFIG_CONTENT is intentionally not forwarded.
    OPENCODE_CONFIG_CONTENT: ACCOUNTING_POLICY_CONTENT,
    S3_ENDPOINT: readiness.endpoint,
    S3_REGION: readiness.region,
    S3_BUCKET: readiness.bucket,
    S3_ACCESS_KEY_ID: readiness.access_key_id,
    S3_SECRET_ACCESS_KEY: readiness.secret_access_key,
    ...opencodeFeedbackEnvironment(source),
    ...browserMcpEnvironment(source),
    ...opencodeAgentToolEnvironment(source),
    ...opencodeWorkspaceStatusEnvironment(source),
  }
  if (source.LANG) env.LANG = source.LANG
  if (source.TERM) env.TERM = source.TERM
  return env
}

/** Only the scoped tool token crosses into the agent process, never the control token. */
function opencodeAgentToolEnvironment(source: Record<string, string | undefined>): Record<string, string> {
  const { ABOITEAU_ORIGIN, ABOITEAU_CONVERSATION, ABOITEAU_TOOL_TOKEN } = source
  if (!ABOITEAU_ORIGIN || !ABOITEAU_CONVERSATION || !ABOITEAU_TOOL_TOKEN) return {}
  return { ABOITEAU_ORIGIN, ABOITEAU_CONVERSATION, ABOITEAU_TOOL_TOKEN }
}

function opencodeWorkspaceStatusEnvironment(source: Record<string, string | undefined>): Record<string, string> {
  const { ABOITEAU_WORKSPACE_STATUS_ORIGIN, ABOITEAU_WORKSPACE_STATUS_CONVERSATION, ABOITEAU_WORKSPACE_STATUS_TOKEN } = source
  if (!ABOITEAU_WORKSPACE_STATUS_ORIGIN || !ABOITEAU_WORKSPACE_STATUS_CONVERSATION || !ABOITEAU_WORKSPACE_STATUS_TOKEN) return {}
  return { ABOITEAU_WORKSPACE_STATUS_ORIGIN, ABOITEAU_WORKSPACE_STATUS_CONVERSATION, ABOITEAU_WORKSPACE_STATUS_TOKEN }
}

function opencodeFeedbackEnvironment(source: Record<string, string | undefined>): Record<string, string> {
  if (source.HARNESS_FEEDBACK_AGENT === "1") return { HARNESS_FEEDBACK_AGENT: "1" }
  const { HARNESS_FEEDBACK_ORIGIN, HARNESS_FEEDBACK_REPORT_TOKEN } = source
  if (!HARNESS_FEEDBACK_ORIGIN || !HARNESS_FEEDBACK_REPORT_TOKEN) return {}
  return { HARNESS_FEEDBACK_ORIGIN, HARNESS_FEEDBACK_REPORT_TOKEN }
}

type ContainerConfiguration = {
  workspaceRepo?: string
  workspaceBranch?: string
  model?: string
  brokerToken?: string
  permissions?: PermissionLists
  githubToken?: string
  workspaceRepository?: unknown
}

function writeOpencodeConfig(model?: string, permissions?: PermissionLists, brokerToken?: string) {
  const dir = `${process.env.XDG_CONFIG_HOME ?? `${STATE_ROOT}/config`}/opencode`
  mkdirSync(dir, { recursive: true })
  const config = {
    $schema: "https://opencode.ai/config.json",
    ...(model ? { model } : {}),
    ...brokerConfig(model, brokerToken),
    permissions: buildPermissionRules(permissions, WORKSPACE, STATE_ROOT),
  }
  writeFileSync(`${dir}/opencode.json`, JSON.stringify(config, null, 2))
  fixStatePermissions()
  return brokerToken ? "v1" : undefined
}

/** Paths under the state root, depth-first and sorted, excluding hot scratch. */
function stateFiles(root = STATE_ROOT, base = root, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(base, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${base}/${entry.name}`
    if (base === root && (entry.name === "cache" || entry.name === "log")) continue
    if (entry.isDirectory()) stateFiles(root, path, out)
    else out.push(path)
  }
  return out
}

/**
 * Workspace identity for checkpoint dedupe. Status names alone are not enough:
 * editing an already-modified file leaves them unchanged, which would skip the
 * checkpoint and silently lose the edit. Hash the diff and untracked plus
 * ignored contents — the archive includes ignored files, so an ignored-only
 * edit must not be skipped either. Non-Git workspaces have no diff to hash,
 * so their fingerprint covers archived entry types, modes, link targets and
 * streamed file contents as well as size and mtime.
 */
export async function workspaceFingerprint(workspace = WORKSPACE): Promise<string> {
  if (existsSync(`${workspace}/.git`)) {
    const head = await runCapture(["git", "-C", workspace, "rev-parse", "HEAD"])
    const status = await runCapture(["git", "-C", workspace, "status", "--porcelain"])
    const diff = await runCapture(["git", "-C", workspace, "diff", "HEAD", "--binary", "--no-color"])
    const untracked = await runCapture(["git", "-C", workspace, "ls-files", "--others", "--exclude-standard", "-z"])
    const ignored = await runCapture(["git", "-C", workspace, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"])
    const paths = new Set([...untracked.split("\0").filter(Boolean), ...ignored.split("\0").filter(Boolean)])
    const trackedGitlinks = new Set<string>()
    const stagedPaths = await runCapture(["git", "-C", workspace, "ls-files", "--stage", "-z"])
    for (const record of stagedPaths.split("\0").filter(Boolean)) {
      const tab = record.indexOf("\t")
      if (tab < 0) throw new Error("cannot parse staged workspace path")
      const mode = record.slice(0, tab).split(" ", 1)[0]
      if (mode === "160000") {
        const path = record.slice(tab + 1)
        paths.add(path)
        trackedGitlinks.add(path)
      }
    }
    const filesToHash = new Set<string>()
    for (const listedPath of [...paths].sort()) {
      const path = listedPath.replace(/\/+$/, "")
      // node_modules is excluded at any depth; the current root `.stow` is part
      // of the native Workspace identity and recovery state.
      const parts = path.split("/")
      if (parts.includes("node_modules")) continue
      const absolutePath = `${workspace}/${path}`
      let info
      try {
        info = lstatSync(absolutePath)
      } catch (error) {
        if (trackedGitlinks.has(path) && isENOENT(error)) continue
        throw new Error(`cannot fingerprint listed workspace path ${path}: ${String(error)}`)
      }
      if (info.isDirectory()) {
        for (const file of workspaceFileEntries(workspace, absolutePath)) {
          filesToHash.add(relative(workspace, file))
        }
      } else {
        filesToHash.add(path)
      }
    }
    const files: string[] = []
    for (const path of [...filesToHash].sort()) {
      const hash = await runCapture(["git", "-C", workspace, "hash-object", "--", path])
      const digest = hash.trim()
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(digest)) {
        throw new Error(`cannot fingerprint listed workspace file ${path}`)
      }
      files.push(`${path}:${digest}`)
    }
    return createHash("sha256").update(`${head}\n${status}\n${diff}\n${files.join("\n")}`).digest("hex")
  }
  // File-content reads must retain the same agent privilege boundary as Git.
  if (process.getuid?.() === 0) return fingerprintAsAgent(workspace)
  return nonGitWorkspaceFingerprint(workspace)
}

async function fingerprintAsAgent(workspace: string): Promise<string> {
  const child = spawn(asAgentCommand([process.execPath, "--no-env-file", "--no-install", "--config=/dev/null", import.meta.path, "--non-git-workspace-fingerprint", posix.resolve(workspace)]), {
    cwd: import.meta.dir, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent" },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
  const reader = child.stdout.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const output = async () => {
      let bytes = 0, text = ""
      for (;;) {
        const part = await reader.read()
        if (part.done) return text
        bytes += part.value.byteLength
        if (bytes > 65) throw new Error("workspace fingerprint output exceeded limit")
        text += new TextDecoder().decode(part.value)
      }
    }
    const [code, text] = await Promise.race([
      Promise.all([child.exited, output()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("workspace fingerprint timed out")), 120_000) }),
    ])
    if (code !== 0 || !/^[a-f0-9]{64}\n?$/.test(text)) throw new Error("workspace fingerprint unavailable")
    return text.trim()
  } finally {
    if (timer) clearTimeout(timer)
    if (child.exitCode === null) child.kill("SIGKILL")
    void reader.cancel().catch(() => {})
    if (await Promise.race([child.exited.then(() => true), Bun.sleep(2_000).then(() => false)]) !== true) throw new Error("workspace fingerprint stop unconfirmed")
  }
}

async function nonGitWorkspaceFingerprint(workspace: string): Promise<string> {
  const entries = existsSync(workspace) ? [workspace, ...workspaceFileEntries(workspace, workspace, [], true)] : []
  const hash = createHash("sha256")
  // Bound resident file bytes independently of workspace/file size. Read only
  // the opened size, so a concurrent append cannot keep hashing indefinitely.
  const buffer = Buffer.alloc(64 * 1024)
  for (const file of entries) {
    const before = lstatSync(file), path = relative(workspace, file) || "."
    const unchanged = (after: typeof before) => before.dev === after.dev && before.ino === after.ino &&
      before.mode === after.mode && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs
    if (before.isSymbolicLink()) {
      const target = readlinkSync(file)
      if (!unchanged(lstatSync(file))) throw new Error("workspace link changed during fingerprint")
      hash.update(JSON.stringify([path, "symlink", before.mode & 0o7777, target]) + "\n")
    } else if (before.isDirectory()) {
      hash.update(JSON.stringify([path, "directory", before.mode & 0o7777]) + "\n")
    } else if (before.isFile()) {
      // Never turn a final-component symlink/FIFO replacement into a read of
      // another target or an unbounded blocking open. Reject changing inputs.
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const content = createHash("sha256")
      try {
        const opened = await handle.stat()
        if (!opened.isFile() || !unchanged(opened)) throw new Error("workspace file changed during fingerprint")
        let offset = 0
        while (offset < opened.size) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, opened.size - offset), offset)
          if (!bytesRead) throw new Error("workspace file changed during fingerprint")
          content.update(buffer.subarray(0, bytesRead))
          offset += bytesRead
        }
        if (!unchanged(await handle.stat()) || !unchanged(lstatSync(file))) throw new Error("workspace file changed during fingerprint")
      } finally { await handle.close() }
      hash.update(JSON.stringify([path, "file", before.mode & 0o7777, before.size, before.mtimeMs, content.digest("hex")]) + "\n")
    } else {
      throw new Error("unsupported workspace entry during fingerprint")
    }
  }
  return hash.digest("hex")
}

function isENOENT(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

function tryLstat(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (isENOENT(error)) return undefined
    throw error
  }
}

/** Every archived file under a non-Git workspace, minus the tar excludes. */
function workspaceFileEntries(root: string, base = root, out: string[] = [], includeDirectories = false): string[] {
  const entries = readdirSync(base, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules") continue
    const path = `${base}/${entry.name}`
    if (entry.isDirectory()) {
      if (includeDirectories) out.push(path)
      workspaceFileEntries(root, path, out, includeDirectories)
    } else out.push(path)
  }
  return out
}

/**
 * Archive the native Workspace metadata with the workspace bytes. node_modules
 * remains disposable cache; the root `.stow` directory is the persisted identity
 * and may not be omitted from replacement-container recovery.
 */
export async function archiveWorkspace(archive: string, root = WORKSPACE): Promise<number> {
  // Use an explicit NUL-delimited member list so nested trees are not traversed
  // a second time by tar and all native `.stow` metadata is preserved.
  const entries: string[] = ["."]
  let failedToList = false
  const walk = (base: string): void => {
    let children
    try {
      children = readdirSync(base, { withFileTypes: true })
    } catch {
      failedToList = true
      return
    }
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (child.name === "node_modules") continue
      const path = `${base}/${child.name}`
      entries.push(relative(root, path))
      if (child.isDirectory()) walk(path)
    }
  }
  walk(root)
  if (failedToList) return 1

  const members = `${archive}.members`
  try {
    if (entries.length > 0) writeFileSync(members, `${entries.join("\0")}\0`, { mode: 0o644 })
    else writeFileSync(members, "", { mode: 0o644 })
    return await run([
      "tar",
      "czf",
      archive,
      "-C",
      root,
      "--no-recursion",
      "--null",
      "--files-from",
      members,
    ])
  } finally {
    rmSync(members, { force: true })
  }
}

/**
 * State identity for checkpoint dedupe. Sizes and mtimes avoid reading the DB
 * and credentials just to decide whether a write is needed.
 */
export function stateFingerprint(root = STATE_ROOT): string {
  const hash = createHash("sha256")
  for (const file of stateFiles(root)) {
    let stat
    try {
      stat = statSync(file)
    } catch {
      continue
    }
    hash.update(`${relative(root, file)}\0${stat.size}\0${stat.mtimeMs}\n`)
  }
  return hash.digest("hex")
}

/** List an archive so restore can reject absolute and `..` members. */
async function assertSafeArchive(path: string): Promise<string> {
  const text = await runCapture(["tar", "tzf", path])
  assertSafeArchiveMembers(text)
  // Hard links carry their target outside the member name, so `tzf` cannot
  // see it. Reject targets that are absolute or escape the extraction root.
  const verbose = await runCapture(["tar", "tzvf", path])
  for (const line of verbose.split("\n")) {
    if (!line.startsWith("h")) continue
    const marker = line.indexOf(" link to ")
    const target = marker >= 0 ? line.slice(marker + " link to ".length).trim() : ""
    if (!safeRelativeLink(target)) {
      throw new Error(`archive hard link escapes the extraction root: ${target || "(missing target)"}`)
    }
  }
  return text
}

/** Account seeds must not transplant workspace identity or repository binding. */
export function accountSeedContainsStow(members: string): boolean {
  return members.split("\n").some((member) => {
    const normalized = posix.normalize(member.replace(/\\/g, "/"))
    return normalized === "stow" || normalized.startsWith("stow/") || normalized === "workspace-repository.json" || normalized.startsWith("workspace-repository.json.") || normalized.startsWith("workspace-repository.json/")
  })
}

/**
 * A workspace symlink that resolves outside the workspace can reach harness
 * state (provider credentials) through a path that never names the state root,
 * bypassing the permission rules. Relative links that stay inside are allowed.
 */
async function assertWorkspaceLinks(root = WORKSPACE): Promise<void> {
  const listing = await runCapture(["find", root, "-type", "l", "-print0"])
  for (const link of listing.split("\0").filter(Boolean)) {
    const target = (await runCapture(["readlink", "-f", "--", link])).trim()
    if (!linkStaysInside(root, target)) {
      throw new Error(
        `workspace symlink escapes the workspace: ${link} -> ${target || "(unresolved)"}`,
      )
    }
  }
}

/**
 * A state symlink that resolves outside the state root lets OpenCode, running
 * as the agent, read or overwrite files through a path that never names the
 * state root. Same containment rule as the workspace: links that stay inside
 * are allowed.
 */
async function assertStateLinks(root = STATE_ROOT): Promise<void> {
  if (!existsSync(root)) return
  const listing = await runCapture(["find", root, "-type", "l", "-print0"])
  for (const link of listing.split("\0").filter(Boolean)) {
    const target = (await runCapture(["readlink", "-f", "--", link])).trim()
    if (!linkStaysInside(root, target)) {
      throw new Error(
        `state symlink escapes the state root: ${link} -> ${target || "(unresolved)"}`,
      )
    }
  }
}

function chown(path: string, uid: number, gid: number): void {
  try {
    chownSync(path, uid, gid)
  } catch {
    /* best effort: the image may already have the right owner */
  }
}

/** Strict ownership handoff for newly prepared native Workspace metadata. */
function chownTreeRequired(path: string, uid: number, gid: number): void {
  const before = lstatSync(path)
  if (before.isSymbolicLink()) throw new Error("native workspace prepare created an unsafe symlink")
  chownSync(path, uid, gid)
  const after = lstatSync(path)
  if (after.uid !== uid || after.gid !== gid) throw new Error("native workspace ownership handoff failed")
  if (after.isDirectory()) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      chownTreeRequired(`${path}/${entry.name}`, uid, gid)
    }
  }
}

/**
 * Hand a freshly cloned tree to the agent without following repository symlinks.
 * `cp -a` preserves root ownership, so the whole tree needs an lchown walk.
 */
function chownTreeBestEffort(path: string, uid: number, gid: number): void {
  try {
    lchownSync(path, uid, gid)
  } catch {
    /* best effort: a path may disappear while a repository is being cloned */
  }
  let directory = false
  try {
    directory = lstatSync(path).isDirectory()
  } catch {
    return
  }
  if (!directory) return
  let entries: string[] = []
  try {
    entries = readdirSync(path)
  } catch {
    return
  }
  for (const entry of entries) chownTreeBestEffort(`${path}/${entry}`, uid, gid)
}

/** The workspace belongs to the agent. */
function fixWorkspacePermissions(): void {
  if (!existsSync(WORKSPACE)) return
  chown(WORKSPACE, AGENT_UID, AGENT_GID)
  for (const entry of readdirSync(WORKSPACE)) {
    const path = `${WORKSPACE}/${entry}`
    chown(path, AGENT_UID, AGENT_GID)
  }
}

/**
 * State contents belong to the agent: OpenCode must own its database to chmod
 * it, and it already has to read its own credentials. The top-level directory
 * stays root-owned so a future non-agent process cannot replace it.
 */
function fixStatePermissions(): void {
  if (!existsSync(STATE_ROOT)) return
  chown(STATE_ROOT, 0, AGENT_GID)
  chmodSync(STATE_ROOT, 0o770)
  for (const file of stateFiles()) {
    chown(file, AGENT_UID, AGENT_GID)
    try {
      const stat = statSync(file)
      chmodSync(file, stat.isDirectory() ? 0o770 : 0o660)
    } catch {
      /* racing removal */
    }
  }
}

async function startRuntime(): Promise<Response> {
  const timer = phaseTimer()
  const fail = (error: string, status: number, detail?: string) =>
    Response.json({ error, ...(detail ? { detail } : {}), timings: timer.snapshot() }, { status })

  try {
    // Establish the durable native root before any repository files are copied
    // into it. Existing identities are resumed, never re-prepared.
    await prepareWorkspaceIdentity()
  } catch (error) {
    return fail(
      error instanceof Error ? error.message : "native workspace initialization failed",
      409,
    )
  }
  timer.mark("workspaceIdentity")
  let repositoryReceipt: WorkspaceRepositoryReceipt | undefined
  let boundWorkspace = false
  try { boundWorkspace = repositoryHost.hasBinding() } catch {
    return Response.json({ error: "Workspace repository binding conflicts with existing workspace state.", code: "WORKSPACE_REPOSITORY_CONFLICT" }, { status: 409 })
  }
  if (boundWorkspace) {
    try {
      if (repositoryHost.selection()?.status === "pending" && openCodeRunning(opencode)) throw new WorkspaceRepositoryConflictError()
      repositoryReceipt = await repositoryHost.prepare()
      fixWorkspacePermissions()
    } catch (error) {
      return Response.json({ ...repositoryConflictBody(error), timings: timer.snapshot() }, { status: 409 })
    }
    timer.mark("workspaceRepository")
  } else if (!initialized() && workspaceRepo) {
    const tmp = `/tmp/workspace-clone-${randomBytes(8).toString("hex")}`
    const clone = cloneWorkspace(workspaceRepo, tmp)
    const cloneError = await new Response(clone.stderr as ReadableStream).text()
    const code = await clone.exited
    if (code !== 0) return fail("workspace clone failed", 500, cloneError.trim().slice(-600))
    if (tryLstat(`${tmp}/.stow`)) {
      rmSync(tmp, { recursive: true, force: true })
      return fail("workspace repository conflicts with native .stow metadata", 409)
    }
    timer.mark("clone")
    const copied = await run(["cp", "-a", `${tmp}/.`, WORKSPACE])
    rmSync(tmp, { recursive: true, force: true })
    if (copied !== 0) return fail("workspace copy failed", 500)
    timer.mark("copy")
    chownTreeBestEffort(WORKSPACE, AGENT_UID, AGENT_GID)
    fixWorkspacePermissions()
    try {
      await assertWorkspaceLinks()
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), 500)
    }
    timer.mark("workspaceLinks")
  }
  try {
    await ensureStow()
    timer.mark("stow")
    await ensureBrowserAttachment()
    timer.mark("browser")
  } catch (error) {
    return fail(
      error instanceof Error ? error.message : "native workspace or browser failed readiness",
      503,
    )
  }
  try {
    await startOpencode()
  } catch {
    await stopChild(opencode, "OpenCode")
    opencode = undefined
    opencodePassword = ""
    opencodeGeneration = undefined
    opencodeEventPersistence = false
    await stopChild(stow, "native workspace")
    stow = undefined
    stowReadiness = undefined
    rmSync(STOW_READY, { force: true })
    return fail("OpenCode failed readiness", 503)
  }
  timer.mark("opencode")
  if (!openCodeRunning(opencode) || !opencodeGeneration || !nativeWorkspaceAvailable()) {
    await stopChild(opencode, "OpenCode")
    opencode = undefined
    opencodePassword = ""
    opencodeGeneration = undefined
    opencodeEventPersistence = false
    await stopChild(stow, "native workspace")
    stow = undefined
    stowReadiness = undefined
    rmSync(STOW_READY, { force: true })
    return fail("OpenCode exited before accounting policy verification", 503)
  }
  mkdirSync(STATE_ROOT, { recursive: true })
  writeFileSync(MARKER, new Date().toISOString())
  timer.mark("finish")
  return Response.json({
    ok: true,
    accountingPolicy: ACCOUNTING_POLICY_ID,
    opencodeGeneration,
    ...(opencodeEventPersistence ? { eventPersistence: true } : {}),
    ...(repositoryReceipt ? { workspaceRepository: repositoryReceipt } : {}),
    timings: timer.snapshot(),
  })
}

function initialized(): boolean {
  // The marker lives in the state root, outside the workspace. A repository's
  // `.git` is not an initialization signal: it exists as soon as the workspace
  // half of a split restore lands, before the state half.
  return existsSync(MARKER)
}

async function run(command: string[], asAgent = true): Promise<number> {
  const proc = spawn(asAgent ? asAgentCommand(command) : command, {
    stdout: "inherit",
    stderr: "inherit",
  })
  return proc.exited
}

async function runCapture(command: string[], asAgent = true): Promise<string> {
  const proc = spawn(asAgent ? asAgentCommand(command) : command, {
    stdout: "pipe",
    stderr: "ignore",
  })
  const text = await new Response(proc.stdout as ReadableStream).text()
  await proc.exited
  return text
}

async function awaitChildExitBounded(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
  operation: string,
): Promise<{ code: number; timedOut: boolean }> {
  const result = await Promise.race([
    child.exited.then((code) => ({ done: true as const, code })),
    Bun.sleep(timeoutMs).then(() => ({ done: false as const })),
  ])
  if (result.done) return { code: result.code, timedOut: false }
  child.kill("SIGTERM")
  const afterTerm = await Promise.race([
    child.exited.then((code) => ({ done: true as const, code })),
    Bun.sleep(2_000).then(() => ({ done: false as const })),
  ])
  if (afterTerm.done) return { code: afterTerm.code, timedOut: true }
  child.kill("SIGKILL")
  const afterKill = await Promise.race([
    child.exited.then((code) => ({ done: true as const, code })),
    Bun.sleep(2_000).then(() => ({ done: false as const })),
  ])
  if (afterKill.done) return { code: afterKill.code, timedOut: true }
  throw new Error(`${operation} process could not be stopped`)
}

/** Drain a request body to disk. Bun.write can wait forever on a wrapped stream. */
async function drainToFile(body: ReadableStream, path: string): Promise<void> {
  const writer = Bun.file(path).writer()
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      writer.write(value)
    }
  } finally {
    await writer.end()
  }
}

/**
 * Locate OpenCode's SQLite database. v2 uses `$XDG_DATA_HOME/opencode/opencode.db`;
 * older layouts used `$XDG_DATA_HOME/opencode.db`. Guessing wrong silently
 * archives a live WAL instead of a consistent backup.
 */
export function databasePath(dataDir = STATE_DIR): string | undefined {
  return [`${dataDir}/opencode/opencode.db`, `${dataDir}/opencode.db`].find((path) =>
    existsSync(path),
  )
}

/**
 * Archive harness state with a consistent SQLite database. The live DB files
 * are excluded and replaced by `.backup` output, so OpenCode can keep running.
 */
async function archiveState(archive: string, accountSeed = false): Promise<number> {
  // Remove a stale archive from an older root-owned image before writing as
  // the agent user.
  rmSync(archive, { force: true })
  const backupDir = "/tmp/cf-opencode-state-backup"
  rmSync(backupDir, { recursive: true, force: true })
  mkdirSync(backupDir, { recursive: true })
  chown(backupDir, AGENT_UID, AGENT_GID)
  const database = databasePath()
  const relativeDatabase = database ? relative(STATE_ROOT, database) : undefined
  const backup = `${backupDir}/opencode.db`
  let copied = false
  if (database) {
    const code = await run(["sqlite3", database, `.backup '${backup}'`])
    copied = code === 0 && existsSync(backup)
    // A missing backup would archive state without its database, which restores
    // to an OpenCode that has forgotten every session.
    if (!copied) {
      rmSync(backupDir, { recursive: true, force: true })
      return 1
    }
  }
  const args = [
    "czf",
    archive,
    "-C",
    STATE_ROOT,
    "--exclude",
    "cache",
    "--exclude",
    "log",
  ]
  if (accountSeed) {
    // GNU tar is already required here for --transform below. Anchored patterns
    // exclude only the state-root Stow registry and initialization marker.
    args.push("--anchored", "--exclude=./stow", "--exclude=./initialized", "--exclude=./workspace-repository.json", "--exclude=./workspace-repository.json.*", "--no-anchored")
  }
  if (relativeDatabase) args.push("--exclude", `${relativeDatabase}*`)
  args.push(".")
  if (copied && relativeDatabase) {
    args.push("-C", backupDir, "--transform", `s|^opencode.db$|${relativeDatabase}|`, "opencode.db")
  }
  const code = await run(["tar", ...args])
  rmSync(backupDir, { recursive: true, force: true })
  return code
}

/** Both checkpoint parts advertise the split layout with this header. */
const SPLIT_HEADER = { "x-aboiteau-checkpoint": "split" } as const

// Fixed helper entrypoint: the root controller invokes this after dropping to
// the workspace owner, with no control token or inherited service credentials.
if (import.meta.main && process.argv[2] === "--non-git-workspace-fingerprint") {
  try {
    if (process.getuid?.() === 0 || process.argv.length !== 4) throw new Error("unprivileged fingerprint required")
    console.log(await nonGitWorkspaceFingerprint(process.argv[3]!))
    process.exit(0)
  } catch { process.exit(1) }
}

if (import.meta.main && !CONTROL_TOKEN) {
  console.error("CONTROL_TOKEN is required; refusing to start the control server")
  process.exit(1)
}

if (import.meta.main) Bun.serve({
  port: CONTROL_PORT,
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url)

    // /health stays open for readiness probes; every operation needs the
    // per-container token the Durable Object passed at start.
    if (url.pathname !== "/health" && !bearerAuthorized(request.headers.get("authorization"), CONTROL_TOKEN)) {
      return new Response("unauthorized", { status: 401 })
    }

    if (url.pathname === "/health") return Response.json({ ok: true })

    if (url.pathname === "/workspace/preflight") return workspacePreflightRoute(request)

    const deliveryRoute = workspaceDeliveryRoutes.get(url.pathname)
    if (deliveryRoute) return deliveryRoute(request, repositoryHost)
    if (url.pathname === "/workspace/checks/snapshot" || url.pathname === "/workspace/checks/head") {
      return workspaceCheckSnapshotRoute(request, url.pathname.endsWith("/snapshot") ? "snapshot" : "head", repositoryHost)
    }

    // ---- OpenCode proxy ------------------------------------------------------
    // The DO never holds the OpenCode password. This process owns it, so every
    // OpenCode API call (including the SSE stream) is authenticated here.
    if (url.pathname.startsWith("/opencode/")) {
      if (!nativeWorkspaceAvailable()) {
        return Response.json({ error: "native workspace is not ready" }, { status: 503 })
      }
      if (!openCodeRunning(opencode)) {
        return Response.json({ error: "OpenCode is not running" }, { status: 503 })
      }
      const target = `http://127.0.0.1:${OPENCODE_PORT}${url.pathname.slice("/opencode".length)}${url.search}`
      const headers = new Headers(request.headers)
      headers.set("authorization", basicAuth(opencodePassword).authorization ?? "")
      headers.delete("host")
      headers.delete("content-length")
      const upstream = await fetch(target, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        signal: request.signal,
        redirect: "manual",
      })
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: (() => {
          // Fetch decodes the body; keep the client from re-decoding it.
          const headers = new Headers(upstream.headers)
          headers.delete("content-encoding")
          headers.delete("content-length")
          return headers
        })(),
      })
    }

    if (url.pathname === "/configure" && request.method === "POST") {
      return enqueueLifecycle(async () => {
      const settings = (await request.json()) as ContainerConfiguration
      let broker: string | undefined
      try {
        const binding = settings.workspaceRepository === undefined ? repositoryHost.selection() : parseWorkspaceRepositoryBinding(settings.workspaceRepository)
        if (binding && ((settings.workspaceRepo !== undefined && settings.workspaceRepo !== binding.repository) || (settings.workspaceBranch !== undefined && settings.workspaceBranch !== binding.baseBranch))) throw new WorkspaceRepositoryConflictError()
        if (settings.workspaceRepository !== undefined) repositoryHost.configure(settings.workspaceRepository)
        if (!binding) {
          if (settings.workspaceRepo) workspaceRepo = settings.workspaceRepo
          if (settings.workspaceBranch) workspaceBranch = settings.workspaceBranch
        }
        // Both paths need it: a binding clones through the bounded Git runner, and
        // a general workspace clones the default repository. Neither persists it.
        if (typeof settings.githubToken === "string") githubToken = settings.githubToken
        // Reattaching trusted binding metadata while observing busy work must
        // not rewrite its effective model or permissions.
        if (settings.workspaceRepository === undefined || Object.hasOwn(settings, "model") || Object.hasOwn(settings, "permissions")) broker = writeOpencodeConfig(settings.model, settings.permissions, settings.brokerToken)
      } catch (error) {
        if (error instanceof WorkspaceRepositoryConflictError) return Response.json({ error: error.message, code: error.code }, { status: 409 })
        if (error instanceof WorkspaceRepositoryValidationError) return Response.json({ error: error.message, code: error.code }, { status: 400 })
        return Response.json({ error: "Workspace repository configuration failed.", code: "WORKSPACE_REPOSITORY_CONFLICT" }, { status: 409 })
      }
      return Response.json({ ok: true, broker })
      })
    }

    if (url.pathname === "/status") {
      return Response.json({
        initialized: initialized(),
        running: openCodeRunning(opencode),
        s3: nativeWorkspaceAvailable(), browser: browserAttachment,
        stateCheckpoint: true,
      })
    }

    if (url.pathname === "/start") {
      return enqueueLifecycle(startRuntime)
    }

    if (url.pathname === "/restore" && request.method === "POST") {
      return enqueueLifecycle(async () => {
      const timer = phaseTimer()
      const part = url.searchParams.get("part") ?? "workspace"
      if (part !== "workspace" && part !== "state") {
        return Response.json({ error: "unknown restore part" }, { status: 400 })
      }
      const tmp = `/tmp/restore-${part}.tar.gz`
      if (!request.body) return Response.json({ error: "empty restore body" }, { status: 400 })
      await drainToFile(request.body, tmp)
      timer.mark("download")
      try {
        await assertSafeArchive(tmp)
      } catch {
        rmSync(tmp, { force: true })
        return Response.json({ error: "archive rejected", timings: timer.snapshot() }, { status: 400 })
      }
      timer.mark("validate")
      // A failed restore must not leave the marker behind, or the next start
      // will believe the half-restored root is complete.
      rmSync(MARKER, { force: true })
      // Stop the processes that hold the root before replacing it.
      if (opencode) {
        await stopChild(opencode, "OpenCode")
        opencode = undefined
        opencodePassword = ""
        opencodeGeneration = undefined
        opencodeEventPersistence = false
      }
      if (stow) {
        await stopChild(stow, "native workspace")
        stow = undefined
      }
      stowReadiness = undefined
      workspaceIdentity = undefined
      rmSync(STOW_READY, { force: true })
      timer.mark("stop")
      if (part === "workspace") {
        rmSync(WORKSPACE, { recursive: true, force: true })
        mkdirSync(WORKSPACE, { recursive: true })
        chown(WORKSPACE, AGENT_UID, AGENT_GID)
        const code = await run(["tar", "xzf", tmp, "-C", WORKSPACE])
        rmSync(tmp, { force: true })
        timer.mark("extract")
        if (code !== 0) return Response.json({ error: "restore failed", timings: timer.snapshot() }, { status: 500 })
        fixWorkspacePermissions()
        try {
          await assertWorkspaceLinks()
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error), timings: timer.snapshot() },
            { status: 500 },
          )
        }
      } else {
        rmSync(STATE_ROOT, { recursive: true, force: true })
        mkdirSync(STATE_ROOT, { recursive: true })
        // The marker belongs only to a complete split restore. Native state
        // identity and registry are restored from the state archive.
        // Extract as the agent, and let it own the root temporarily so tar can
        // apply the archive's metadata to `.` without a permission error.
        chown(STATE_ROOT, AGENT_UID, AGENT_GID)
        const code = await run(["tar", "xzf", tmp, "-C", STATE_ROOT])
        rmSync(tmp, { force: true })
        timer.mark("extract")
        if (code !== 0) {
          rmSync(MARKER, { force: true })
          return Response.json({ error: "restore failed", timings: timer.snapshot() }, { status: 500 })
        }
        fixStatePermissions()
        try {
          await assertStateLinks()
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error), timings: timer.snapshot() },
            { status: 500 },
          )
        }
      }
      timer.mark("finalize")
      // A split restore is only complete once the state part is restored (or
      // the caller says there is no state part), so a failure in between keeps
      // `initialized` false and the restore is retried.
      const explicitPart = url.searchParams.has("part")
      const final = !explicitPart || part === "state" || url.searchParams.get("final") === "1"
      if (final) {
        mkdirSync(STATE_ROOT, { recursive: true })
        writeFileSync(MARKER, new Date().toISOString())
      }
      timer.mark("commit")
      return Response.json({ ok: true, part, timings: timer.snapshot() })
      })
    }

    if (url.pathname === "/checkpoint") {
      return enqueueLifecycle(async () => {
      const part = url.searchParams.get("part") ?? "workspace"
      if (part === "workspace") {
        // Check identity before archiving: a no-op turn must not cost a write.
        const fingerprint = await workspaceFingerprint()
        if (url.searchParams.get("since") === fingerprint) {
          return new Response(null, { status: 204, headers: SPLIT_HEADER })
        }
        // Archive to a file so the response carries a content length. R2 will
        // not accept an unknown-length stream.
        const archive = "/tmp/cf-opencode-workspace.tar.gz"
        rmSync(archive, { force: true })
        const code = await archiveWorkspace(archive, WORKSPACE)
        if (code !== 0) return Response.json({ error: "checkpoint failed" }, { status: 500 })
        const file = Bun.file(archive)
        return new Response(file, {
          headers: {
            "content-type": "application/gzip",
            "content-length": String(file.size),
            "x-workspace-fingerprint": fingerprint,
            ...SPLIT_HEADER,
          },
        })
      }
      if (part === "state") {
        const fingerprint = stateFingerprint()
        if (url.searchParams.get("since") === fingerprint) {
          return new Response(null, { status: 204, headers: { "x-state-fingerprint": fingerprint } })
        }
        if (!existsSync(STATE_ROOT) || stateFiles().length === 0) {
          return Response.json({ error: "no state to checkpoint" }, { status: 404 })
        }
        const archive = "/tmp/cf-opencode-state.tar.gz"
        const code = await archiveState(archive)
        if (code !== 0) return Response.json({ error: "state checkpoint failed" }, { status: 500 })
        const file = Bun.file(archive)
        return new Response(file, {
          headers: {
            "content-type": "application/gzip",
            "content-length": String(file.size),
            "x-state-fingerprint": fingerprint,
          },
        })
      }
      return Response.json({ error: "unknown checkpoint part" }, { status: 400 })
      })
    }

    // ---- onboarding: OpenCode provider integrations -------------------------

    if (url.pathname === "/integrations" && request.method === "GET") {
      return opencodeFetch("/api/integration")
    }

    if (url.pathname === "/models" && request.method === "GET") {
      return opencodeFetch("/api/model")
    }

    if (url.pathname === "/usage" && request.method === "GET") {
      const query = url.searchParams.toString()
      return opencodeFetch(`/api/experimental/session/stats${query ? `?${query}` : ""}`)
    }

    const connect = url.pathname.match(/^\/integrations\/([^/]+)\/connect\/(oauth|key)$/)
    if (connect && request.method === "POST") {
      const [, integrationID, method] = connect
      const body = await request.json().catch(() => ({}))
      return opencodeFetch(`/api/integration/${encodeURIComponent(integrationID!)}/connect/${method}`, {
        method: "POST",
        body,
      })
    }

    const attempt = url.pathname.match(/^\/integrations\/([^/]+)\/connect\/oauth\/([^/]+)(\/complete)?$/)
    if (attempt) {
      const [, integrationID, attemptID, complete] = attempt
      const base = `/api/integration/${encodeURIComponent(integrationID!)}/connect/oauth/${encodeURIComponent(attemptID!)}`
      if (complete && request.method === "POST") {
        const body = await request.json().catch(() => ({}))
        return opencodeFetch(`${base}/complete`, { method: "POST", body })
      }
      if (!complete && request.method === "GET") return opencodeFetch(base)
      if (!complete && request.method === "DELETE") return opencodeFetch(base, { method: "DELETE" })
    }

    // ---- onboarding: account state (config + provider credentials) ----------

    if (url.pathname === "/seed-state" && request.method === "POST") {
      return enqueueLifecycle(async () => {
      const tmp = "/tmp/seed-state.tar.gz"
      if (!request.body) return Response.json({ error: "empty seed body" }, { status: 400 })
      const canSeed = () =>
        !openCodeRunning(opencode) &&
        (!stow || stow.exitCode !== null) &&
        !initialized() &&
        !existsSync(`${STATE_ROOT}/stow/identity.json`)
      if (!canSeed()) return Response.json({ error: "account seed is only allowed for a fresh stopped workspace" }, { status: 409 })
      await drainToFile(request.body, tmp)
      let members: string
      try {
        members = await assertSafeArchive(tmp)
      } catch {
        rmSync(tmp, { force: true })
        return Response.json({ error: "archive rejected" }, { status: 400 })
      }
      if (accountSeedContainsStow(members)) {
        rmSync(tmp, { force: true })
        return Response.json({ error: "account seed contains conversation workspace identity" }, { status: 400 })
      }
      // State may have changed while the request body was being streamed.
      if (!canSeed()) {
        rmSync(tmp, { force: true })
        return Response.json({ error: "account seed is only allowed for a fresh stopped workspace" }, { status: 409 })
      }
      mkdirSync(STATE_ROOT, { recursive: true })
      // Temporary agent ownership lets tar set metadata on `.`.
      chown(STATE_ROOT, AGENT_UID, AGENT_GID)
      // Older account archives may include the initialized marker. It only
      // belongs to a restored conversation and must never make a seeded
      // workspace appear initialized before its own Stow identity is created.
      const code = await run([
        "tar", "xzf", tmp, "-C", STATE_ROOT,
        "--anchored", "--exclude=initialized", "--exclude=./initialized",
      ])
      rmSync(tmp, { force: true })
      if (code !== 0) return Response.json({ error: "seed failed" }, { status: 500 })
      // Do not let unusual normalized archive spellings install a marker that
      // makes this freshly seeded account appear to have a native Workspace.
      rmSync(MARKER, { force: true })
      fixStatePermissions()
      try {
        await assertStateLinks()
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        )
      }
      return Response.json({ ok: true })
      })
    }

    if (url.pathname === "/state-checkpoint" && request.method === "GET") {
      return enqueueLifecycle(async () => {
      // Pause OpenCode so the credential database is a consistent snapshot.
      if (opencode) {
        await stopChild(opencode, "OpenCode")
        opencode = undefined
        opencodePassword = ""
        opencodeGeneration = undefined
        opencodeEventPersistence = false
      }
      if (!existsSync(STATE_ROOT) || stateFiles().length === 0) {
        return Response.json({ error: "no account state yet" }, { status: 404 })
      }
      const archive = "/tmp/cf-opencode-account-state.tar.gz"
      const code = await archiveState(archive, true)
      if (code !== 0) return Response.json({ error: "state checkpoint failed" }, { status: 500 })
      const file = Bun.file(archive)
      return new Response(file, {
        headers: { "content-type": "application/gzip", "content-length": String(file.size) },
      })
      })
    }

    return new Response("not found", { status: 404 })
  },
})

if (import.meta.main) console.log(`control server listening on :${CONTROL_PORT}`)
