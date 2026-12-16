/**
 * PORT-5b.2 compatibility fixture (#479), linked to the matched measurement in
 * #468. It composes the product's scoped Code Mode workspace tools over a
 * synthetic in-memory Stow revision, then repeats the same count transform in
 * one server-granted isolated Python job. The fixture-level approval gate is a
 * stand-in for the server-side approval boundary; it proves pending/revoked
 * publication semantics, not a product approval UI.
 */
import { createWorkspaceToolsPlugin } from "../../../src/conversation/workspace-file-tools"
import { openCodeToolIdentity, type ScopedTool, type ScopedToolPlugin } from "../../../src/conversation/native-check-tools"
import { CHECK_UUID } from "../../../src/workspace-check-dispatch"
import { memoryApi } from "../storage/workspace-test-helpers.mjs"
import { workspacePhase } from "../storage/workspace-api.mjs"
import { applyWorkspaceEdits, createWorkspace, readWorkspaceFile, readWorkspaceHead } from "../storage/workspace.mjs"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TASK = "task.json"
const PATCH = "patch.json"
const INITIAL_TASK = '{"count":41}\n'
const PYTHON_PROGRAM = [
  "import json",
  "from pathlib import Path",
  "source = json.loads(Path('task.json').read_text(encoding='utf-8'))",
  "if source.get('count') != 41: raise SystemExit('unexpected fixture count')",
  "source['count'] += 1",
  "Path('patch.json').write_text(json.dumps(source, separators=(',', ':')) + '\\n', encoding='utf-8')",
  "print(json.dumps(source, separators=(',', ':')))",
].join("\n")
const PYTHON_ARGV = ["-I", "-c", PYTHON_PROGRAM] as const

type WorkspaceApi = ReturnType<typeof memoryApi>
type ToolContext = { sessionID: string; messageID: string; id: string }
type ToolSet = Map<string, ScopedTool>
type ToolResult = Record<string, unknown>
type Edit = { path: string; data: string; executable?: boolean }

interface PythonStats { jobStarts: number; processStarts: number }
interface PythonJobResult {
  count: number
  patch: string
  sourceRevision: string
  scratchDir: string
  scratchRemoved: boolean
  argv: string[]
  cwd: string
}
interface PythonRunner {
  stats: PythonStats
  run(revisionID: string, context: ToolContext): Promise<PythonJobResult>
}
interface ApprovalGate {
  handle(name: string, payload: unknown): Promise<unknown>
  approve(candidate: string): Promise<ToolResult>
  revoke(candidate: string): void
  staged(): number
}

function patchText(count: number): string {
  return JSON.stringify({ count }) + "\n"
}

function durableLedger() {
  const values = new Map<string, unknown>()
  return {
    async transaction<T>(callback: (transaction: {
      get<V = unknown>(key: string): Promise<V | undefined>
      put(key: string, value: unknown): Promise<void>
    }) => Promise<T>): Promise<T> {
      return callback({
        get: async <V>(key: string) => structuredClone(values.get(key)) as V | undefined,
        put: async (key, value) => { values.set(key, structuredClone(value)) },
      })
    },
  }
}

async function registeredTools(...plugins: ScopedToolPlugin[]): Promise<ToolSet> {
  const tools: ToolSet = new Map()
  for (const plugin of plugins) {
    await plugin.setup({
      tool: { transform: async callback => callback({ add: tool => tools.set(tool.name, tool) }) },
    })
  }
  return tools
}

async function call(tools: ToolSet, name: string, input: unknown, context: ToolContext): Promise<ToolResult> {
  const tool = tools.get(name)
  if (!tool) throw new Error("tool " + name + " is not registered")
  const parsed: unknown = JSON.parse((await tool.execute(input, context)).content)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("tool " + name + " returned a non-object")
  return parsed as ToolResult
}

async function rejected(action: () => Promise<unknown>): Promise<boolean> {
  try { await action(); return false } catch { return true }
}

async function headID(api: WorkspaceApi): Promise<string> {
  const head = await readWorkspaceHead(api) as { revisionID?: unknown }
  if (typeof head.revisionID !== "string") throw new Error("workspace head is invalid")
  return head.revisionID
}

async function readText(api: WorkspaceApi, revisionID: string, path: string): Promise<string | undefined> {
  const file = await readWorkspaceFile(api, revisionID, path) as { data: Uint8Array } | undefined
  return file ? new TextDecoder().decode(file.data) : undefined
}

function stowStub(api: WorkspaceApi, log: string[], gate?: ApprovalGate) {
  return {
    async fetch(request: Request): Promise<Response> {
      const name = new URL(request.url).pathname.slice(1)
      log.push(name)
      const payload: unknown = await request.json()
      if (gate && (name === "workspace-edit" || name === "workspace-inspect")) {
        return Response.json(await gate.handle(name, payload))
      }
      return Response.json(await workspacePhase(api, name, payload))
    },
  }
}

function editInput(payload: unknown, writePaths: readonly string[]): { candidate: string; expected: string; edits: Edit[] } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("approval edit is malformed")
  const body = payload as Record<string, unknown>
  if (typeof body.expected !== "string" || typeof body.candidate !== "string" || !Array.isArray(body.edits)) {
    throw new Error("approval edit is malformed")
  }
  return { candidate: body.candidate, expected: body.expected, edits: body.edits.map(edit => checkedEdit(edit, writePaths)) }
}

function checkedEdit(value: unknown, writePaths: readonly string[]): Edit {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("approval edit is malformed")
  const edit = value as Record<string, unknown>
  if (typeof edit.path !== "string" || !writePaths.includes(edit.path)) throw new Error("approval edit is outside the write grant")
  if (typeof edit.data !== "string") throw new Error("approval edit is malformed")
  if (edit.executable !== undefined && typeof edit.executable !== "boolean") throw new Error("approval edit is malformed")
  return { path: edit.path, data: edit.data, ...(edit.executable === undefined ? {} : { executable: edit.executable }) }
}

function inspectInput(payload: unknown): { candidate: string; parent: string } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("approval inspection is malformed")
  const body = payload as Record<string, unknown>
  if (typeof body.revisionID !== "string" || typeof body.parentRevision !== "string") throw new Error("approval inspection is malformed")
  return { candidate: body.revisionID, parent: body.parentRevision }
}

/** Stage edits until an explicit approval; revocation leaves no Stow write. */
function createApprovalGate(api: WorkspaceApi, writePaths: readonly string[]): ApprovalGate {
  const pending = new Map<string, { expected: string; edits: Edit[] }>()
  const revoked = new Set<string>()
  const results = new Map<string, ToolResult>()

  async function handle(name: string, payload: unknown): Promise<unknown> {
    if (name === "workspace-edit") return await edit(payload)
    if (name === "workspace-inspect") return await inspect(payload)
    return workspacePhase(api, name, payload)
  }

  async function edit(payload: unknown): Promise<ToolResult> {
    const input = editInput(payload, writePaths)
    if (revoked.has(input.candidate)) return { status: "unknown", candidateRevision: input.candidate, parentRevision: input.expected }
    const head = await headID(api)
    if (input.expected !== head) {
      return { status: "conflict", candidateRevision: input.candidate, parentRevision: input.expected, headRevision: head }
    }
    const settled = results.get(input.candidate)
    if (settled) return settled
    pending.set(input.candidate, { expected: input.expected, edits: input.edits })
    return { status: "queued", candidateRevision: input.candidate, parentRevision: input.expected, headRevision: head }
  }

  async function inspect(payload: unknown): Promise<ToolResult> {
    const input = inspectInput(payload)
    const settled = results.get(input.candidate)
    if (settled) return { ...settled, writes: 0 }
    const staged = pending.get(input.candidate)
    if (staged) {
      return { status: "queued", candidateRevision: input.candidate, parentRevision: staged.expected, headRevision: await headID(api), writes: 0 }
    }
    return { ...await workspacePhase(api, "workspace-inspect", payload) as ToolResult, writes: 0 }
  }

  async function approve(candidate: string): Promise<ToolResult> {
    const settled = results.get(candidate)
    if (settled) return settled
    const staged = pending.get(candidate)
    if (!staged) throw new Error("no pending write for this candidate")
    const result = await applyWorkspaceEdits(api, staged.expected, staged.edits, candidate) as ToolResult
    pending.delete(candidate)
    results.set(candidate, result)
    return result
  }

  function revoke(candidate: string): void {
    if (!pending.delete(candidate)) throw new Error("no pending write for this candidate")
    revoked.add(candidate)
  }

  return { handle, approve, revoke, staged: () => pending.size }
}

function pythonRevision(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, "revisionID")) {
    throw new Error("python_count requires only revisionID")
  }
  const value = (raw as Record<string, unknown>).revisionID
  if (typeof value !== "string" || !CHECK_UUID.test(value)) throw new Error("python_count requires a named revision")
  return value
}

function pythonCountPlugin(runner: PythonRunner, granted: boolean): ScopedToolPlugin {
  return { id: "aboiteau.compat-python-count", async setup(context) {
    if (!granted) return
    await context.tool.transform(tools => {
      tools.add({
        name: "python_count",
        description: "Run the fixed, isolated Python count transform against one named immutable revision.",
        options: { codemode: true },
        input: { type: "object", properties: { revisionID: { type: "string" } }, required: ["revisionID"], additionalProperties: false },
        async execute(raw, toolContext) {
          const revisionID = pythonRevision(raw)
          return { content: JSON.stringify(await runner.run(revisionID, openCodeToolIdentity(toolContext))) }
        },
      })
    })
  } }
}

/** One job per call identity; fixed argv, private scratch and no workspace write. */
function createPythonRunner(api: WorkspaceApi): PythonRunner {
  const stats: PythonStats = { jobStarts: 0, processStarts: 0 }
  const cache = new Map<string, PythonJobResult>()

  async function run(revisionID: string, context: ToolContext): Promise<PythonJobResult> {
    const key = JSON.stringify([context.sessionID, context.messageID, context.id])
    const cached = cache.get(key)
    if (cached) {
      if (cached.sourceRevision !== revisionID) throw new Error("python job identity was reused with a different revision")
      return cached
    }
    const source = await readText(api, revisionID, TASK)
    if (source === undefined) throw new Error("task.json is missing at the named revision")
    const scratch = await mkdtemp(join(tmpdir(), "aboiteau-compat-python-"))
    await chmod(scratch, 0o700)
    await writeFile(join(scratch, TASK), source, { mode: 0o400 })
    stats.jobStarts++
    let result: PythonJobResult | undefined
    try {
      stats.processStarts++
      const execution = spawnSync("python3", [...PYTHON_ARGV], {
        cwd: scratch, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, encoding: "utf8", timeout: 10_000,
      })
      if (execution.error) throw new Error("python3 unavailable: " + execution.error.message)
      if (execution.status !== 0) throw new Error("python3 failed (" + execution.status + "): " + String(execution.stderr).slice(0, 500))
      const parsed = JSON.parse(execution.stdout) as { count?: unknown }
      if (typeof parsed.count !== "number") throw new Error("python3 returned no count")
      result = {
        count: parsed.count, patch: await readFile(join(scratch, PATCH), "utf8"), sourceRevision: revisionID,
        scratchDir: scratch, scratchRemoved: false, argv: [...PYTHON_ARGV], cwd: scratch,
      }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
    if (!result) throw new Error("python job did not produce a result")
    result.scratchRemoved = !existsSync(scratch)
    cache.set(key, result)
    return result
  }

  return { stats, run }
}

function editFile(tools: ToolSet, context: ToolContext, revisionID: string, path: string, text: string): Promise<ToolResult> {
  return call(tools, "workspace_edit_files", { expectedRevision: revisionID, edits: [{ path, text }] }, context)
}

async function readTransform(tools: ToolSet, context: ToolContext): Promise<{ count: number; sourceRevision: string }> {
  const head = await call(tools, "workspace_head", {}, context)
  const source = await call(tools, "workspace_read_file", { revisionID: head.revisionID, path: TASK }, context)
  const parsed = JSON.parse(String(source.text)) as { count?: unknown }
  if (typeof parsed.count !== "number") throw new Error("task.json count is not numeric")
  return { count: parsed.count + 1, sourceRevision: String(head.revisionID) }
}

async function lightPath(api: WorkspaceApi, python: PythonRunner) {
  const log: string[] = []
  const tools = await registeredTools(createWorkspaceToolsPlugin({
    workspace: stowStub(api, log), readPaths: [TASK, PATCH], writePaths: [PATCH],
    ledger: durableLedger(), operationID: async () => "compat-light",
  }))
  const context: ToolContext = { sessionID: "ses-compat-light", messageID: "msg-compat-light", id: "call-light-read" }
  const writesBeforeRead = api.writeCount()
  const headBefore = await headID(api)
  const read = await readTransform(tools, context)
  const writesAfterRead = api.writeCount()
  const headAfterRead = await headID(api)
  const operationsBeforeWrite = [...log]
  const directMutationRejected = await rejected(() =>
    editFile(tools, { ...context, id: "call-light-mutate" }, headBefore, TASK, '{"count":99}\n'))
  const directMutationWrites = api.writeCount()
  const directMutationHead = await headID(api)
  const writeContext = { ...context, id: "call-light-write" }
  const receipt = await editFile(tools, writeContext, read.sourceRevision, PATCH, patchText(read.count))
  if (receipt.status !== "committed") throw new Error("light write did not commit: " + JSON.stringify(receipt))
  const approvedRevision = String(receipt.revisionID)
  const publishWrites = api.writeCount()
  const replay = await editFile(tools, writeContext, read.sourceRevision, PATCH, patchText(read.count))
  const replayWrites = api.writeCount()
  return {
    count: read.count, sourceRevision: read.sourceRevision,
    sourceUnchangedBeforeWrite: headAfterRead === headBefore && writesAfterRead === writesBeforeRead,
    headBefore, headAfterRead, writesBeforeRead, writesAfterRead, operationsBeforeWrite,
    directMutationRejected, directMutationWrites, directMutationHead,
    approvedRevision, parentRevision: String(receipt.parentRevision), publishWrites,
    sourceUnchangedAfterWrite: await readText(api, approvedRevision, TASK) === INITIAL_TASK,
    patchVerified: await readText(api, approvedRevision, PATCH) === patchText(read.count),
    replayRevision: String(replay.revisionID), replayWrites,
    jobStarts: python.stats.jobStarts, processStarts: python.stats.processStarts,
  }
}

async function pythonPath(api: WorkspaceApi, python: PythonRunner) {
  const log: string[] = []
  const tools = await registeredTools(
    createWorkspaceToolsPlugin({
      workspace: stowStub(api, log), readPaths: [TASK, PATCH], writePaths: [PATCH],
      ledger: durableLedger(), operationID: async () => "compat-python",
    }),
    pythonCountPlugin(python, true),
  )
  const context: ToolContext = { sessionID: "ses-compat-python", messageID: "msg-compat-python", id: "call-python" }
  const writesBefore = api.writeCount()
  const headBefore = await headID(api)
  const result = await call(tools, "python_count", { revisionID: headBefore }, context)
  const writesAfter = api.writeCount()
  const headAfter = await headID(api)
  const repeat = await call(tools, "python_count", { revisionID: headBefore }, context)
  if (repeat.count !== result.count) throw new Error("python replay returned a different count")
  const extraInputRejected = await rejected(() =>
    call(tools, "python_count", { revisionID: headBefore, command: "unexpected" }, { ...context, id: "call-python-extra" }))
  const ungranted = await registeredTools(pythonCountPlugin(python, false))
  const scratch = String(result.scratchDir)
  const recreated = createPythonRunner(api)
  return {
    count: Number(result.count), patch: String(result.patch),
    jobStarts: python.stats.jobStarts, processStarts: python.stats.processStarts,
    replayJobStarts: python.stats.jobStarts, headUnchanged: headAfter === headBefore, writesUnchanged: writesAfter === writesBefore,
    argv: Array.isArray(result.argv) ? result.argv.map(String) : [],
    cwdIsScratch: result.cwd === scratch,
    scratchRemoved: result.scratchRemoved === true,
    scratchAbsentAfterRecreate: !existsSync(scratch),
    recreatedJobStarts: recreated.stats.jobStarts,
    originalUnchanged: await readText(api, headBefore, TASK) === INITIAL_TASK,
    extraInputRejected, ungrantedToolAbsent: !ungranted.has("python_count"),
  }
}

async function approvalPath(patch: string) {
  const api = memoryApi() as WorkspaceApi
  const created = await createWorkspace(api, [{ path: TASK, data: INITIAL_TASK }]) as { status?: unknown; revisionID?: unknown }
  if (created.status !== "committed" || typeof created.revisionID !== "string") throw new Error("approval workspace create failed")
  const base = created.revisionID
  const log: string[] = []
  const gate = createApprovalGate(api, [PATCH])
  const ledger = durableLedger()
  const makeTools = () => registeredTools(createWorkspaceToolsPlugin({
    workspace: stowStub(api, log, gate), readPaths: [TASK, PATCH], writePaths: [PATCH],
    ledger, operationID: async () => "compat-approval",
  }))
  const tools = await makeTools()
  const context: ToolContext = { sessionID: "ses-compat-approval", messageID: "msg-approval", id: "call-approval-1" }
  const writesBefore = api.writeCount()
  const pending = await editFile(tools, context, base, PATCH, patch)
  const queued = String(pending.status)
  const stagedAfterQueue = gate.staged()
  const headAfterQueue = await headID(api)
  const patchBeforeApproval = await readText(api, base, PATCH)
  gate.revoke(String(pending.candidateRevision))
  const revokedScratchEmpty = gate.staged() === 0
  const headAfterRevoke = await headID(api)
  const writesAfterRevoke = api.writeCount()
  const restarted = await makeTools()
  const recreated = await call(restarted, "workspace_edit_result", { candidateRevision: pending.candidateRevision }, context)
  const headAfterRecreate = await headID(api)
  const writesAfterRecreate = api.writeCount()
  const sourceAfterRecreate = await readText(api, base, TASK)
  const context2 = { ...context, id: "call-approval-2" }
  const pending2 = await editFile(restarted, context2, base, PATCH, patch)
  const approved = await gate.approve(String(pending2.candidateRevision))
  if (approved.status !== "committed") throw new Error("approval did not publish: " + JSON.stringify(approved))
  const approvedRevision = String(approved.revisionID)
  const publishWrites = api.writeCount()
  const observed = await call(restarted, "workspace_edit_result", { candidateRevision: pending2.candidateRevision }, context2)
  const replay = await editFile(restarted, context2, base, PATCH, patch)
  const replayWrites = api.writeCount()
  const headAfterReplay = await headID(api)
  const directMutationRejected = await rejected(() =>
    gate.handle("workspace-edit", { expected: base, candidate: crypto.randomUUID(), edits: [{ path: TASK, data: '{"count":99}\n' }] }))
  return {
    queued, stagedAfterQueue, headAfterQueue: headAfterQueue === base, patchBeforeApproval: patchBeforeApproval === undefined,
    revokedScratchEmpty, headAfterRevoke: headAfterRevoke === base, writesAfterRevoke: writesAfterRevoke === writesBefore,
    recreatedStatus: String(recreated.status), headAfterRecreate: headAfterRecreate === base,
    writesAfterRecreate: writesAfterRecreate === writesBefore, sourceAfterRecreate: sourceAfterRecreate === INITIAL_TASK,
    approvedRevision, publishWrites, observedStatus: String(observed.status),
    replayRevision: String(replay.revisionID), replayWrites,
    publishedOnce: replayWrites === publishWrites && headAfterReplay === approvedRevision && String(replay.revisionID) === approvedRevision,
    sourceUnchanged: await readText(api, approvedRevision, TASK) === INITIAL_TASK,
    patchVerified: await readText(api, approvedRevision, PATCH) === patch,
    directMutationRejected: directMutationRejected && api.writeCount() === replayWrites && await headID(api) === headAfterReplay,
  }
}

function verifyTransform(
  light: Awaited<ReturnType<typeof lightPath>>,
  python: Awaited<ReturnType<typeof pythonPath>>,
  approval: Awaited<ReturnType<typeof approvalPath>>,
) {
  assert.equal(light.count, 42)
  assert.equal(light.jobStarts, 0)
  assert.equal(light.processStarts, 0)
  assert.equal(light.sourceUnchangedBeforeWrite, true)
  assert.equal(light.headAfterRead, light.headBefore)
  assert.equal(light.writesAfterRead, light.writesBeforeRead)
  assert.deepEqual(light.operationsBeforeWrite, ["workspace-head", "workspace-file"])
  assert.equal(light.directMutationRejected, true)
  assert.equal(light.directMutationWrites, light.writesBeforeRead)
  assert.equal(light.directMutationHead, light.headBefore)
  assert.equal(light.parentRevision, light.headBefore)
  assert.notEqual(light.approvedRevision, light.headBefore)
  assert.equal(light.sourceUnchangedAfterWrite, true)
  assert.equal(light.patchVerified, true)
  assert.equal(light.replayRevision, light.approvedRevision)
  assert.equal(light.replayWrites, light.publishWrites)

  assert.equal(python.count, 42)
  assert.equal(python.jobStarts, 1)
  assert.equal(python.processStarts, 1)
  assert.equal(python.replayJobStarts, 1)
  assert.equal(python.headUnchanged, true)
  assert.equal(python.writesUnchanged, true)
  assert.deepEqual(python.argv, PYTHON_ARGV)
  assert.equal(python.cwdIsScratch, true)
  assert.equal(python.scratchRemoved, true)
  assert.equal(python.scratchAbsentAfterRecreate, true)
  assert.equal(python.recreatedJobStarts, 0)
  assert.equal(python.originalUnchanged, true)
  assert.equal(python.extraInputRejected, true)
  assert.equal(python.ungrantedToolAbsent, true)

  assert.equal(approval.queued, "queued")
  assert.equal(approval.stagedAfterQueue, 1)
  assert.equal(approval.headAfterQueue, true)
  assert.equal(approval.patchBeforeApproval, true)
  assert.equal(approval.revokedScratchEmpty, true)
  assert.equal(approval.headAfterRevoke, true)
  assert.equal(approval.writesAfterRevoke, true)
  assert.equal(approval.recreatedStatus, "unknown")
  assert.equal(approval.headAfterRecreate, true)
  assert.equal(approval.writesAfterRecreate, true)
  assert.equal(approval.sourceAfterRecreate, true)
  assert.equal(approval.observedStatus, "committed")
  assert.equal(approval.replayRevision, approval.approvedRevision)
  assert.equal(approval.publishedOnce, true)
  assert.equal(approval.sourceUnchanged, true)
  assert.equal(approval.patchVerified, true)
  assert.equal(approval.directMutationRejected, true)
  assert.equal(python.patch, patchText(42))
}

export async function runCountTransform() {
  const api = memoryApi() as WorkspaceApi
  const created = await createWorkspace(api, [{ path: TASK, data: INITIAL_TASK }]) as { status?: unknown; revisionID?: unknown }
  if (created.status !== "committed" || typeof created.revisionID !== "string") throw new Error("workspace create failed")
  const python = createPythonRunner(api)
  const light = await lightPath(api, python)
  const pythonLeg = await pythonPath(api, python)
  const approval = await approvalPath(pythonLeg.patch)
  verifyTransform(light, pythonLeg, approval)
  return {
    schemaVersion: 1,
    kind: "port-5b2-count-transform-compat",
    status: "passed",
    issue: 479,
    relatedIssues: [468],
    scope: "Synthetic in-memory Stow revision, product scoped workspace tools, fixed local Python job and a fixture-level approval gate. No model, network, real Stow service, settlement, hosted run or publication.",
    light, python: pythonLeg, approval,
  }
}
