import { expect, test } from "bun:test"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "./workspace-tools"
import { durableLedger, registeredTools } from "./scoped-tool-fixture"

const baseRevision = "10000000-0000-4000-8000-000000000000"

function getTool(tools: Awaited<ReturnType<typeof registeredTools>>) {
  const tool = tools.get(workspaceToolNames.edit)
  if (!tool) throw new Error("workspace edit tool was not registered")
  return tool
}

test("reconciles a lost edit acknowledgement after inspection is unavailable without repeating the effect", async () => {
  let head = baseRevision
  let candidate = ""
  let editCalls = 0
  let inspectCalls = 0
  let ackLost = false
  const workspace = {
    async fetch(request: Request): Promise<Response> {
      const operation = new URL(request.url).pathname.slice(1)
      const payload = await request.json() as Record<string, unknown>
      if (operation === "workspace-edit") {
        editCalls++
        candidate = String(payload.candidate)
        head = candidate
        ackLost = true
        return new Response("acknowledgement lost", { status: 503 })
      }
      if (operation === "workspace-inspect") {
        inspectCalls++
        if (inspectCalls === 1) return new Response("inspection unavailable", { status: 503 })
        return Response.json({ observed: {
          status: "committed", revisionID: payload.revisionID,
          parentRevision: payload.parentRevision, headRevision: head, writes: 0,
        } })
      }
      throw new Error(`unexpected workspace request ${operation}`)
    },
  }
  const ledger = durableLedger()
  const options = { workspace, ledger, operationID: async () => "reservation-fixed" }
  const call = { sessionID: "ses-fixed", messageID: "msg-fixed", id: "call-fixed" }
  const input = {
    expectedRevision: baseRevision,
    edits: [{ path: "src/index.ts", text: "repaired bytes" }],
  }

  const firstTools = await registeredTools(createWorkspaceToolsPlugin(options))
  const first = JSON.parse((await getTool(firstTools).execute(input, call)).content)
  expect(first).toMatchObject({ status: "unknown", parentRevision: baseRevision })
  expect(ackLost).toBe(true)
  expect(editCalls).toBe(1)
  expect(inspectCalls).toBe(1)

  // A replacement host reuses durable intent but performs read-only inspection.
  const restartedTools = await registeredTools(createWorkspaceToolsPlugin(options))
  const recovered = JSON.parse((await getTool(restartedTools).execute(input, call)).content)
  expect(recovered).toEqual({ status: "committed", revisionID: candidate, parentRevision: baseRevision })
  expect(inspectCalls).toBe(2)
  expect(editCalls).toBe(1)

  const replayed = JSON.parse((await getTool(restartedTools).execute(input, call)).content)
  expect(replayed).toEqual(recovered)
  const discard = restartedTools.get(workspaceToolNames.discard)
  if (!discard) throw new Error("Missing discard tool")
  await expect(discard.execute({ candidateRevision: candidate }, call)).rejects.toThrow("confirmed conflict")
  expect(editCalls).toBe(1)
  await expect(getTool(restartedTools).execute({
    expectedRevision: baseRevision,
    edits: [{ path: "src/index.ts", text: "changed input" }],
  }, call)).rejects.toThrow("identity was reused with different input")
  expect(editCalls).toBe(1)
})

test("caches a proven conflict only from a zero-write inspection receipt", async () => {
  let head = baseRevision
  let candidate = ""
  let editCalls = 0
  let inspectCalls = 0
  const workspace = {
    async fetch(request: Request): Promise<Response> {
      const operation = new URL(request.url).pathname.slice(1)
      const payload = await request.json() as Record<string, unknown>
      if (operation === "workspace-edit") {
        editCalls++
        candidate = String(payload.candidate)
        head = "20000000-0000-4000-8000-000000000000"
        return new Response("lost response", { status: 503 })
      }
      if (operation === "workspace-inspect") {
        inspectCalls++
        if (inspectCalls === 1) return new Response("inspection unavailable", { status: 503 })
        return Response.json({ observed: {
          status: "conflict", candidateRevision: payload.revisionID,
          parentRevision: payload.parentRevision,
          headRevision: inspectCalls === 2 ? "unknown" : head,
          writes: inspectCalls === 3 ? 1 : 0,
        } })
      }
      throw new Error(`unexpected workspace request ${operation}`)
    },
  }
  const options = { workspace, ledger: durableLedger(), operationID: async () => "reservation-conflict" }
  const call = { sessionID: "ses-conflict", messageID: "msg-conflict", id: "call-conflict" }
  const input = { expectedRevision: baseRevision, edits: [{ path: "src/index.ts", text: "losing candidate" }] }
  const tools = await registeredTools(createWorkspaceToolsPlugin(options))
  const first = JSON.parse((await getTool(tools).execute(input, call)).content)
  expect(first.status).toBe("unknown")

  const discard = tools.get(workspaceToolNames.discard)
  if (!discard) throw new Error("Missing discard tool")
  await expect(discard.execute({ candidateRevision: candidate }, call)).rejects.toThrow("confirmed conflict")
  const unproven = JSON.parse((await getTool(tools).execute(input, call)).content)
  expect(unproven).toMatchObject({ status: "unknown", candidateRevision: candidate, parentRevision: baseRevision })
  expect(inspectCalls).toBe(2)

  const writeClaim = JSON.parse((await getTool(tools).execute(input, call)).content)
  expect(writeClaim.status).toBe("unknown")
  expect(inspectCalls).toBe(3)

  const conflict = JSON.parse((await getTool(tools).execute(input, call)).content)
  expect(conflict).toEqual({ status: "conflict", candidateRevision: candidate, parentRevision: baseRevision, headRevision: head })
  expect(inspectCalls).toBe(4)
  expect(editCalls).toBe(1)

  const cached = JSON.parse((await getTool(tools).execute(input, call)).content)
  expect(cached).toEqual(conflict)
  expect(inspectCalls).toBe(4)
  expect(editCalls).toBe(1)
})

test.each(["conflict", "queued", "unknown"])("discard wins over a delayed %s inspection across host replacement", async delayedStatus => {
  const calls: string[] = []
  const newer = "20000000-0000-4000-8000-000000000000"
  let released = false
  const pending = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let operation = "reservation-owner"
  const options = { ledger: durableLedger(), operationID: async () => operation, workspace: {
    async fetch(request: Request) {
      const name = new URL(request.url).pathname.slice(1)
      const payload = await request.json() as Record<string, unknown>
      calls.push(name)
      const inspecting = name === "workspace-inspect"
      if (calls.length === 3) {
        started.resolve()
        await pending.promise
        if (delayedStatus === "unknown") throw new Error("Inspection unavailable")
        if (delayedStatus === "queued") return Response.json({ observed: {
          status: "queued", parentRevision: baseRevision, headRevision: baseRevision, candidateRevision: payload.revisionID, writes: 0,
        } })
      }
      return Response.json({ observed: { status: released ? "conflict" : "queued",
        parentRevision: baseRevision, headRevision: released ? newer : baseRevision,
        candidateRevision: inspecting ? payload.revisionID : payload.candidate, ...(inspecting ? { writes: 0 } : {}),
      } })
    },
  } }
  const first = await registeredTools(createWorkspaceToolsPlugin(options))
  const context = { sessionID: "session-owner", messageID: "first", id: "create" }
  const input = { expectedRevision: baseRevision, edits: [{ path: "src/index.ts", text: "second writer" }] }
  const queued = JSON.parse((await getTool(first).execute(input, context)).content)
  expect(queued.status).toBe("queued")
  const restarted = await registeredTools(createWorkspaceToolsPlugin(options))
  const observer = restarted.get(workspaceToolNames.editResult)
  if (!observer) throw new Error("workspace edit result tool was not registered")
  const discard = restarted.get(workspaceToolNames.discard)
  if (!discard) throw new Error("Missing discard tool")
  const handle = { candidateRevision: queued.candidateRevision }
  await expect(discard.execute(handle, context)).rejects.toThrow("confirmed conflict")
  const later = { ...context, messageID: "later", id: "observe" }
  await expect(observer.execute(handle, { ...later, sessionID: "different-session" })).rejects.toThrow("No edit receipt")
  operation = "different-operation"
  await expect(observer.execute(handle, later)).rejects.toThrow("No edit receipt")
  operation = "reservation-owner"
  expect(JSON.parse((await observer.execute(handle, later)).content)).toEqual(queued)
  released = true
  const delayed = observer.execute(handle, later)
  await started.promise
  const result = JSON.parse((await observer.execute(handle, later)).content)
  expect(result).toEqual({ ...queued, status: "conflict", headRevision: newer })
  expect(JSON.parse((await getTool(restarted).execute(input, context)).content)).toEqual(result)
  await expect(discard.execute(handle, { ...later, sessionID: "different-session" })).rejects.toThrow("No edit receipt")
  operation = "different-operation"
  await expect(discard.execute(handle, later)).rejects.toThrow("No edit receipt")
  operation = "reservation-owner"
  const discarded = { ...result, status: "discarded" }
  expect(JSON.parse((await discard.execute(handle, later)).content)).toEqual(discarded)
  pending.resolve()
  expect(JSON.parse((await delayed).content)).toEqual(discarded)
  expect(JSON.parse((await discard.execute(handle, later)).content)).toEqual(discarded)
  expect(JSON.parse((await getTool(first).execute(input, context)).content)).toEqual(discarded)
  expect(calls).toEqual(["workspace-edit", "workspace-inspect", "workspace-inspect", "workspace-inspect"])
})

test.each(["cancelled", "replacement", "new operation"])("discard refuses %s while waiting for the ledger", async scenario => {
  const ledger = durableLedger()
  let operation = "original"
  let turn = "first"
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const tools = await registeredTools(createWorkspaceToolsPlugin({
    ledger, operationID: async () => operation,
    ...(scenario === "new operation" ? {} : { editTurnID: async () => {
      if (turn === "cancelled") throw new Error("Owner cancelled")
      return turn
    } }),
    workspace: { async fetch(request) {
      const { candidate } = await request.json() as { candidate: string }
      return Response.json({ status: "conflict", candidateRevision: candidate, parentRevision: baseRevision,
        headRevision: "20000000-0000-4000-8000-000000000000" })
    } },
  }))
  const call = { sessionID: "session", messageID: "message", id: "edit" }
  const input = { expectedRevision: baseRevision, edits: [{ path: "src/index.ts", text: "keep" }] }
  const conflict = JSON.parse((await getTool(tools).execute(input, call)).content)
  expect(conflict.status).toBe("conflict")
  const discard = tools.get(workspaceToolNames.discard)
  if (!discard) throw new Error("Missing discard tool")
  const transaction = ledger.transaction
  ledger.transaction = async callback => {
    started.resolve()
    await resume.promise
    return transaction(callback)
  }
  const pending = discard.execute({ candidateRevision: conflict.candidateRevision }, { ...call, id: "discard" })
  await started.promise
  if (scenario === "new operation") operation = "successor"
  else turn = scenario
  resume.resolve()
  await expect(pending).rejects.toThrow(/changed|cancelled/)
  operation = "original"
  turn = "first"
  expect(JSON.parse((await getTool(tools).execute(input, call)).content)).toEqual(conflict)
})
