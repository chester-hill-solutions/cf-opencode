import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { workspacePhase } from "../../bench/hybrid/storage/workspace-api.mjs"
import { memoryApi } from "../../bench/hybrid/storage/workspace-test-helpers.mjs"
import { createWorkspace, readWorkspaceHead } from "../../runtime/stow/workspace.mjs"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../scripts/standalone-workspace-ledger.ts"
import { workspaceToolNames as names } from "../../src/conversation/workspace-file-tools.ts"

const [directory, scenario] = process.argv.slice(2)
const ticket = join(directory, "ticket.json")
const sessionID = "fixture-session"
let operationID = "first"
const issueTicket = () => writeFileSync(ticket, JSON.stringify({ sessionID, operationID }), { mode: 0o600 })
if (scenario === "ticket") issueTicket()
Object.assign(process.env, {
  PORTABLE_ENV_REPORT: join(directory, "environment.json"),
  PORTABLE_LEDGER_STATE: directory,
  PORTABLE_WORKSPACE_ORIGIN: "http://127.0.0.1:1",
  PORTABLE_WORKSPACE_PEER: "fixture",
  PORTABLE_ALLOWED_ENV_KEYS: "",
  ...(scenario === "ticket" ? { PORTABLE_ADMISSION: ticket } : {
    PORTABLE_OWNER_ORIGIN: "http://127.0.0.1:2", PORTABLE_OWNER_PEER: "fixture", PORTABLE_NATIVE_WRITER: "1",
  }),
})
process.env.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(process.env).sort())

const api = memoryApi()
const base = await createWorkspace(api, [])
await provisionStandaloneWorkspaceLedger(directory)
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname
  if (path === "/private/session/tool-owner") {
    // Even a previously authorized response delivered late cannot fence SQLite.
    if ((await request.json()).callID === "discard") return Response.json({ operationID: "first" })
    return operationID ? Response.json({ operationID }) : new Response(null, { status: 403 })
  }
  assert.ok(["/workspace-edit", "/workspace-file"].includes(path))
  return Response.json(await workspacePhase(api, path.slice(1), await request.json()))
}

const { default: composer } = await import("../../bench/hybrid/standalone/portable-opencode-plugin.ts")
const tools = new Map()
const close = await composer.setup({
  provider: { transform: register => register({ add() {} }) },
  aisdk: { hook() {} },
  tool: { transform: register => register({ list: () => [], add: tool => tools.set(tool.name, tool) }) },
})
async function invoke(name, input, id) {
  const tool = tools.get(name)
  if (!tool) throw new Error("Tool unavailable")
  const result = await tool.execute(input, { sessionID, messageID: "assistant", id })
  return JSON.parse(result.content)
}
const edit = text => ({ expectedRevision: base.revisionID, edits: [{ path: "README.md", text, executable: true }] })
const ledger = await openStandaloneWorkspaceLedger(directory)
const rows = () => ledger.transaction(tx => tx.list())
try {
  const winner = await invoke(names.edit, edit("winner"), "winner")
  assert.equal(winner.status, "committed")
  const conflict = await invoke(names.edit, edit("retained\r\n"), "loser")
  assert.equal(conflict.status, "conflict")
  const handle = { candidateRevision: conflict.candidateRevision }
  assert.deepEqual(await invoke(names.editResult, handle, "inspect"), conflict)
  const before = await rows()
  assert.ok(before.size > 0)
  const writes = api.writeCount()

  // Lose the owner after an authorized inspection, keeping the same tool registry.
  operationID = scenario === "cancel" ? undefined : "replacement"
  if (scenario === "ticket") issueTicket()
  await assert.rejects(invoke(names.discard, handle, "discard"), /Tool unavailable/)
  assert.equal(tools.has(names.discard), false)
  await assert.rejects(invoke(names.editResult, handle, "foreign"), /refused|No edit receipt/)
  assert.deepEqual(await rows(), before)
  assert.deepEqual(await readWorkspaceHead(api), { revisionID: winner.revisionID })

  operationID = "first"
  if (scenario === "ticket") issueTicket()
  assert.deepEqual(await invoke(names.editResult, handle, "replay"), conflict)
  const revisionID = conflict.candidateRevision
  assert.deepEqual(await invoke(names.read, { revisionID, path: "README.md" }, "read"),
    { revisionID, path: "README.md", text: "retained\r\n", executable: true })
  assert.equal(api.writeCount(), writes)
  if (scenario !== "ticket") assert.ok(tools.has("native_writer_start") && tools.has("native_writer_result"))
} finally {
  await ledger.close()
  await close()
}
