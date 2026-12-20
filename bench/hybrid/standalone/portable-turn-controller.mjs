import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { writeSync } from "node:fs"
import { managedWorkspaceRoute } from "../../../scripts/managed-workspace-routes.ts"
import { bearerAuthorized } from "../../../src/control-auth.ts"
import { openCodeToolIdentity } from "../../../src/conversation/native-check-tools.ts"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../../../src/conversation/workspace-file-tools.ts"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"
import { MAX_WORKSPACE_REQUEST_BYTES } from "../../../src/workspace-file-limits.ts"
import { HEAD_KEY } from "../../../runtime/stow/workspace.mjs"
import { stowWorkspaceObjectAPI } from "../../../workspace-repository-import-stow.ts"
import { registeredTools } from "../harness/scoped-tool-fixture.ts"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { openStandaloneWorkspaceOwnership, resumeWorkspaceBinding } from "../../../scripts/standalone-workspace-ownership.ts"
import { bindWorkspaceLifecycle } from "../../../scripts/standalone-workspace-lifecycle.ts"
import { acquire, bind, ownerKey } from "../storage/workspace-lifetime.ts"

// Only the verifier receives this private pipe. No ledger or storage operations
// are exposed on the loopback listener.
function emit(event) {
  writeSync(1, JSON.stringify(event) + "\n")
}

function exact(value, keys) {
  assert.deepEqual(Object.keys(value).sort(), keys)
}

async function serve(store, { readiness, admissionPath, held, sqliteCut }) {
  const live = sqliteCut && await openStandaloneWorkspaceOwnership(store)
  const { generation, state } = live ? await live.readAdmission() : await acquire(store, held?.generation ?? 0)
  assert.equal(state, "active")
  const handle = token => bind(store, token, () => assert.fail("unexpected disconnect"))
  const owner = live || handle(generation)
  let turn
  const api = stowWorkspaceObjectAPI(readiness)
  const peer = randomBytes(32).toString("base64url")
  const internal = randomBytes(32).toString("base64url")
  let writes = 0, attempts = 0, reads = 0
  let admission, editCall
  const stopped = Promise.withResolvers()

  // Read both indexes through the same generation-guarded transaction.
  function intent(candidate, call) {
    return owner.ledger.transaction(async tx => {
      const index = JSON.stringify([call.operationID, call.sessionID, candidate])
      const key = await tx.get("workspace-edit-handle:v1:" + index)
      assert.ok(key?.startsWith("workspace-tool:v1:"))
      const row = await tx.get(key)
      assert.equal(row.candidateID, candidate)
      return row
    })
  }

  function dispatch(token, key, bytes, options) {
    const bound = live ? (token === generation ? live : bindWorkspaceLifecycle(store, held.fence, assert.fail)) : handle(token)
    return bound.effect(() => {
      writes++
      return api.put(key, bytes, options)
    }, turn)
  }
  const storage = {
    get(key) { reads++; return api.get(key) },
    async put(key, bytes, options) {
      attempts++
      if (!held && key === HEAD_KEY) {
        const candidate = JSON.parse(new TextDecoder().decode(bytes)).revisionID
        const pending = await intent(candidate, admission)
        assert.deepEqual(editCall, { sessionID: pending.sessionID, messageID: pending.messageID, callID: pending.callID })
        assert.equal(pending.operationID, admission.operationID)
        assert.equal(pending.result, undefined)
        if (live) assert.equal(pending.turnID, editCall.messageID)
        if (sqliteCut === "publish") await dispatch(generation, key, bytes, options)
        emit({ paused: { generation, pending, bytes: Array.from(bytes), options, writes, fence: live?.fence } })
        // The verifier retains this exact envelope independently of our death.
        await stopped.promise
        throw new Error("paused dispatch abandoned")
      }
      return dispatch(generation, key, bytes, options)
    },
  }
  if (held) {
    const { pending, bytes, options } = held
    assert.deepEqual(await intent(pending.candidateID, pending), pending)
    const head = await api.get(HEAD_KEY)
    assert.ok(head.etag)
    const published = sqliteCut === "publish"
    if (!published) assert.equal(options.ifMatch, head.etag)
    assert.equal(JSON.parse(new TextDecoder().decode(head.data)).revisionID, published ? pending.candidateID : pending.expectedRevision)
    if (live) {
      assert.notEqual(live.fence.ownerNonce, held.fence.ownerNonce)
      turn = { sessionID: pending.sessionID, operationID: pending.operationID, turnID: pending.turnID }
      await live.ledger.transaction(tx => resumeWorkspaceBinding(tx, live.fence, turn))
    } else {
      const stale = handle(held.generation)
      await assert.rejects(stale.ledger.transaction(tx => tx.get(ownerKey)), /stale generation/)
    }
    await assert.rejects(dispatch(held.generation, HEAD_KEY, Uint8Array.from(bytes), options),
      live ? { code: "STANDALONE_LEDGER_STALE_GENERATION" } : /stale generation/)
    assert.equal(writes, 0)
    assert.deepEqual(await api.get(HEAD_KEY), head)
  }

  const workspace = {
    fetch(request) {
      request.headers.set("authorization", "Bearer " + internal)
      return managedWorkspaceRoute(request, new URL(request.url).pathname, internal, () => storage)
    },
  }
  const registered = await registeredTools(createWorkspaceToolsPlugin({
    workspace, ledger: owner.ledger, readPaths: ["README.md"], writePaths: ["README.md"],
    // Bind only the validated edit, never a rejected preflight probe.
    editTurnID: live ? async (call, operationID) => {
      assert.deepEqual(call, editCall)
      const selected = { sessionID: call.sessionID, operationID, turnID: call.messageID }
      if (!turn) {
        await live.bindTurn(selected)
        turn = selected
      }
      assert.deepEqual(turn, selected)
      return turn.turnID
    } : undefined,
    async operationID(call) {
      assert.equal(call.sessionID, admission.sessionID)
      return admission.operationID
    },
  }))
  const { head, read, edit, editResult } = workspaceToolNames
  const tools = [head, read, edit, editResult].map(name => registered.get(name))
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: MAX_WORKSPACE_REQUEST_BYTES,
    async fetch(request) {
      const deny = status => new Response(null, { status })
      if (!bearerAuthorized(request.headers.get("authorization"), peer)) return deny(401)
      const url = new URL(request.url)
      const tool = tools.find(item => url.pathname === "/private/turn/" + item.name)
      if (!tool || url.search || request.method !== "POST" || request.headers.get("content-type") !== "application/json") return deny(404)
      try {
        const body = await readBoundedJsonResponse(new Response(request.body), MAX_WORKSPACE_REQUEST_BYTES, 5000)
        exact(body, ["call", "generation", "input", "operationID"])
        exact(body.call, ["callID", "messageID", "sessionID"])
        const { sessionID, messageID, callID } = body.call
        const context = { sessionID, messageID, id: callID }
        const call = openCodeToolIdentity(context)
        if (body.generation !== generation || await owner.status() !== "active") return deny(409)
        admission ??= await Bun.file(admissionPath).json()
        // The fixture admission keeps its synthetic per-session operation id.
        // A joined admission carries the Settings hold's reservation id, which
        // the verifier wrote before dispatch; the controller never reads Settings.
        const admissionOwners = ["local-fixture-only", "settings-reservation-hold"]
        if (!admissionOwners.includes(admission.owner) || sessionID !== admission.sessionID ||
          body.operationID !== admission.operationID) return deny(403)
        if (admission.owner === "local-fixture-only" && body.operationID !== "portable-operation-" + sessionID) return deny(403)
        if (held && (tool.name !== editResult || body.input.candidateRevision !== held.pending.candidateID ||
          sessionID !== held.pending.sessionID || body.operationID !== held.pending.operationID)) return deny(403)
        if (tool.name === edit) {
          if (editCall) return deny(409)
          editCall = call
        }
        try {
          const result = await tool.execute(body.input, context)
          if (held) emit({ receipt: await intent(held.pending.candidateID, admission), writes, attempts, reads, call })
          return Response.json(result)
        } finally {
          if (tool.name === edit && !attempts) editCall = undefined
        }
      } catch { return deny(400) }
    },
  })
  process.once("SIGTERM", () => stopped.resolve())
  emit({ config: { origin: server.url.origin, peer, generation, tools } })
  await stopped.promise
  await server.stop(true)
  if (held) {
    assert.equal(writes, 0)
    assert.equal(attempts, 0)
  }
}

if (import.meta.main) {
  const input = await Bun.stdin.json()
  const { root, marker, held } = input
  if (input.sqliteCut) {
    if (!held) await provisionStandaloneWorkspaceLedger(root)
    const store = await openStandaloneWorkspaceLedger(root)
    try { await serve(store, input) } finally { await store.close() }
  } else {
    const { withLockedLedger } = await import("../storage/locked-owner.mjs")
    if (!held) await withLockedLedger(root, marker)
    await withLockedLedger(root, marker, store => serve(store, input))
  }
}
