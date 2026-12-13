import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { workspacePhase } from "../bench/hybrid/storage/workspace-api.mjs"
import { createWorkspace, readWorkspaceHead, readWorkspaceRevision, type WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import type { ScopedTool } from "../src/conversation/native-check-tools"
import { createWorkspaceToolsPlugin, dispatchedWorkspaceOperation, workspaceToolNames } from "../src/conversation/workspace-file-tools"
import { ConversationStore } from "../src/state"
import { workspaceObjects } from "./helpers/hybrid-object-store"

type Loss = "before write" | "after commit"
const sessionID = "ses_light"
const edit = (expectedRevision: string, path: string) => ({ expectedRevision, edits: [{ path, text: "edited" }] })

function workspace(api: WorkspaceObjectAPI, actions: string[], lose?: Loss) {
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
    if (operation !== "workspace-edit") throw new Error("Unexpected operation")
    const interrupt = actions.length === 2 ? lose : undefined
    if (interrupt === "before write") throw new Error("Edit never reached Stow")
    const result = await workspacePhase(api, operation, input)
    if (interrupt === "after commit") throw new Error("Lost edit acknowledgement")
    return Response.json(result)
  } }
}

async function register(stub: DurableObjectStub, target: ReturnType<typeof workspace>) {
  const paths = ["a.txt", "b.txt"]
  const plugin = createWorkspaceToolsPlugin({
    workspace: target, readPaths: paths, writePaths: paths,
    ledger: { transaction: callback => runInDurableObject(stub, (_, ctx) => ctx.storage.transaction(callback)) },
    operationID: call => runInDurableObject(stub, async (_, ctx) =>
      dispatchedWorkspaceOperation(await new ConversationStore(ctx.storage).get(), call)),
  })
  const tools = new Map<string, ScopedTool>()
  await plugin.setup({ tool: { async transform(add) { add({ add(tool) { tools.set(tool.name, tool) } }) } } })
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
    await new ConversationStore(storage).patch({ sessionID, turnID: "turn_" + id, phase: "running",
      budgetReservation: { reservationID: operationID, dispatched: true } })
  })
  {
    const invoke = await register(stub, workspace(api, actions, loss))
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
  const invoke = await register(stub, workspace(api, actions))
  const query = { candidateRevision: second.candidateID }
  const observed = await invoke(workspaceToolNames.editResult, "lookup", query)
  const committed = loss === "after commit"
  const expected = committed ? { status: "committed", revisionID: second.candidateID, parentRevision: first.candidateID }
    : { status: "unknown", candidateRevision: second.candidateID, parentRevision: first.candidateID, headRevision: first.candidateID }
  expect(observed).toEqual(expected)
  expect((await readReceipts()).second.result).toEqual(committed ? expected : undefined)
  expect(await invoke(workspaceToolNames.edit, "call_1", edit(origin, "a.txt"))).toEqual(first.result)
  await expect(invoke(workspaceToolNames.edit, "call_2", edit(first.candidateID, "a.txt"))).rejects.toThrow("different input")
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
