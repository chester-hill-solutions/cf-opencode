import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { HEAD_KEY, readWorkspaceFile, readWorkspaceRevision, applyWorkspaceEdits } from "../../../runtime/stow/workspace.mjs"
import { workspaceToolNames } from "../../../src/conversation/workspace-file-tools.ts"
import { openStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { stowWorkspaceObjectAPI } from "../../../workspace-repository-import-stow.ts"

import { bounded, competingLookup } from "./portable-owner-interruption.mjs"

function launch(input) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", import.meta.dir + "/portable-turn-controller.mjs"], {
    env: { HOME: input.root }, stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "inherit",
    timeout: 120000, killSignal: "SIGKILL",
  })
  const lines = createInterface({ input: Readable.fromWeb(child.stdout) })[Symbol.asyncIterator]()
  return {
    async next(name) {
      const line = await bounded(lines.next(), name)
      assert.ok(!line.done, "controller ended before " + name)
      const event = JSON.parse(line.value)
      assert.ok(event[name], "missing " + name)
      return event
    },
    async stop(signal) {
      child.kill(signal)
      const code = await bounded(child.exited, signal)
      if (signal === "SIGKILL") assert.equal(child.signalCode, signal)
      else assert.equal(code, 0)
    },
    async cleanup() {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
      await child.exited
    },
  }
}

async function refusals(config, ticket) {
  const { origin, peer, generation } = config
  const { sessionID, operationID } = ticket
  const call = { sessionID, messageID: "probe", callID: "probe" }
  const { head, read, discard } = workspaceToolNames
  async function denied(status, name = head, fields = {}, token = peer) {
    const response = await fetch(new URL("/private/turn/" + name, origin), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
      body: JSON.stringify({ call, operationID, generation, input: {}, ...fields }),
    })
    assert.equal(response.status, status)
  }
  await denied(401, head, {}, "")
  await denied(401, head, {}, "wrong")
  await denied(404, discard)
  await denied(404, "workspace-inspect")
  await denied(403, head, { operationID: "other" })
  await denied(403, head, { call: { ...call, sessionID: "other" } })
  await denied(409, head, { generation: generation - 1 })
  if (generation === 1) {
    await denied(400, read, { input: { path: "other", revisionID: crypto.randomUUID() } })
    await denied(400, workspaceToolNames.edit, { input: {
      expectedRevision: crypto.randomUUID(), edits: [{ path: "other", text: "refuse" }],
    } })
  } else await denied(403, workspaceToolNames.editResult, { input: { candidateRevision: crypto.randomUUID() } })
}

export async function lockedTurn(api, readiness, admissionPath, env, options = {}) {
  const { sqliteCut, restart } = options
  const published = sqliteCut === "publish"
  const busy = sqliteCut ? async root => {
    await assert.rejects(openStandaloneWorkspaceLedger(root), { code: "STANDALONE_LEDGER_OWNED" })
    return "busy"
  } : (await import("../storage/locked-owner.mjs")).requireBusy
  const root = await mkdtemp("/tmp/port-journal-")
  options.onRoot?.(root)
  const marker = crypto.randomUUID()
  const input = { root, marker, readiness, admissionPath, sqliteCut }
  let controller
  async function start(held) {
    controller = launch({ ...input, held })
    const { config } = await controller.next("config")
    assert.equal(config.generation, held ? 2 : 1)
    env.PORTABLE_LOCKED_TOOLS = JSON.stringify(config)
    return config
  }
  async function close() {
    await controller?.cleanup()
    await rm(root, { recursive: true, force: true })
  }
  let first
  try { first = await start() }
  catch (error) { await close(); throw error }
  async function recover(server, submitted, parent, _ticket, lookup) {
    const { paused } = await controller.next("paused")
    const { pending, bytes, options } = paused
    const candidate = pending.candidateID
    assert.equal(pending.sessionID, submitted.sessionID)
    assert.equal(pending.operationID, submitted.operationID)
    assert.equal(pending.expectedRevision, parent)
    assert.equal(JSON.parse(Buffer.from(bytes).toString()).revisionID, candidate)
    assert.equal(paused.writes, published ? 3 : 2)
    const before = await api.get(HEAD_KEY)
    if (published) assert.deepEqual(Array.from(before.data), bytes)
    else assert.equal(options.ifMatch, before.etag)
    const staged = await readWorkspaceFile(api, candidate, "README.md")
    assert.deepEqual(staged.data, new TextEncoder().encode("standalone seeded base\nedited by standalone OpenCode\n"))
    assert.equal(staged.mode, 0o644)
    server.kill("SIGKILL")
    await server.exited
    assert.equal(server.signalCode, "SIGKILL")
    // The controller still owns the directory after losing its caller.
    const originalBusy = await busy(root, marker)
    await controller.stop("SIGKILL")
    if (sqliteCut) {
      input.readiness = await restart()
      api = stowWorkspaceObjectAPI(input.readiness)
      assert.deepEqual(await api.get(HEAD_KEY), before)
    }
    const second = await start(paused)
    const successorBusy = await busy(root, marker)
    await refusals(second, submitted)
    assert.deepEqual(await api.get(HEAD_KEY), before)
    const headUnchangedAfterRefusals = true

    let receipt
    if (published) {
      const later = await applyWorkspaceEdits(api, candidate, [{ path: "README.md", data: "later\n" }])
      assert.equal(later.status, "committed")
      const head = await api.get(HEAD_KEY)
      receipt = await bounded(lookup(candidate), "published receipt")
      assert.deepEqual(receipt, { status: "committed", parentRevision: parent, revisionID: candidate })
      assert.deepEqual(await api.get(HEAD_KEY), head)
    } else receipt = await competingLookup(api, parent, candidate, lookup)
    const recovered = await readWorkspaceRevision(api, candidate)
    assert.equal(recovered.parentRevision, parent)
    assert.deepEqual(recovered.files, [staged])
    const result = await controller.next("receipt")
    assert.equal(result.call.sessionID, submitted.sessionID)
    assert.notEqual(result.call.messageID, pending.messageID)
    assert.deepEqual(result.receipt, { ...pending, result: receipt })
    assert.ok(result.reads > 0)
    assert.equal(result.attempts, 0)
    assert.equal(result.writes, 0)
    await controller.stop("SIGTERM")
    if (sqliteCut) console.error("OpenCode SQLite Stow-first recovery:", sqliteCut, receipt.status, "exact candidate, zero recovery PUTs")
    return { scope: sqliteCut ? "SQLite, explicit OpenCode lookup, restarted managed Stow" : "Linux locked PGlite, explicit OpenCode lookup, managed Stow", originalBusy, successorBusy,
      generation: first.generation, successor: second.generation, controllerSignal: "SIGKILL", openCodeSignal: server.signalCode,
      staleDispatchRejected: true, headUnchangedAfterRefusals, stagedWrites: paused.writes,
      recoveryReads: result.reads, recoveryPUTs: result.writes, receipt }
  }
  return { close, recover, beforePrompt: ticket => refusals(first, ticket) }
}
