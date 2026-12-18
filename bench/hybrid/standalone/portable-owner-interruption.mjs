// Hold the actual managed-route HEAD dispatch across death of its OpenCode caller.
// This is a fixture generation fence, not a production admission mechanism.
import assert from "node:assert/strict"
import { openStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { applyWorkspaceEdits, HEAD_KEY, readWorkspaceFile } from "../../../runtime/stow/workspace.mjs"
import { acquire, bind } from "../storage/workspace-lifetime.ts"

export async function bounded(task, phase) {
  let timer
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Interrupted turn timed out: " + phase)), 30000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

// Independent edit, outside the recovery route's PUT counter.
export async function competingLookup(api, parent, candidate, lookup) {
  const later = await applyWorkspaceEdits(api, parent, [{ path: "README.md", data: "later\n" }])
  assert.equal(later.status, "committed")
  const head = await api.get(HEAD_KEY)
  const conflict = { status: "conflict", parentRevision: parent, candidateRevision: candidate, headRevision: later.revisionID }
  assert.deepEqual(await bounded(lookup(candidate), "receipt lookup"), conflict)
  assert.deepEqual(await api.get(HEAD_KEY), head)
  return conflict
}

export async function pausePublication(api, directory) {
  const store = await openStandaloneWorkspaceLedger(directory)
  const { generation } = await acquire(store, 0)
  const old = bind(store, generation, () => assert.fail("stale disconnect"))
  const paused = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const settled = Promise.withResolvers()
  let writes = 0
  let attempts = 0
  let recoveryReads = 0
  let recovering = false
  const route = {
    get(key) {
      if (recovering) recoveryReads++
      return api.get(key)
    },
    async put(key, bytes, options) {
      if (recovering) attempts++
      const held = key === HEAD_KEY && !recovering
      if (held) {
        paused.resolve({ bytes, options })
        await resume.promise
      }
      try {
        await old.effect(() => {
          writes++
          return api.put(key, bytes, options)
        })
      } catch (error) {
        if (held) settled.resolve(error)
        throw error
      }
      if (held) settled.resolve(new Error("stale dispatch succeeded"))
    },
  }
  async function pending() {
    const rows = await store.transaction(tx => tx.list({ prefix: "workspace-tool:v1:" }))
    assert.equal(rows.size, 1)
    return [...rows.values()][0]
  }
  async function recover(server, { sessionID, operationID }, parent, ticket, lookup) {
    const { bytes, options } = await bounded(paused.promise, "waiting for HEAD")
    const candidate = JSON.parse(new TextDecoder().decode(bytes)).revisionID
    const before = await api.get(HEAD_KEY)
    assert.ok(before.etag)
    assert.equal(options.ifMatch, before.etag)
    const intent = await pending()
    const { toolCalls } = await ticket(sessionID, operationID)
    assert.equal(toolCalls.length, 3)
    assert.equal(intent.operationID, operationID)
    assert.equal(intent.sessionID, sessionID)
    assert.equal(intent.messageID, toolCalls[2].messageID)
    assert.equal(intent.callID, toolCalls[2].callID)
    assert.equal(intent.expectedRevision, parent)
    assert.equal(intent.candidateID, candidate)
    assert.equal(intent.result, undefined)
    const staged = await readWorkspaceFile(api, candidate, "README.md")
    assert.equal(new TextDecoder().decode(staged.data), "standalone seeded base\nedited by standalone OpenCode\n")
    const stagedWrites = writes
    assert.equal(stagedWrites, 2)
    server.kill("SIGKILL")
    await server.exited
    assert.equal(server.signalCode, "SIGKILL")
    recovering = true
    const successor = await acquire(store, generation)
    assert.equal(successor.generation, generation + 1)
    assert.deepEqual(await pending(), intent)
    resume.resolve()
    assert.match((await bounded(settled.promise, "old dispatch")).message, /stale generation/)
    assert.equal(writes, stagedWrites)
    assert.deepEqual(await api.get(HEAD_KEY), before)

    const conflict = await competingLookup(api, parent, candidate, lookup)
    assert.deepEqual(await pending(), { ...intent, result: conflict })
    assert.ok(recoveryReads > 0)
    assert.equal(attempts, 0)
    assert.equal(writes, stagedWrites)
    return { scope: "isolated OpenCode, SQLite, managed Stow", signal: server.signalCode,
      generation, successor: successor.generation, staleDispatchRejected: true, stagedWrites,
      recoveryReads, recoveryPUTs: attempts, receipt: conflict }
  }
  return { route, recover, async close() {
    await store.close()
    resume.resolve()
  } }
}
