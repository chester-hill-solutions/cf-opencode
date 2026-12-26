import { scopedProgram } from "../runtime/opencode/scoped-program"
import { requestWorkspaceEdit, ledgerWorkspaceFiles, expectedLedgerFiles } from "../bench/hybrid/harness/workspace-fixture"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { workspacePhase } from "../bench/hybrid/storage/workspace-api.mjs"
import { createWorkspace, readWorkspaceHead, readWorkspaceRevision, type WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import type { ScopedTool } from "../src/conversation/native-check-tools"
import { dispatchedWorkspaceTools, workspaceToolNames, WORKSPACE_TEST_GRANT } from "../bench/hybrid/harness/workspace-tools"
import { ConversationStore } from "../src/state"
import { workspaceObjects } from "./helpers/hybrid-object-store"

type Loss = "before write" | "after commit"
const sessionID = "ses_light"
const edit = (expectedRevision: string, path: string) => ({ expectedRevision, edits: [{ path, text: "edited" }] })

function workspace(api: WorkspaceObjectAPI, actions: string[], lose?: Loss, loseAt = 2) {
  return { async fetch(request: Request) {
    const operation = new URL(request.url).pathname.slice(1)
    const input = await request.json<Record<string, unknown>>()
    actions.push(operation)
    if (operation === "workspace-inspect") {
      if (lose) throw new Error("Immediate inspection unavailable")
      let writes = 0
      const counted = { ...api, writeCount: () => writes, async put() { writes++; throw new Error("Inspection attempted a write") } }
      return Response.json(await workspacePhase(counted, operation, input))
    }
    if (operation === "workspace-head" || operation === "workspace-file") return Response.json(await workspacePhase(api, operation, input))
    if (operation !== "workspace-edit") throw new Error("Unexpected operation")
    const interrupt = actions.length === loseAt ? lose : undefined
    if (interrupt === "before write") throw new Error("Edit never reached Stow")
    const result = await workspacePhase(api, operation, input)
    if (interrupt === "after commit") throw new Error("Lost edit acknowledgement")
    return Response.json(result)
  } }
}

function runningTurn(reservationID: string) {
  return {
    id: "turn_" + reservationID, sessionID, reservationID, state: "running" as const,
    delivery: "queue" as const, acceptedAt: Date.now(), digest: "a".repeat(64),
  }
}

function history(operationID: string, assistant = "msg_1") {
  return [{ type: "user", id: "msg_" + operationID }, { type: "assistant", id: assistant }]
}

async function registry(stub: DurableObjectStub, target: ReturnType<typeof workspace>,
  messages: ReturnType<typeof history>, hooks: { paths?: readonly string[]; onClaim?: () => Promise<void>; beforeLedger?: () => Promise<void> } = {}) {
  const paths = hooks.paths ?? ["a.txt", "b.txt"]
  const plugin = dispatchedWorkspaceTools({
    workspace: target, readPaths: paths, writePaths: paths,
    ledger: { transaction: async callback => {
      await hooks.beforeLedger?.()
      const value = await runInDurableObject(stub, (_, ctx) => ctx.storage.transaction(callback))
      await hooks.onClaim?.()
      hooks.onClaim = undefined
      return value
    } },
    store: { get: () => runInDurableObject(stub, (_, ctx) => new ConversationStore(ctx.storage).get()) },
  })
  const tools = new Map<string, ScopedTool>()
  await plugin.setup({ session: { context: async () => messages }, tool: { async transform(add) { add({ add(tool) { tools.set(tool.name, tool) } }) } } })
  return tools
}

async function register(...args: Parameters<typeof registry>) {
  const tools = await registry(...args)
  return async (name: string, id: string, input: unknown) => {
    const tool = tools.get(name)
    if (!tool) throw new Error("Missing workspace tool")
    const result = await tool.execute(input, { sessionID, messageID: "msg_1", id })
    return JSON.parse(result.content) as Record<string, unknown>
  }
}

type Intent = { callID: string; operationID: string; sessionID: string; candidateID: string; expectedRevision: string; result?: unknown }

async function receipts(storage: DurableObjectStorage) {
  const rows = await storage.list<Intent>({ prefix: "workspace-tool:v1:" })
  const [first, second] = [...rows.values()].sort((a, b) => a.callID.localeCompare(b.callID))
  if (rows.size !== 2 || !first || !second) throw new Error("Expected exactly two durable edit intents")
  return { first, second }
}

it.each(["before write", "after commit"] as const)("recovers separate edit receipts after loss %s without repeating either effect", async loss => {
  const id = crypto.randomUUID(), origin = crypto.randomUUID(), operationID = crypto.randomUUID()
  const stub = env.CONVERSATION.getByName(id)
  const api = workspaceObjects(`light-test/${id}/`)
  const actions: string[] = []
  expect(await createWorkspace(api, [], origin)).toMatchObject({ status: "committed" })
  await runInDurableObject(stub, async (_, { storage }) => {
    await new ConversationStore(storage).patch({ sessionID, turnID: "turn_" + operationID, turns: [runningTurn(operationID)], phase: "running",
      budgetReservation: { reservationID: operationID, dispatched: true } })
  })
  {
    const invoke = await register(stub, workspace(api, actions, loss), history(operationID))
    const first = await invoke(workspaceToolNames.edit, "call_1", edit(origin, "a.txt"))
    if (first.status !== "committed" || typeof first.revisionID !== "string") throw new Error("First edit failed")
    const second = await invoke(workspaceToolNames.edit, "call_2", edit(first.revisionID, "b.txt"))
    expect(second).toMatchObject({ status: "unknown", parentRevision: first.revisionID })
  }
  await evictDurableObject(stub)
  // No interpreter locals survive this boundary. Read the persisted receipts to locate both effects.
  const readReceipts = () => runInDurableObject(stub, (_, ctx) => receipts(ctx.storage))
  const { first, second } = await readReceipts()
  expect(first).toMatchObject({ operationID, sessionID, expectedRevision: origin,
    result: { status: "committed", revisionID: first.candidateID, parentRevision: origin } })
  expect(second).toMatchObject({ operationID, sessionID, expectedRevision: first.candidateID })
  expect(second.result).toBeUndefined()
  const invoke = await register(stub, workspace(api, actions), history(operationID))
  expect(await invoke(workspaceToolNames.edit, "call_1", edit(origin, "a.txt"))).toEqual(first.result)
  await expect(invoke(workspaceToolNames.edit, "call_2", edit(first.candidateID, "a.txt"))).rejects.toThrow("different input")
  const query = { candidateRevision: second.candidateID }
  // A retained hold still permits inspection after cancellation, even without history.
  const inspect = await register(stub, workspace(api, actions), [])
  const cancelled = await runInDurableObject(stub, (_, ctx) =>
    new ConversationStore(ctx.storage).transitionTurn("turn_" + operationID, {
      cancellation: { requested: true, observedStop: false, settled: false },
    }))
  expect(cancelled?.cancellation?.requested).toBe(true)
  const observed = await inspect(workspaceToolNames.editResult, "lookup", query)
  const committed = loss === "after commit"
  const expected = committed ? { status: "committed", revisionID: second.candidateID, parentRevision: first.candidateID }
    : { status: "unknown", candidateRevision: second.candidateID, parentRevision: first.candidateID, headRevision: first.candidateID }
  expect(observed).toEqual(expected)
  expect((await readReceipts()).second.result).toEqual(committed ? expected : undefined)
  const head = (await readWorkspaceHead(api)).revisionID
  expect(head).toBe(committed ? second.candidateID : first.candidateID)
  const revision = await readWorkspaceRevision(api, head)
  expect(revision.files.map(file => file.path)).toEqual(committed ? ["a.txt", "b.txt"] : ["a.txt"])
  await runInDurableObject(stub, async (_, ctx) => {
    await new ConversationStore(ctx.storage).patch({ budgetReservation: { reservationID: crypto.randomUUID(), dispatched: true } })
  })
  await expect(invoke(workspaceToolNames.editResult, "other", query)).rejects.toThrow("No edit receipt")
  expect(actions).toEqual(["workspace-edit", "workspace-edit", "workspace-inspect", "workspace-inspect"])
})

// Inject a suspended tool callback, not a model call or an upstream permission reply.
const wrongPrompt = "Workspace edit does not belong to the dispatched prompt"
const revoked = "Workspace edit no longer authorized"
const callbacks = [
  ["authorized", null], ["cancelled", revoked], ["successor", wrongPrompt],
  ["during claim", revoked], ["rebound turn", "Workspace edit turn changed"],
  ["missing prompt", wrongPrompt], ["wrong prompt", wrongPrompt], ["terminal", wrongPrompt],
] as const

function callbackHistory(id: string, scenario: typeof callbacks[number][0]) {
  const messages = history(id)
  if (scenario === "missing prompt") messages.shift()
  if (scenario === "wrong prompt") messages.splice(0, 1, { type: "user", id: "msg_foreign" })
  if (scenario === "terminal") messages.push({ type: "idle", id: "idle" })
  return messages
}

it.each(callbacks)("scoped edit callback: %s", async (scenario, refusal) => {
  const id = crypto.randomUUID(), origin = crypto.randomUUID()
  const stub = env.CONVERSATION.getByName(id)
  const api = workspaceObjects(`light-test/${id}/`)
  const actions: string[] = []
  expect(await createWorkspace(api, [], origin)).toMatchObject({ status: "committed" })
  const first = runningTurn(id)
  const hold = { reservationID: id, dispatched: true }
  const patch = (changes: Parameters<ConversationStore["patch"]>[0]) =>
    runInDurableObject(stub, (_, ctx) => new ConversationStore(ctx.storage).patch(changes))
  await patch({ sessionID, phase: "running", turnID: first.id, turns: [first], budgetReservation: hold })
  const cancelled = { ...first, cancellation: { requested: true, observedStop: false, settled: false } }
  const cancel = async () => { await patch({ turns: [cancelled] }) }
  const messages = callbackHistory(id, scenario)
  // The real transaction has committed but its caller has not received the claim.
  const rebound = { ...first, id: "turn_rebound" }
  const afterClaim = async () => {
    if (scenario === "during claim") await cancel()
    if (scenario === "rebound turn") await patch({ turnID: rebound.id, turns: [rebound] })
  }
  const invoke = await register(stub, workspace(api, actions), messages, { onClaim: afterClaim })
  const delayed = () => invoke(workspaceToolNames.edit, "call_A", edit(origin, "a.txt"))
  if (scenario === "cancelled") await cancel()
  const next = runningTurn(crypto.randomUUID())
  if (scenario === "successor") {
    messages.push(...history(next.reservationID, "msg_2"))
    await patch({ turnID: next.id, turns: [{ ...first, state: "cancelled" }, next],
      budgetReservation: { reservationID: next.reservationID, dispatched: true } })
  }
  if (refusal) await expect(delayed()).rejects.toThrow(refusal)
  else await expect(delayed()).resolves.toMatchObject({ status: "committed" })
  const snapshot = await runInDurableObject(stub, async (_, ctx) => ({
    state: await new ConversationStore(ctx.storage).get(),
    intents: [...(await ctx.storage.list<Intent>({ prefix: "workspace-tool:v1:" })).values()],
  }))
  const head = (await readWorkspaceHead(api)).revisionID
  const active = scenario === "successor" ? next : scenario === "rebound turn" ? rebound : first
  expect(snapshot.state.turnID).toBe(active.id)
  expect(snapshot.state.budgetReservation).toEqual({ ...hold, reservationID: active.reservationID })
  if (scenario === "authorized") {
    expect(head).not.toBe(origin)
    expect(actions).toEqual(["workspace-edit"])
    expect(snapshot.intents).toMatchObject([{ operationID: id, candidateID: head }])
  } else {
    expect(actions).toEqual([])
    expect(head).toBe(origin)
    if (["during claim", "rebound turn"].includes(scenario)) {
      expect(snapshot.intents).toMatchObject([{ operationID: id, callID: "call_A" }])
      expect(snapshot.intents[0]?.result).toBeUndefined()
    } else expect(snapshot.intents).toEqual([])
  }
})

it.each(["cancel", "replace", "retain"])("checks the live owner inside conflict discard: %s", async scenario => {
  const id = crypto.randomUUID(), origin = crypto.randomUUID()
  const stub = env.CONVERSATION.getByName(id)
  const api = workspaceObjects(`light-test/${id}/`)
  const actions: string[] = []
  await createWorkspace(api, [], origin)
  const first = runningTurn(id)
  const dispatch = (turn: typeof first) => runInDurableObject(stub, (_, ctx) =>
    new ConversationStore(ctx.storage).patch({ sessionID, phase: "running", turnID: turn.id, turns: [turn],
      budgetReservation: { reservationID: id, dispatched: true } }))
  await dispatch(first)
  const target = workspace(api, actions)
  const invoke = await register(stub, target, history(id))
  const winner = await invoke(workspaceToolNames.edit, "winner", edit(origin, "a.txt"))
  const conflict = await invoke(workspaceToolNames.edit, "loser", edit(origin, "b.txt"))
  if (conflict.status !== "conflict" || typeof conflict.candidateRevision !== "string") throw new Error("Expected conflict")
  const handle = { candidateRevision: conflict.candidateRevision }
  const original = await readWorkspaceRevision(api, handle.candidateRevision)
  const discard = await register(stub, target, history(id), { async beforeLedger() {
    if (scenario === "replace") await dispatch({ ...first, id: "replacement" })
    if (scenario === "cancel") {
      const cancelled = { ...first, cancellation: { requested: true, observedStop: false, settled: false } }
      await dispatch(cancelled)
    }
  } })
  const pending = discard(workspaceToolNames.discard, "discard", handle)
  const expected = scenario === "retain" ? { ...conflict, status: "discarded" } : conflict
  if (scenario === "retain") expect(await pending).toEqual(expected)
  else await expect(pending).rejects.toThrow(scenario === "cancel" ? revoked : "Workspace edit turn changed")
  expect(await invoke(workspaceToolNames.editResult, "observe", handle)).toEqual(expected)
  expect(await readWorkspaceRevision(api, handle.candidateRevision)).toEqual(original)
  expect(await readWorkspaceHead(api)).toEqual({ revisionID: winner.revisionID })
  expect(actions).toEqual(["workspace-edit", "workspace-edit"])
})

it("Code Mode ledger edit survives a lost commit reply and refuses changed and successor callbacks", async () => {
  const operation = crypto.randomUUID()
  const stub = env.CONVERSATION.getByName(operation)
  const api = workspaceObjects(`ledger/${operation}/`)
  const origin = crypto.randomUUID()
  expect(await createWorkspace(api, ledgerWorkspaceFiles().map(({ path, data }) => ({ path, data: new TextEncoder().encode(data) })), origin)).toMatchObject({ status: "committed" })
  const actions: string[] = []
  const messages = history(operation)
  const first = runningTurn(operation)
  const patch = (changes: Parameters<ConversationStore["patch"]>[0]) =>
    runInDurableObject(stub, (_, ctx) => new ConversationStore(ctx.storage).patch(changes))
  await patch({ sessionID, phase: "running", turnID: first.id, turns: [first],
    budgetReservation: { reservationID: operation, dispatched: true } })
  const grant = { paths: WORKSPACE_TEST_GRANT }
  const tools = await registry(stub, workspace(api, actions, "after commit", 3), messages, grant)
  const result = await scopedProgram(requestWorkspaceEdit + "return receipt", tools, { sessionID, messageID: "msg_1" })
  expect(result.value).toMatchObject({ status: "unknown", parentRevision: origin })
  const issued = result.calls.at(-1)
  if (issued?.name !== workspaceToolNames.edit) throw new Error("Missing interpreter edit")
  await evictDurableObject(stub)
  const retry = (await registry(stub, workspace(api, actions), messages, grant)).get(issued.name)
  if (!retry) throw new Error("Missing edit handler")
  const { revisionID } = await readWorkspaceHead(api)
  const response = await retry.execute(issued.input, issued.context)
  expect(JSON.parse(response.content)).toEqual({ status: "committed", parentRevision: origin, revisionID })
  await expect(retry.execute(edit(origin, "src/index.ts"), issued.context)).rejects.toThrow("different input")
  const saved = await readWorkspaceRevision(api, revisionID)
  expect(Object.fromEntries(saved.files.map(file => [file.path, new TextDecoder().decode(file.data)]))).toEqual(expectedLedgerFiles())
  const next = runningTurn(crypto.randomUUID())
  messages.push(...history(next.reservationID, "msg_2"))
  await patch({ turnID: next.id, turns: [{ ...first, state: "completed" }, next],
    budgetReservation: { reservationID: next.reservationID, dispatched: true } })
  await expect(retry.execute(issued.input, issued.context)).rejects.toThrow("dispatched prompt")
  expect(actions).toEqual(["workspace-head", "workspace-file", "workspace-edit", "workspace-inspect", "workspace-inspect"])
  await runInDurableObject(stub, async (_, { storage }) => {
    expect([...(await storage.list<Intent>({ prefix: "workspace-tool:v1:" })).values()]).toMatchObject([
      { operationID: operation, callID: issued.context.id, candidateID: revisionID, result: { status: "committed" } },
    ])
    expect(await new ConversationStore(storage).get()).toMatchObject({ turnID: next.id, budgetReservation: { reservationID: next.reservationID } })
  })
})
