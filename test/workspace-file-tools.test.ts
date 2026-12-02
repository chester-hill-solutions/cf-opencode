import { expect, it } from "vitest"
import { createWorkspaceToolsPlugin, dispatchedWorkspaceOperation, workspaceToolNames, type WorkspaceToolsPluginOptions } from "../src/conversation/workspace-file-tools"
import type { ScopedTool } from "../src/conversation/native-check-tools"

const revision = "11111111-1111-4111-8111-111111111111"
const original = "\uFEFFalpha\r\n"
const file = "README.md"

it("keeps a previous OpenCode session from using the current turn's file grant", () => {
  const call = { sessionID: "prior", messageID: "m1", callID: "c1" }
  const state = { turnID: "t1", sessionID: "current", budgetReservation: { reservationID: "op1", dispatched: true } }
  expect(() => dispatchedWorkspaceOperation(state, call)).toThrow("owning session")
  expect(dispatchedWorkspaceOperation(state, { ...call, sessionID: "current" })).toBe("op1")
})

async function register(readPaths: string[], writePaths: string[], operationID = async () => "operation-1") {
  const calls: string[] = []
  const ledger: WorkspaceToolsPluginOptions["ledger"] = {
    transaction: () => { throw new Error("Unexpected effect") },
  }
  const plugin = createWorkspaceToolsPlugin({
    readPaths, writePaths, operationID, ledger,
    workspace: { async fetch(request) {
      calls.push(new URL(request.url).pathname)
      return Response.json({ observed: {
        revisionID: revision, file: { path: file, data: [...new TextEncoder().encode(original)], executable: false },
      } })
    } },
  })
  const tools = new Map<string, ScopedTool>()
  await plugin.setup({ tool: { async transform(add) { add({ add(tool) { tools.set(tool.name, tool) } }) } } })
  function invoke(name: string, input: unknown) {
    const tool = tools.get(name)
    if (!tool) throw new Error("Tool is unavailable")
    return tool.execute(input, { sessionID: "s1", messageID: "m1", id: "call1" })
  }
  return { tools, calls, invoke }
}

it("limits each tool to its host-selected paths and preserves a file's BOM and CRLF", async () => {
  const paths = [file]
  const { calls, invoke } = await register(paths, ["other.txt"])
  paths.push("other.txt")
  await expect(invoke(workspaceToolNames.read, { revisionID: revision, path: "other.txt" })).rejects.toThrow("grant")
  await expect(invoke(workspaceToolNames.edit, { expectedRevision: revision, edits: [{ path: file, text: "x" }] })).rejects.toThrow("grant")
  expect(calls).toEqual([])
  const read = await invoke(workspaceToolNames.read, { revisionID: revision, path: file })
  expect(JSON.parse(read.content)).toEqual({ revisionID: revision, path: file, text: original, executable: false })
  expect(calls).toEqual(["/workspace-file"])
})

it("only exposes granted capabilities and requires an active operation for private reads", async () => {
  const { invoke, calls, tools } = await register([file], [], async () => { throw new Error("No active reservation") })
  expect([...tools.keys()]).toEqual([workspaceToolNames.head, workspaceToolNames.read])
  await expect(invoke(workspaceToolNames.read, { revisionID: revision, path: file })).rejects.toThrow("No active reservation")
  await expect(invoke(workspaceToolNames.head, {})).rejects.toThrow("No active reservation")
  expect(calls).toEqual([])
})

it("rejects an unsafe host grant and invalid Unicode before contacting Stow", async () => {
  await expect(register(["../private"], [])).rejects.toThrow()
  await expect(register([], [".git/config"])).rejects.toThrow()
  const { calls, invoke } = await register([], [file])
  await expect(invoke(workspaceToolNames.edit, { expectedRevision: revision, edits: [{ path: file, text: "\uD800" }] })).rejects.toThrow("Unicode")
  expect(calls).toEqual([])
})
