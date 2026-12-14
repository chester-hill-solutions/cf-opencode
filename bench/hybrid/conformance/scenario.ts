import { workspacePhase } from "../storage/workspace-api.mjs"
import { createWorkspace, readWorkspaceHead, readWorkspaceRevision, type WorkspaceObjectAPI } from "../../../runtime/stow/workspace.mjs"
import type { ScopedTool } from "../../../src/conversation/native-check-tools"
import { createWorkspaceToolsPlugin, workspaceToolNames, type WorkspaceToolsPluginOptions } from "../../../src/conversation/workspace-file-tools"
import { backends, corpus, digest, inputDigest, type Host, type Run } from "./contract"

export type Intent = {
  operationID: string; sessionID: string; callID: string; candidateID: string; expectedRevision: string
  result?: { status: string; revisionID: string; parentRevision: string }
}
export interface Fixture {
  host: Host
  objects: WorkspaceObjectAPI
  ledger: WorkspaceToolsPluginOptions["ledger"]
  restart(): Promise<void>
  receipts(): Promise<Intent[]>
}

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

async function tools(ledger: Fixture["ledger"], workspace: WorkspaceToolsPluginOptions["workspace"], operation: string, sessionID = "fixture") {
  const registry = new Map<string, ScopedTool>()
  const plugin = createWorkspaceToolsPlugin({
    workspace, ledger, operationID: async () => operation,
    readPaths: [corpus.path], writePaths: [corpus.path],
  })
  await plugin.setup({ tool: { async transform(add) { add({ add(tool) { registry.set(tool.name, tool) } }) } } })
  return async (name: string, id: string, input: unknown) => {
    const tool = registry.get(name)
    check(tool, "Missing scoped workspace handler")
    const result = await tool.execute(input, { sessionID, messageID: "request", id })
    return JSON.parse(result.content) as Record<string, unknown>
  }
}

function instrument(objects: WorkspaceObjectAPI) {
  const count = { edits: 0, publications: 0, writes: 0, inspections: 0 }
  const api: WorkspaceObjectAPI = {
    get: key => objects.get(key),
    async put(key, value, condition) {
      await objects.put(key, value, condition)
      count.writes++
      if (key === "workspace/head") count.publications++
    },
  }
  const workspace = { async fetch(request: Request) {
    const path = new URL(request.url).pathname
    const body = await request.json() as Record<string, unknown>
    if (path === "/workspace-edit") {
      count.edits++
      const outcome = await workspacePhase(api, "workspace-edit", body)
      check((outcome as { status: string }).status === "committed", "Edit did not commit")
      throw Error("Injected lost acknowledgement")
    }
    check(path === "/workspace-inspect", "Unexpected workspace request")
    count.inspections++
    if (count.inspections === 1) throw Error("Injected immediate inspection loss")
    const start = count.writes
    const observed = await workspacePhase({ ...api, writeCount: () => count.writes - start }, "workspace-inspect", body)
    return Response.json({ observed })
  } }
  return { count, workspace }
}

async function refused(call: Promise<unknown>, reason: string) {
  try {
    await call
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes(reason)) return true
    throw cause
  }
  return false
}

async function inspectBytes(api: WorkspaceObjectAPI, candidate: string, parent: string) {
  const head = await readWorkspaceHead(api)
  check(head.revisionID === candidate, "Workspace head did not match the durable receipt")
  const revision = await readWorkspaceRevision(api, head.revisionID)
  const [file] = revision.files
  check(revision.parentRevision === parent && revision.files.length === 1 && file?.path === corpus.path,
    "Workspace parent or file did not match the single edit")
  return digest(file.data)
}

function original(records: Intent[], run: Run) {
  const [first] = records
  check(records.length === 1 && first?.operationID === run.operation && first.expectedRevision === run.base &&
    first.sessionID === "fixture" && first.callID === "edit", "Expected exactly one current operation receipt")
  return first
}

async function attempt(fixture: Fixture, run: Run) {
  check((await createWorkspace(fixture.objects, [], run.base)).status === "committed", "Workspace initialization failed")
  const { count, workspace } = instrument(fixture.objects)
  const request = (text: string) => ({ expectedRevision: run.base, edits: [{ path: corpus.path, text }] })
  const input = request(corpus.text)
  const submit = await tools(fixture.ledger, workspace, run.operation)
  const lost = await submit(workspaceToolNames.edit, "edit", input)
  const writes = count.writes
  await fixture.restart()
  const pending = original(await fixture.receipts(), run)
  check(lost.candidateRevision === pending.candidateID && pending.result === undefined, "Pending receipt mismatch")
  const query = { candidateRevision: pending.candidateID }
  const resume = await tools(fixture.ledger, workspace, run.operation)
  const receipt = await resume(workspaceToolNames.editResult, "inspect", query)
  const replay = await resume(workspaceToolNames.edit, "edit", input)
  const changed = await refused(resume(workspaceToolNames.edit, "edit", request("changed")), "different input")
  const foreign = await tools(fixture.ledger, workspace, "other")
  const denied = await refused(foreign(workspaceToolNames.editResult, "inspect", query), "No edit receipt")
  const otherSession = await tools(fixture.ledger, workspace, run.operation, "other")
  const unowned = await refused(otherSession(workspaceToolNames.editResult, "inspect", query), "No edit receipt")
  await fixture.restart()
  const records = await fixture.receipts()
  const terminal = original(records, run)
  check(terminal.candidateID === pending.candidateID && terminal.result, "Terminal receipt not persisted")
  for (const value of [terminal.result, receipt, replay]) {
    check(value.revisionID === pending.candidateID && value.parentRevision === run.base, "Wrong recovered revision")
  }
  check(count.inspections === 2, "Recovery must inspect once after the interruption")
  return {
    version: corpus.version, case: corpus.id, backend: backends[fixture.host], input: await inputDigest(run),
    initial: lost.status, terminal: terminal.result.status, edits: count.edits, headPublications: count.publications,
    recoveryWrites: count.writes - writes, content: await inspectBytes(fixture.objects, pending.candidateID, run.base),
    receipts: records.length, replay: replay.status === "committed" && receipt.status === "committed",
    changedRejected: changed, foreignOperationRejected: denied, foreignSessionRejected: unowned,
  }
}

// No public HTTP transport is needed by this scoped tool. Check even swallowed attempts.
export async function exercise(fixture: Fixture, run: Run) {
  const previous = globalThis.fetch
  let requests = 0
  globalThis.fetch = Object.assign(async () => { requests++; throw Error("External fetch blocked") }, previous)
  try {
    const evidence = await attempt(fixture, run)
    check(!requests, "Unexpected external HTTP dependency")
    return evidence
  } finally {
    globalThis.fetch = previous
  }
}
