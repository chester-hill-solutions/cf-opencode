import { increment, original } from "./count"
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { nativeCheckTools } from "../../../src/conversation/native-check-tools"
import { createWorkspaceToolsPlugin, workspaceToolNames as names } from "../harness/workspace-tools"
import { durableLedger, registeredTools } from "../harness/scoped-tool-fixture"
import { workspacePhase } from "../storage/workspace-api.mjs"
import { HEAD, memoryApi, storedHead } from "../storage/workspace-test-helpers.mjs"
import { createWorkspace, readWorkspaceFile, type WorkspaceObjectAPI } from "../../../runtime/stow/workspace.mjs"

const task = "task.json"
const patch = "patch.json"
const sessionID = "compat"
const program = `import json, pathlib
source = json.loads(pathlib.Path("task.json").read_text())
source["count"] += 1
pathlib.Path("patch.json").write_text(json.dumps(source, separators=(",", ":")) + "\\n")`

type JobPort = ReturnType<Parameters<typeof nativeCheckTools>[0]>
type Storage = WorkspaceObjectAPI & { writeCount(): number }

// Retain one server-selected job across tool recreation.
function pythonGrant(api: Storage, revision: string) {
  const requestID = crypto.randomUUID()
  const launches: number[] = []
  let scratch: string
  let result: Promise<string> | undefined
  async function run() {
    const source = await readWorkspaceFile(api, revision, task)
    assert(source)
    scratch = await mkdtemp(join(tmpdir(), "aboiteau-count-"))
    try {
      await writeFile(join(scratch, task), source.data, { mode: 0o400 })
      const child = childProcess.spawnSync("python3", ["-I", "-c", program], {
        cwd: scratch, env: { PATH: process.env.PATH }, timeout: 10_000, stdio: "ignore",
      })
      if (child.error) throw child.error
      assert(child.pid > 0, "No Python process started")
      launches.push(child.pid)
      assert.equal(child.status, 0, "Python transform failed")
      return await readFile(join(scratch, patch), "utf8")
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
  const port: JobPort = {
    async start(revisionID, call) {
      if (revisionID !== revision || call.sessionID !== sessionID || call.messageID !== "count" || call.callID !== "python") {
        throw new Error("Outside native grant")
      }
      result ??= run()
      await result
      return { requestID }
    },
    async wait(id, owner) {
      if (!result || owner !== sessionID || id !== requestID) throw new Error("Unknown native receipt")
      return { requestID, revisionID: revision, text: await result }
    },
  }
  return { port, starts: () => launches.length, scratch: () => scratch }
}

// Forward the exact staged tool request to Stow only on approval.
function approvalGate(api: Storage) {
  const operations: string[] = []
  const pending = new Map<string, Record<string, unknown>>()
  function take(candidate: string) {
    const body = pending.get(candidate)
    if (!body) throw new Error("No pending edit")
    pending.delete(candidate)
    return body
  }
  return {
    operations,
    revoke: take,
    async approve(candidate: string) {
      return workspacePhase(api, "workspace-edit", take(candidate))
    },
    async fetch(request: Request) {
      const name = new URL(request.url).pathname.slice(1)
      operations.push(name)
      const body = await request.json() as Record<string, unknown>
      if (name === "workspace-edit") {
        const { candidate, expected } = body
        assert(typeof candidate === "string")
        pending.set(candidate, body)
        const head = await workspacePhase(api, "workspace-head", {}) as { revisionID: string }
        return Response.json({ status: "queued", candidateRevision: candidate, parentRevision: expected, headRevision: head.revisionID })
      }
      if (name === "workspace-inspect") {
        const before = api.writeCount()
        return Response.json(await workspacePhase({ ...api, writeCount: () => api.writeCount() - before }, name, body))
      }
      assert(name === "workspace-head" || name === "workspace-file")
      return Response.json(await workspacePhase(api, name, body))
    },
  }
}

export async function runCountTransform() {
  const storage = memoryApi()
  const heads: string[] = []
  const api: Storage = {
    ...storage,
    async put(key, bytes, conditions) {
      await storage.put(key, bytes, conditions)
      if (key !== HEAD) return
      // Writer reservations can change the head ETag without publishing a revision.
      const head = await storedHead(storage)
      if (heads.at(-1) !== head) heads.push(head)
    },
  }
  const created = await createWorkspace(api, [{ path: task, data: new TextEncoder().encode(original) }])
  assert(created.status === "committed")
  const base = created.revisionID
  const before = api.writeCount()
  const gate = approvalGate(api)
  const ledger = durableLedger()
  const python = pythonGrant(api, base)
  async function recreate(granted: boolean) {
    const tools = await registeredTools(createWorkspaceToolsPlugin({
      workspace: gate, ledger, operationID: async () => "count", readPaths: [task, patch], writePaths: [patch],
    }), ...(granted ? [nativeCheckTools(() => python.port)] : []))
    return async (name: string, input: unknown, id = name, owner = sessionID) => {
      const tool = tools.get(name)
      assert(tool?.options.codemode, `Missing scoped tool: ${name}`)
      const result = await tool.execute(input, { sessionID: owner, messageID: "count", id })
      return JSON.parse(result.content) as Record<string, unknown>
    }
  }

  const light = await recreate(false)
  const { revisionID } = await light(names.head, {})
  assert.equal(revisionID, base)
  const source = await light(names.read, { revisionID, path: task })
  assert.equal(source.text, original)
  const count = increment(JSON.parse(String(source.text)).count)
  assert.equal(count, 42)
  const operations = [...gate.operations]
  assert.deepEqual(operations, ["workspace-head", "workspace-file"])
  const processStarts = python.starts()
  assert.equal(processStarts, 0)
  assert.equal(api.writeCount(), before)
  const start = "native_check_start"
  const result = "native_check_result"
  await assert.rejects(light(start, { revisionID }, "python"), /Missing scoped tool: native_check_start/)

  const call = await recreate(true)
  await assert.rejects(call(start, { revisionID, command: "other" }, "python"), /Invalid native check arguments/)
  await assert.rejects(call(start, { revisionID: crypto.randomUUID() }, "python"), /Outside native grant/)
  await assert.rejects(call(start, { revisionID }, "other"), /Outside native grant/)
  assert.equal(python.starts(), 0)
  const handle = await call(start, { revisionID }, "python")
  await assert.rejects(call(result, handle, "result", "other"), /Unknown native receipt/)
  const native = await call(result, handle)
  assert.equal(native.revisionID, base)
  assert.equal(native.text, JSON.stringify({ count }) + "\n")
  assert.equal(python.starts(), 1)

  const edit = (path: string) => ({ expectedRevision: base, edits: [{ path, text: native.text }] })
  await assert.rejects(call(names.edit, edit(task)), /outside the workspace grant/)
  async function unchanged(read: typeof call) {
    assert.equal((await read(names.head, {})).revisionID, base)
    assert.equal((await read(names.read, { revisionID: base, path: task })).text, original)
    assert.equal((await read(names.read, { revisionID: base, path: patch })).missing, true)
    assert.equal(api.writeCount(), before)
  }
  await unchanged(call)
  const input = edit(patch)
  const pending = await call(names.edit, input, "revoke")
  assert.equal(pending.status, "queued")
  await unchanged(call)
  const revoked = String(pending.candidateRevision)
  gate.revoke(revoked)
  await assert.rejects(gate.approve(revoked), /No pending edit/)

  const resumed = await recreate(true)
  await unchanged(resumed)
  await assert.rejects(stat(python.scratch()), { code: "ENOENT" })
  assert.deepEqual(await resumed(start, { revisionID }, "python"), handle)
  assert.deepEqual(await resumed(result, handle), native)
  const observed = await resumed(names.editResult, { candidateRevision: revoked })
  assert.equal(observed.status, "unknown")
  assert.equal(observed.headRevision, base)
  assert.deepEqual(await resumed(names.edit, input, "revoke"), observed)
  const next = await resumed(names.edit, input, "approve")
  assert.equal(next.status, "queued")
  const candidate = String(next.candidateRevision)
  assert.notEqual(candidate, revoked)
  await unchanged(resumed)
  const committed = { status: "committed", revisionID: candidate, parentRevision: base }
  assert.deepEqual(await gate.approve(candidate), committed)
  const writes = api.writeCount()
  assert(writes > before)
  await assert.rejects(gate.approve(candidate), /No pending edit/)
  assert.deepEqual(await resumed(names.editResult, { candidateRevision: candidate }), committed)
  const replay = await resumed(names.edit, input, "approve")
  assert.deepEqual(replay, committed)
  assert.equal((await resumed(names.head, {})).revisionID, candidate)
  assert.equal((await resumed(names.read, { revisionID: candidate, path: patch })).text, native.text)
  assert.equal((await resumed(names.read, { revisionID: base, path: task })).text, original)
  assert.equal((await resumed(names.read, { revisionID: base, path: patch })).missing, true)
  assert.equal(gate.operations.filter(name => name === "workspace-edit").length, 2)
  assert.deepEqual(heads, [base, candidate])
  assert.equal(api.writeCount(), writes)
  assert.equal(python.starts(), 1)
  return {
    schemaVersion: 2, kind: "port-5b2-count-transform-compat", status: "passed", issue: 479, relatedIssues: [468],
    scope: "Local synthetic Stow, scoped tool handlers, fixture approval and fixed host Python only",
    light: { revisionID, count, operations, processStarts },
    python: { revisionID: native.revisionID, count: JSON.parse(String(native.text)).count, processStarts: python.starts(), scratchRemoved: true },
    approval: { mutationRejected: true, revoked, recreatedStatus: observed.status, committed, replay, publications: heads.length - 1, writesAfterApproval: api.writeCount() - writes },
  }
}
