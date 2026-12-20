import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { memoryApi } from "../../bench/hybrid/storage/workspace-test-helpers.mjs"
import { workspacePhase } from "../../bench/hybrid/storage/workspace-api.mjs"
import { createWorkspace, readWorkspaceHead } from "../../runtime/stow/workspace.mjs"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../scripts/standalone-conversation-storage.ts"
import { standaloneEditDecision } from "../../scripts/standalone-edit-decision.ts"
import { openStandaloneSessionAdmission } from "../../scripts/standalone-session-admission.ts"
import { standaloneSessionJobs } from "../../scripts/standalone-session-jobs.ts"
import { standaloneSessionRoutes } from "../../scripts/standalone-session-routes.ts"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../scripts/standalone-workspace-ledger.ts"
import { verifySessionOwner } from "../../src/conversation/session-owner.ts"
import { workspaceToolNames as names } from "../../src/conversation/workspace-file-tools.ts"

const root = process.argv[2]
const directory = join(root, "receipts")
await mkdir(directory, { mode: 0o700 })
Object.assign(process.env, {
  PORTABLE_ENV_REPORT: join(root, "environment.json"), PORTABLE_LEDGER_STATE: directory,
  PORTABLE_WORKSPACE_ORIGIN: "http://127.0.0.1:1", PORTABLE_WORKSPACE_PEER: "fixture",
  PORTABLE_OWNER_ORIGIN: "http://127.0.0.1:2", PORTABLE_OWNER_PEER: "fixture-peer",
  PORTABLE_NATIVE_WRITER: "1", PORTABLE_ALLOWED_ENV_KEYS: "",
})
process.env.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(process.env).sort())
const api = memoryApi()
// Stow stages lowercase IDs, including IDs without RFC version/variant bits.
const base = await createWorkspace(api, [], "abcdef01-2345-f678-0123-456789abcdef")
const sessionID = "session", operationID = "reservation", turnID = "turn"
const turn = { id: turnID, sessionID, reservationID: operationID, digest: "a".repeat(64),
  acceptedAt: 123, state: "running", runtimeGeneration: "original" }
const state = { sessionID, turnID, turns: [turn], phase: "running",
  budgetReservation: { dispatched: true, reservationID: operationID, date: "2026-12-17" } }
await provisionStandaloneWorkspaceLedger(directory)
await provisionStandaloneConversationStorage(root)
const open = () => openStandaloneConversationStorage(root, "conversation")
let conversation = await open()
await verifySessionOwner(conversation, true)
await conversation.storage.put("state", state)
const receipts = await openStandaloneWorkspaceLedger(directory)
const rows = () => receipts.transaction(tx => tx.list())
const decisions = () => conversation.transaction(tx => tx.list({ prefix: "workspace-discard:v1:" }))
let loseReply = false, rollback = false, attempts = 0
let afterAuthorization = async () => {}
let readIntent = row => row
const observing = Promise.withResolvers()
const resume = Promise.withResolvers()
const pending = async () => false
const options = {
  conversationID: "conversation", stateDirectory: root, workspaceDirectory: root,
  openCode: { async context(id, request) {
    assert.equal(id, sessionID)
    if (request?.signal) {
      observing.resolve()
      await resume.promise
    }
    return [{ type: "user", id: "msg_" + operationID }, { type: "assistant", id: "assistant" }]
  } },
  observation: { client() { throw new Error("No execution expected") }, verifyWorkspace: pending },
  delivery: { async event() {}, async count() {}, waitUntil() {} },
  recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
    providerRepairPending: pending, workspacePending: pending, upgradePending: pending },
  settings: { fetch() { throw new Error("No reservation expected") } },
}
const { default: composer } = await import("../../bench/hybrid/standalone/portable-opencode-plugin.ts")
const tools = new Map()
function setup() {
  tools.clear()
  return composer.setup({
    provider: { transform: register => register({ add() {} }) },
    aisdk: { hook() {} },
    tool: { transform: register => register({ list: () => [], add: tool => tools.set(tool.name, tool) }) },
  })
}
async function invoke(name, input, id) {
  const result = await tools.get(name).execute(input, { sessionID, messageID: "assistant", id })
  return JSON.parse(result.content)
}
// Exercise the actual private result route and admission wait against an
// existing failed receipt. A cancelled caller cannot receive even cached data.
const requestID = crypto.randomUUID()
const result = { status: "finished", nativeOutcome: "failed", requestID, inputRevision: base.revisionID }
const key = "nativeWriterJob:v1:" + requestID
const row = { job: { requestID, owner: { sessionID, turnID, operationID } }, result }
await conversation.storage.put(key, row)
let cancel = false, inspections = 0, waits = 0
const reader = await openStandaloneSessionAdmission({ ...options, nativeWriter: {
  createHost: () => ({ connect(writer) {
    // The Worker fixture covers actual proof reconstruction. Here isolate
    // admission routing, owner checks and the absence of wait side effects.
    writer.inspect = async (id, session) => {
      assert.equal(id, requestID)
      assert.equal(session, sessionID)
      inspections++
      return { status: "unverified" }
    }
  } }),
  async afterWait() {
    waits++
    if (cancel) await conversation.storage.put("state", { ...state, turns: [{ ...turn, cancellation: { requested: true } }] })
  },
} })
await reader.startup
const readResult = standaloneSessionRoutes({
  conversationID: "conversation", apiToken: "developer", toolPeer: "fixture-peer",
  waitNativeWriter: input => reader.waitNativeWriter(input),
})
const lookup = (inspect, token = "fixture-peer") => readResult(new Request("http://localhost/private/session/native-writer/result", {
  method: "POST", headers: { authorization: "Bearer " + token },
  body: JSON.stringify({ inspect, requestID, sessionID, call: { sessionID, messageID: "assistant", callID: "result" } }),
}))
assert.equal((await lookup(true, "developer")).status, 401)
assert.equal((await lookup(false)).status, 404)
assert.equal((await lookup(true)).status, 409) // Inspection cannot acquire a binding.
assert.equal(inspections, 0)
assert.deepEqual(await (await lookup()).json(), result)
globalThis.fetch = (input, init) => readResult(new Request(input, init))
const closeReaderTools = await setup()
const inspectNative = () => invoke("native_writer_inspect", { requestID }, "inspect-native")
assert.deepEqual(await inspectNative(), { status: "unverified" })
assert.equal(waits, 1)
cancel = true
const refused = await lookup()
assert.equal(refused.status, 409)
assert.deepEqual(await refused.json(), { ok: false, error: "native writer request was refused" })
await assert.rejects(inspectNative(), /refused/)
await closeReaderTools()
assert.equal(inspections, 1)
assert.equal(waits, 2)
assert.deepEqual(await conversation.storage.get(key), row)
await reader.close()
await conversation.storage.put("state", state)
let active = await openStandaloneSessionAdmission(options)
await active.startup
const activeToolOwner = call => active.activeToolOwner(call)

const route = standaloneSessionRoutes({
  conversationID: "conversation", apiToken: "developer", toolPeer: "fixture-peer", activeToolOwner,
  message: async () => { throw new Error("Unexpected admission") },
  editDecision: request => standaloneEditDecision({
    current: active.isLive, activeToolOwner,
    conversation: { transaction: (callback, current) => conversation.transaction(tx => callback({
      ...tx, async put(key, value) {
        await tx.put(key, value)
        attempts++
        if (rollback) await active.close()
      },
    }), current) },
    receipts: { async transaction(callback) {
      const value = await receipts.transaction(tx => callback({
        async get(key) {
          const row = await tx.get(key)
          return key.startsWith("workspace-tool:v1:") ? readIntent(row) : row
        },
      }))
      await afterAuthorization()
      return value
    } },
  }, request),
})
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname
  if (path.startsWith("/private/session/")) {
    const response = await route(request)
    if (loseReply && response.ok && path.endsWith("edit-decision")) {
      loseReply = false
      throw new Error("Lost decision acknowledgement")
    }
    return response
  }
  assert.ok(["/workspace-edit", "/workspace-file"].includes(path))
  return Response.json(await workspacePhase(api, path.slice(1), await request.json()))
}

const edit = text => ({ expectedRevision: base.revisionID, edits: [{ path: "README.md", text, executable: true }] })
let close = await setup()
try {
  const winner = await invoke(names.edit, edit("winner"), "winner")
  assert.equal(winner.status, "committed")
  const replay = () => invoke(names.edit, edit("retained\r\n"), "loser")
  const conflict = await replay()
  assert.equal(conflict.status, "conflict")
  const handle = { candidateRevision: conflict.candidateRevision }
  const inspect = () => invoke(names.editResult, handle, "inspect")
  const discard = () => invoke(names.discard, handle, "discard")
  const before = await rows()
  const writes = api.writeCount()
  const uppercase = "ABCD0001-1234-FFFF-0000-ABCDEF012345"
  readIntent = row => ({ ...row, result: { ...row.result, headRevision: uppercase } })
  assert.deepEqual(await inspect(), { ...conflict, headRevision: uppercase })
  readIntent = row => row
  await assert.rejects(invoke(names.discard, { candidateRevision: winner.revisionID }, "wrong"), /not confirmed/)
  for (const fields of [{ turnID: undefined }, { operationID: "other" }, { result: { status: "unknown" } }]) {
    readIntent = row => ({ ...row, ...fields })
    await assert.rejects(discard(), /not confirmed/)
  }
  readIntent = row => row
  for (const change of [
    { turns: [{ ...turn, cancellation: { requested: true } }] },
    { turns: [{ ...turn, runtimeGeneration: "replacement" }] },
    { turnID: "replacement", turns: [{ ...turn, id: "replacement" }] },
    { budgetReservation: { ...state.budgetReservation, reservationID: "replacement" } },
    { phase: "settling" },
  ]) {
    afterAuthorization = () => conversation.storage.put("state", { ...state, ...change })
    await assert.rejects(discard(), /not confirmed/)
    afterAuthorization = async () => {}
    await conversation.storage.put("state", state)
    assert.deepEqual(await inspect(), conflict)
  }
  // Hold an actual startup observation outside SQLite. After the assistant has
  // been authorized, invalidate its wake so startup closes the activation while
  // the separate Conversation handle and the adapter's host reference survive.
  await active.close()
  await conversation.storage.put("state", { ...state, phase: "admitting",
    turns: [{ ...turn, state: "dispatched", startedAt: 124 }] })
  await standaloneSessionJobs(conversation.storage).observe(0, {
    sessionID, reservationID: operationID, reservationDate: state.budgetReservation.date,
  })
  active = await openStandaloneSessionAdmission(options)
  await Promise.race([observing.promise, active.startup.then(() => assert.fail("Expected a pending observation"))])
  const retiring = active
  assert.equal(retiring.isLive(), true)
  afterAuthorization = async () => {
    await conversation.storage.put("sessionJob:turn:observe", { version: 0 })
    resume.resolve()
    await assert.rejects(retiring.startup, /Invalid standalone session job/)
  }
  await assert.rejects(discard(), /not confirmed/)
  assert.equal(retiring.isLive(), false)
  assert.equal((await retiring.message({})).status, 503)
  assert.equal((await decisions()).size, 0)
  await conversation.storage.delete("sessionJob:turn:observe")
  await conversation.storage.put("state", state)
  active = await openStandaloneSessionAdmission(options)
  assert.notEqual(active, retiring)
  await active.startup
  afterAuthorization = async () => {}
  // A stable but different generation also cannot inherit the original edit.
  await conversation.storage.put("conversationJobEpoch", 2)
  await assert.rejects(discard(), /not confirmed/)
  await conversation.storage.delete("conversationJobEpoch")
  assert.equal(attempts, 0)
  rollback = true
  await assert.rejects(discard(), /not confirmed/)
  rollback = false
  assert.equal(active.isLive(), false)
  const authorized = { ...options, authorizePodman: () => undefined }
  active = await openStandaloneSessionAdmission(authorized)
  await active.startup
  assert.equal(await openStandaloneSessionAdmission(authorized), active)
  await assert.rejects(openStandaloneSessionAdmission(options), /different host bindings/)
  await assert.rejects(openStandaloneSessionAdmission({ ...options, authorizePodman: () => undefined }), /different host bindings/)
  assert.equal(attempts, 1)
  assert.equal((await decisions()).size, 0)
  assert.deepEqual(await inspect(), conflict)
  assert.deepEqual(await rows(), before)

  loseReply = true
  await assert.rejects(discard(), /Lost decision acknowledgement/)
  const committed = await decisions()
  assert.equal(committed.size, 1)
  await close()
  await conversation.close()
  conversation = await open()
  close = await setup()
  const discarded = { ...conflict, status: "discarded" }
  for (const retry of [inspect, replay, discard]) assert.deepEqual(await retry(), discarded)
  readIntent = row => ({ ...row, inputDigest: "f".repeat(64) })
  await assert.rejects(inspect(), /not confirmed/)
  await assert.rejects(discard(), /not confirmed/)
  assert.equal(attempts, 2, "one rollback, one commit, no second disposition write")
  assert.deepEqual(await decisions(), committed)
  assert.deepEqual(await rows(), before)
  const revisionID = conflict.candidateRevision
  assert.deepEqual(await invoke(names.read, { revisionID, path: "README.md" }, "read"),
    { revisionID, path: "README.md", text: "retained\r\n", executable: true })
  assert.deepEqual(await readWorkspaceHead(api), { revisionID: winner.revisionID })
  assert.equal(api.writeCount(), writes)
} finally {
  await active.close()
  await close()
  await receipts.close()
  await conversation.close()
}
