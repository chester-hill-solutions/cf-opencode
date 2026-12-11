import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { executeRepositoryAction } from "./workspace-repository"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./src/workspace-repository"
import {
  verifyWorkspaceCheckSnapshot, workspaceCheckTreeEntries, WORKSPACE_CHECK_SNAPSHOT_LIMITS as limits,
  WorkspaceCheckSnapshotError, type WorkspaceCheckSnapshot, type WorkspaceCheckGitObject, type VerifiedWorkspaceCheckSnapshot,
} from "./src/workspace-check-snapshot"

const failure = () => new WorkspaceCheckSnapshotError()
const environment = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0",
  GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null",
}
export interface WorkspaceCheckHead {
  workspaceRepository: WorkspaceRepositoryReceipt
  commit: string
  tree: string
  mode: "committed_only"
  worktreeChanges: "unverified"
}
type Input = { workspace: string; workspaceRepository: WorkspaceRepositoryReceipt } & (
  { mode: "snapshot"; commit: string } | { mode: "head"; ancestor?: string } |
  { mode: "base-snapshot" } | { mode: "base-head" }
)
type WorkspaceCheckMode = Input["mode"]
const snapshotMode = (mode: WorkspaceCheckMode): mode is "snapshot" | "base-snapshot" => mode === "snapshot" || mode === "base-snapshot"
const validOID = (value: unknown, length?: number): value is string => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && (!length || value.length === length)
const sameReceipt = (left: WorkspaceRepositoryReceipt, right: WorkspaceRepositoryReceipt) => JSON.stringify(left) === JSON.stringify(right)
const isBaseMode = (mode: WorkspaceCheckMode): mode is "base-head" | "base-snapshot" => mode === "base-head" || mode === "base-snapshot"

export function workspaceCheckSnapshotInput(mode: WorkspaceCheckMode, body: Record<string, unknown>, workspace: string, workspaceRepository: WorkspaceRepositoryReceipt): Input {
  const keys = Object.keys(body).sort().join(",")
  const repo = { workspace, workspaceRepository }
  const oidLength = workspaceRepository.baseCommit.length
  if (mode === "snapshot" && keys === "commit,workspaceRepository" && validOID(body.commit, oidLength)) {
    return { mode, ...repo, commit: body.commit }
  }
  if (mode === "head") {
    if (keys === "workspaceRepository") return { mode, ...repo }
    if (keys === "ancestor,workspaceRepository" && validOID(body.ancestor, oidLength)) return { mode, ...repo, ancestor: body.ancestor }
  }
  if (isBaseMode(mode) && keys === "workspaceRepository") return { mode, ...repo }
  throw failure()
}

function gitCommand(root: string, args: string[]): string[] {
  return ["git", "--no-pager", "--no-optional-locks", `--git-dir=${root}/.git`, `--work-tree=${root}`,
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "-c", "credential.helper=", ...args]
}
async function waitExit(exited: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!await Promise.race([exited.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_000) })])) throw failure()
  } finally { if (timer) clearTimeout(timer) }
}
async function metadata(root: string, args: string[]): Promise<string> {
  const child = Bun.spawn(gitCommand(root, args), { cwd: root, env: environment, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  const reader = child.stdout.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const read = async () => {
      let bytes = 0, value = ""
      const decoder = new TextDecoder()
      for (;;) { const part = await reader.read(); if (part.done) return value.trim(); bytes += part.value.byteLength; if (bytes > 1024) throw failure(); value += decoder.decode(part.value, { stream: true }) }
    }
    const [code, value] = await Promise.race([
      Promise.all([child.exited, read()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failure()), 5_000) }),
    ])
    if (code !== 0) throw failure()
    return value
  } finally {
    if (timer) clearTimeout(timer)
    if (child.exitCode === null) child.kill("SIGKILL")
    void reader.cancel().catch(() => {})
    await waitExit(child.exited)
  }
}

/** Agent-side metadata only: no checkout, status, filters, restore or publication. */
export async function readWorkspaceCheckHead(workspace: string, value: unknown, ancestor?: string): Promise<WorkspaceCheckHead> {
  const workspaceRepository = parseWorkspaceRepositoryReceipt(value)
  if (ancestor !== undefined && !validOID(ancestor, workspaceRepository.baseCommit.length)) throw failure()
  const root = await realpath(workspace)
  await executeRepositoryAction({ action: "verify", workspace: root, staging: `/tmp/aboiteau-bound-${randomUUID()}`, binding: workspaceRepository })
  const commit = await metadata(root, ["rev-parse", "--verify", "HEAD"])
  const tree = await metadata(root, ["rev-parse", "--verify", `${commit}^{tree}`])
  if (!validOID(commit, workspaceRepository.baseCommit.length) || !validOID(tree, commit.length)) throw failure()
  if (ancestor !== undefined) {
    if (await metadata(root, ["cat-file", "-t", ancestor]) !== "commit") throw failure()
    await metadata(root, ["merge-base", "--is-ancestor", ancestor, commit])
  }
  if (await metadata(root, ["rev-parse", "--verify", "HEAD"]) !== commit) throw failure()
  return { workspaceRepository, commit, tree, mode: "committed_only", worktreeChanges: "unverified" }
}

/** Read only the immutable base object named by the bound repository receipt. */
export async function readWorkspaceCheckBaseHead(workspace: string, value: unknown): Promise<WorkspaceCheckHead> {
  const workspaceRepository = parseWorkspaceRepositoryReceipt(value)
  const root = await realpath(workspace)
  const verify = () => executeRepositoryAction({ action: "verify", workspace: root, staging: `/tmp/aboiteau-bound-${randomUUID()}`, binding: workspaceRepository })
  await verify()
  const commit = workspaceRepository.baseCommit
  if (await metadata(root, ["cat-file", "-t", commit]) !== "commit") throw failure()
  const tree = await metadata(root, ["rev-parse", "--verify", `${commit}^{tree}`])
  if (!validOID(tree, commit.length) || await metadata(root, ["cat-file", "-t", tree]) !== "tree") throw failure()
  await verify()
  if (!sameReceipt(workspaceRepository, parseWorkspaceRepositoryReceipt(value)) ||
    await metadata(root, ["cat-file", "-t", commit]) !== "commit" || await metadata(root, ["rev-parse", "--verify", `${commit}^{tree}`]) !== tree) throw failure()
  return { workspaceRepository, commit, tree, mode: "committed_only", worktreeChanges: "unverified" }
}

/** Fetch reachable objects by full OID; attributes and working-tree bytes are irrelevant. */
async function readWorkspaceCheckGraph(
  workspace: string,
  before: WorkspaceCheckHead,
  stableRead: () => Promise<WorkspaceCheckHead>,
): Promise<WorkspaceCheckSnapshot> {
  const root = await realpath(workspace)
  const child = Bun.spawn(gitCommand(root, ["cat-file", "--batch"]), { cwd: root, env: environment, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  const reader = child.stdout.getReader()
  let buffer = new Uint8Array(0), total = 0
  const objects: WorkspaceCheckGitObject[] = [], seen = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const fill = async (count: number) => {
    if (buffer.length >= count) return
    const parts = [buffer]
    let bytes = buffer.length
    while (bytes < count) {
      const part = await reader.read()
      if (part.done || (bytes += part.value.byteLength) > limits.objectBytes + 1024) throw failure()
      parts.push(part.value)
    }
    buffer = new Uint8Array(bytes)
    let offset = 0
    for (const part of parts) { buffer.set(part, offset); offset += part.byteLength }
  }
  const object = async (id: string, type: WorkspaceCheckGitObject["type"]): Promise<Uint8Array> => {
    if (!validOID(id, before.commit.length) || seen.has(id) || objects.length >= limits.objects) throw failure()
    child.stdin.write(`${id}\n`); await child.stdin.flush()
    let end = buffer.indexOf(10)
    while (end < 0) { if (buffer.length > 160) throw failure(); await fill(buffer.length + 1); end = buffer.indexOf(10) }
    const header = new TextDecoder().decode(buffer.subarray(0, end))
    const match = /^([a-f0-9]{40}|[a-f0-9]{64}) (commit|tree|blob) ([0-9]{1,10})$/.exec(header)
    if (!match || match[1] !== id || match[2] !== type) throw failure()
    const size = Number(match[3])
    if (size > limits.objectBytes || (total += size) > limits.totalBytes) throw failure()
    buffer = buffer.slice(end + 1)
    await fill(size + 1)
    if (buffer[size] !== 10) throw failure()
    const data = buffer.slice(0, size); buffer = buffer.slice(size + 1)
    seen.add(id); objects.push({ oid: id, type, contentBase64: Buffer.from(data).toString("base64") })
    return data
  }
  const walk = async (id: string, depth: number) => {
    if (depth > limits.depth) throw failure()
    if (seen.has(id)) return
    const data = await object(id, "tree")
    for (const entry of workspaceCheckTreeEntries(data, before.commit.length)) {
      if (entry.mode === "40000") await walk(entry.oid, depth + 1)
      else if (!seen.has(entry.oid)) await object(entry.oid, "blob")
    }
  }
  try {
    const collect = async () => {
      await object(before.commit, "commit")
      await walk(before.tree, 0)
      child.stdin.end()
      if (await child.exited !== 0 || buffer.length !== 0) throw failure()
      const after = await stableRead()
      if (after.commit !== before.commit || after.tree !== before.tree || !sameReceipt(after.workspaceRepository, before.workspaceRepository)) throw failure()
      const graph: WorkspaceCheckSnapshot = { schemaVersion: 1, ...before, objects }
      const verified = await verifyWorkspaceCheckSnapshot(graph, { regularFilesOnly: false })
      return { schemaVersion: 1 as const, mode: verified.mode, worktreeChanges: verified.worktreeChanges, workspaceRepository: verified.workspaceRepository, commit: verified.commit, tree: verified.tree, objects: verified.objects }
    }
    return await Promise.race([collect(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failure()), 60_000) })])
  } finally {
    if (timer) clearTimeout(timer)
    if (child.exitCode === null) child.kill("SIGKILL")
    void reader.cancel().catch(() => {})
    await waitExit(child.exited)
  }
}

export async function readWorkspaceCheckSnapshot(workspace: string, value: unknown, expectedCommit: string): Promise<WorkspaceCheckSnapshot> {
  const before = await readWorkspaceCheckHead(workspace, value)
  if (!validOID(expectedCommit, before.commit.length) || before.commit !== expectedCommit) throw failure()
  return readWorkspaceCheckGraph(workspace, before, () => readWorkspaceCheckHead(workspace, value))
}

export async function readWorkspaceCheckBaseSnapshot(workspace: string, value: unknown): Promise<WorkspaceCheckSnapshot> {
  const before = await readWorkspaceCheckBaseHead(workspace, value)
  return readWorkspaceCheckGraph(workspace, before, () => readWorkspaceCheckBaseHead(workspace, value))
}

/** Trusted parent wrapper: never accepts a helper's self-asserted digest. */
async function verifySnapshotAgentResult(raw: unknown, input: Extract<Input, { mode: "snapshot" | "base-snapshot" }>, receipt: WorkspaceRepositoryReceipt): Promise<VerifiedWorkspaceCheckSnapshot> {
  const result = await verifyWorkspaceCheckSnapshot(raw, { regularFilesOnly: false })
  const expected = input.mode === "snapshot" ? input.commit : receipt.baseCommit
  if (!sameReceipt(result.workspaceRepository, receipt) || result.commit !== expected) throw failure()
  return result
}

function isAgentHeadResult(raw: unknown): raw is WorkspaceCheckHead {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "commit,mode,tree,workspaceRepository,worktreeChanges" || !("workspaceRepository" in raw) || !("commit" in raw) || !("tree" in raw) || !("mode" in raw) || !("worktreeChanges" in raw)) throw failure()
  return true
}

function verifyHeadAgentResult(raw: unknown, input: Extract<Input, { mode: "head" | "base-head" }>, receipt: WorkspaceRepositoryReceipt): WorkspaceCheckHead {
  if (!isAgentHeadResult(raw)) throw failure()
  const bound = parseWorkspaceRepositoryReceipt(raw.workspaceRepository)
  if (!sameReceipt(bound, receipt) || !validOID(raw.commit, receipt.baseCommit.length) ||
    (input.mode === "base-head" && raw.commit !== receipt.baseCommit) || !validOID(raw.tree, raw.commit.length) ||
    raw.mode !== "committed_only" || raw.worktreeChanges !== "unverified") throw failure()
  return { workspaceRepository: bound, commit: raw.commit, tree: raw.tree, mode: "committed_only", worktreeChanges: "unverified" }
}

async function verifyAgentResult(raw: unknown, input: Input, receipt: WorkspaceRepositoryReceipt): Promise<VerifiedWorkspaceCheckSnapshot | WorkspaceCheckHead> {
  if (input.mode === "snapshot" || input.mode === "base-snapshot") return verifySnapshotAgentResult(raw, input, receipt)
  return verifyHeadAgentResult(raw, input, receipt)
}

export async function invokeWorkspaceCheckSnapshot(input: Input, agentCommand: (args: string[]) => string[]): Promise<VerifiedWorkspaceCheckSnapshot | WorkspaceCheckHead> {
  const receipt = parseWorkspaceRepositoryReceipt(input.workspaceRepository)
  const child = Bun.spawn(agentCommand([process.execPath, import.meta.path, "--agent-read"]), {
    cwd: import.meta.dir, env: environment, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "ignore", detached: true,
  })
  const reader = child.stdout.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const read = async () => {
      let bytes = 0, value = ""
      const decoder = new TextDecoder()
      for (;;) { const part = await reader.read(); if (part.done) return value; bytes += part.value.byteLength; if (bytes > limits.wireBytes) throw failure(); value += decoder.decode(part.value, { stream: true }) }
    }
    const [code, text] = await Promise.race([
      Promise.all([child.exited, read()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failure()), snapshotMode(input.mode) ? 75_000 : 30_000) }),
    ])
    if (code !== 0) throw failure()
    const raw: unknown = JSON.parse(text)
    return await verifyAgentResult(raw, input, receipt)
  } finally {
    if (timer) clearTimeout(timer)
    try { process.kill(-child.pid, "SIGKILL") } catch { if (child.exitCode === null) child.kill("SIGKILL") }
    void reader.cancel().catch(() => {})
    await waitExit(child.exited)
  }
}

async function readAgentRequest(request: Input): Promise<WorkspaceCheckSnapshot | WorkspaceCheckHead> {
  switch (request.mode) {
    case "snapshot": return readWorkspaceCheckSnapshot(request.workspace, request.workspaceRepository, request.commit)
    case "base-snapshot": return readWorkspaceCheckBaseSnapshot(request.workspace, request.workspaceRepository)
    case "head": return readWorkspaceCheckHead(request.workspace, request.workspaceRepository, request.ancestor)
    case "base-head": return readWorkspaceCheckBaseHead(request.workspace, request.workspaceRepository)
  }
}

async function readAgentInput(): Promise<string> {
  const reader = Bun.stdin.stream().getReader(), decoder = new TextDecoder()
  let input = "", size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return input
      if ((size += part.value.byteLength) > 4096) throw failure()
      input += decoder.decode(part.value, { stream: true })
    }
  } finally { void reader.cancel().catch(() => {}) }
}

if (import.meta.main && process.argv[2] === "--agent-read") {
  try {
    const request: Input = JSON.parse(await readAgentInput())
    const result = await readAgentRequest(request)
    const output = JSON.stringify(result)
    if (Buffer.byteLength(output) > limits.wireBytes) throw failure()
    process.stdout.write(output)
  } catch { process.exitCode = 1 }
}
