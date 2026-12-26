import { nativeCheckTools } from "../src/conversation/native-check-tools"
import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { scopedProgram } from "../runtime/opencode/scoped-program"
import { durableLedger, registeredTools } from "../bench/hybrid/harness/scoped-tool-fixture"
import { createWorkspaceToolsPlugin } from "../src/conversation/workspace-file-tools"
import { slackRetrieval } from "../src/conversation/slack-retrieval"
import { ConversationStore } from "../src/state"
import { MAX_WORKSPACE_REQUEST_BYTES } from "../src/workspace-file-limits"

const owner = { sessionID: "ses_scoped", messageID: "msg_scoped" }
const revisionID = crypto.randomUUID()
const head = "await tools.workspace_head({})"

function registry(fetch: (request: Request) => Promise<Response>) {
  return registeredTools(createWorkspaceToolsPlugin({
    workspace: { fetch }, operationID: async () => "operation", ledger: durableLedger(),
    readPaths: ["a.txt"], writePaths: ["a.txt"],
  }))
}

it("reads state without native work and excludes the actual non-CodeMode Slack tool", async () => {
  const tools = await registry(async request => {
    expect(new URL(request.url).pathname).toBe("/workspace-head")
    return Response.json({ revisionID })
  })
  let excluded = ""
  let all: Parameters<typeof scopedProgram>[1] = tools
  await runInDurableObject(env.CONVERSATION.getByName("scope-exclusion"), async (_, { storage }) => {
    const plugin = slackRetrieval({ env, storage, install() {} }, { store: new ConversationStore(storage),
      conversationKey: () => "fixture", async withWarmClient() { throw new Error("unexpected warm client") } },
    async () => { throw new Error("unexpected Slack read") })
    await plugin.setup({ tool: { async transform(register) {
      register({ add(tool) {
        expect(tool.options.codemode).toBe(false)
        const selected = new Map<string, Omit<typeof tool, "options"> & { options: { codemode: boolean } }>(tools)
        selected.set(tool.name, tool)
        excluded = tool.name
        all = selected
      } })
    } } })
  })
  expect(excluded).not.toBe("")
  const result = await scopedProgram(`return JSON.parse(${head}).revisionID`, all, owner)
  expect(result.value).toBe(revisionID)
  await expect(scopedProgram(`return await tools.${excluded}({})`, all, owner)).rejects.toThrow()
  await expect(scopedProgram("return await tools.native_writer_start({})", all, owner)).rejects.toThrow()
  expect(result.calls.map(call => call.name)).toEqual(["workspace_head"])
})

it("bounds source, expanded arguments, result bytes and calls before further dispatch", async () => {
  let reads = 0
  const tools = await registry(async () => { reads++; return Response.json({ revisionID }) })
  await expect(scopedProgram("é".repeat(MAX_WORKSPACE_REQUEST_BYTES / 2 + 1), tools, owner)).rejects.toThrow("byte limit")
  await expect(scopedProgram('return "é".repeat(2049)', tools, owner)).rejects.toThrow()
  await expect(scopedProgram(`return await tools.workspace_read_file({path:"a".repeat(110000),revisionID:"${revisionID}"})`, tools, owner)).rejects.toThrow()
  expect(reads).toBe(0)
  await expect(scopedProgram(`for (let i=0;i<9;i++) { ${head} }`, tools, owner)).rejects.toThrow()
  expect(reads).toBe(8)
})

it.each(["deadline", "revoked"])("interrupts the workspace request on %s and never resends", async reason => {
  const grant = new AbortController()
  const paths: string[] = []
  let interrupted = false
  const tools = await registry(async request => {
    paths.push(new URL(request.url).pathname)
    return new Promise<Response>((_, reject) => {
      request.signal.addEventListener("abort", () => { interrupted = true; reject(request.signal.reason) }, { once: true })
      if (reason === "revoked") grant.abort()
    })
  })
  const edit = `await tools.workspace_edit_files({expectedRevision:"${revisionID}",edits:[{path:"a.txt",text:"x"}]})`
  await expect(scopedProgram(`try { ${edit} } catch {} return ${head}`, tools, owner,
    { signal: grant.signal, timeoutMs: reason === "deadline" ? 200 : 1000 })).rejects.toThrow()
  expect(paths).toEqual(["/workspace-edit"])
  expect(interrupted).toBe(true)
})

it("refuses a registered file response over the UTF-8 budget before another call", async () => {
  let reads = 0
  const tools = await registry(async () => {
    reads++
    return Response.json({ revisionID, file: { path: "a.txt", executable: false, data: Array(17000).fill(65) } })
  })
  const code = `await tools.workspace_read_file({revisionID:"${revisionID}",path:"a.txt"}); return ${head}`
  await expect(scopedProgram(code, tools, owner)).rejects.toThrow()
  expect(reads).toBe(1)
})

it("forwards the interpreter deadline to a registered native wait without a retry", async () => {
  let waits = 0
  let interrupted = false
  const tools = await registeredTools(nativeCheckTools(() => ({
    async start() { throw new Error("Unexpected start") },
    async wait(_id, _session, _call, signal) {
      waits++
      if (!signal) throw new Error("Missing caller signal")
      return new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => { interrupted = true; reject(signal.reason) }, { once: true })
      })
    },
  })))
  const read = `await tools.native_check_result({requestID:"${crypto.randomUUID()}"})`
  await expect(scopedProgram(`try { ${read} } catch {} return ${read}`, tools, owner, { timeoutMs: 200 })).rejects.toThrow()
  expect(waits).toBe(1)
  expect(interrupted).toBe(true)
})
