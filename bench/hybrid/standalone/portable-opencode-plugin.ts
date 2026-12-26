import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { runApprovedTool } from "../../../runtime/opencode/repository-inspection/files.ts"
import { Model, Plugin, Provider } from "../../../runtime/opencode/node_modules/@opencode/plugin/dist/promise/index.js"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../../../src/conversation/workspace-file-tools.ts"
import { forwardPrivateWorkspaceRequest } from "../../../src/workspace-peer.ts"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"
import { MAX_WORKSPACE_REQUEST_BYTES, WORKSPACE_TOOL_LIMITS } from "../../../src/workspace-file-limits.ts"
import { openStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { openStandaloneWorkspaceOwnership } from "../../../scripts/standalone-workspace-ownership.ts"
import { nativeWriterTools, openCodeToolIdentity, toolSignal, type NativeToolCall, type ScopedTool, type ScopedToolPlugin } from "../../../src/conversation/native-check-tools.ts"

const eventState = process.env.PORTABLE_EVENT_STATE
const questionFormGap = process.env.PORTABLE_EVENT_QUESTION === "1"
const providerID = Provider.ID.make("portable-opencode-fixture")
const modelID = Model.ID.make("bounded-workspace")
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}
const workspaceProgram = `
  const head = JSON.parse(await tools.workspace_head({}));
  const original = JSON.parse(await tools.workspace_read_file({revisionID:head.revisionID,path:"README.md"}));
  const text = original.text + "edited by standalone OpenCode\\n";
  const edit = JSON.parse(await tools.workspace_edit_files({expectedRevision:head.revisionID,edits:[{path:"README.md",text}]}));
  if (edit.status !== "committed") throw new Error("edit did not commit: " + edit.status);
  const receipt = JSON.parse(await tools.workspace_edit_result({candidateRevision:edit.revisionID}));
  if (receipt.status !== "committed" || receipt.revisionID !== edit.revisionID || receipt.parentRevision !== head.revisionID) {
    throw new Error("edit receipt did not commit: " + receipt.status);
  }
  const verified = JSON.parse(await tools.workspace_read_file({revisionID:edit.revisionID,path:"README.md"}));
  return JSON.stringify({base:head.revisionID,revisionID:edit.revisionID,text:verified.text,receipt});
`
const nativeProgram = `${workspaceProgram.trim().replace(/return JSON.stringify\([\s\S]*?\);?\s*$/, "")}
  const started = JSON.parse(await tools.native_writer_start({revisionID:edit.revisionID}));
  if (!started.requestID) throw new Error("native writer did not return its durable request ID");
  let native = started;
  for (let attempt = 0; attempt < 16 && ["queued","running","unknown"].includes(native.status); attempt++) {
    native = JSON.parse(await tools.native_writer_result({requestID:started.requestID}));
  }
  if (native.status !== "published") throw new Error("native writer did not publish: " + native.status);
  const resultFile = JSON.parse(await tools.workspace_read_file({revisionID:native.publishedRevision,path:"native-result.txt"}));
  return JSON.stringify({base:head.revisionID,revisionID:edit.revisionID,text:verified.text,receipt,native,resultFile});
`
const receipt = process.env.PORTABLE_RECEIPT
const program = receipt ? `return await tools.workspace_edit_result({candidateRevision:${JSON.stringify(receipt)}})`
  : eventState ? "return await tools.approved_read({})"
  : process.env.PORTABLE_NATIVE_WRITER === "1" ? nativeProgram : workspaceProgram

function textParts(text: string) {
  return [
    { type: "text-start", id: "portable-answer" },
    { type: "text-delta", id: "portable-answer", delta: text },
    { type: "text-end", id: "portable-answer" },
  ]
}

type FixturePrompt = Array<{ role: string; content: Array<Record<string, unknown>> }>

function isCodeMode(prompt: FixturePrompt) {
  return prompt.some(message => message.role === "user" && message.content.some(part =>
    part.type === "text" && typeof part.text === "string" && part.text.includes("CodeMode")))
}

function priorResult(prompt: FixturePrompt) {
  const last = prompt.at(-1)
  if (last?.role !== "tool") return undefined
  return last.content.find(part => part.type === "tool-result" && part.toolName === "execute")
}

async function heldAnswer(state: string, signal?: AbortSignal) {
  const deadline = Date.now() + 30_000
  while (!existsSync(state + "/release")) {
    signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error("fixture release timed out")
    await Bun.sleep(20)
  }
  return textParts("fixture completed")
}

function recordInvocation(continuation: boolean) {
  if (eventState) appendFileSync(eventState + "/calls", continuation ? "continuation\n" : "accepted\n")
}

function answer(result: Record<string, unknown>) {
  const output = result.output as { type?: string; value?: unknown } | undefined
  if (output?.type !== "text" || typeof output.value !== "string") throw new Error("portable fixture expected CodeMode text result")
  return textParts(output.value)
}

function questionParts(tools?: Array<{ type: string; name: string }>) {
  if (!tools?.some(tool => tool.type === "function" && tool.name === "question")) {
    throw new Error("OpenCode did not advertise its built-in question tool")
  }
  return [{ type: "tool-call", toolCallId: "portable-question-gap", toolName: "question",
    input: JSON.stringify({ questions: [{ header: "Choice", question: "Choose the fixture answer.",
      options: [{ label: "continue", description: "Continue the local fixture." }], multiple: false }] }) }]
}

function codeParts(codeMode: boolean, tools?: Array<{ type: string; name: string }>) {
  if (!codeMode) throw new Error("portable fixture accepts only the bounded CodeMode prompt")
  if (!tools?.some(tool => tool.type === "function" && tool.name === "execute")) {
    throw new Error("OpenCode did not advertise its CodeMode execute tool")
  }
  return [{ type: "tool-call", toolCallId: "portable-codemode-call", toolName: "execute", input: JSON.stringify({ code: program }) }]
}

const model = {
  specificationVersion: "v3",
  provider: providerID,
  modelId: modelID,
  supportedUrls: {},
  async doGenerate() { throw new Error("portable fixture requires streaming") },
  async doStream({ prompt, tools, abortSignal }: {
    prompt: Array<{ role: string; content: Array<Record<string, unknown>> }>
    tools?: Array<{ type: string; name: string }>
    abortSignal?: AbortSignal
  }) {
    abortSignal?.throwIfAborted()
    let parts: Array<Record<string, unknown>>
    const result = priorResult(prompt)
    recordInvocation(Boolean(result))
    const codeMode = isCodeMode(prompt)
    if (result) parts = answer(result)
    else if (questionFormGap) parts = questionParts(tools)
    else if (eventState && !codeMode) parts = await heldAnswer(eventState, abortSignal)
    else parts = codeParts(codeMode, tools)
    const finished = Boolean(result) || !(codeMode || questionFormGap)
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] })
      for (const part of parts) controller.enqueue(part)
      controller.enqueue({ type: "finish", finishReason: { unified: finished ? "stop" : "tool-calls", raw: finished ? "stop" : "tool_calls" }, usage })
      controller.close()
    } })
    return { stream }
  },
}

function fixtureProvider() {
  return Plugin.define({ id: "portable-opencode-provider", async setup(ctx) {
    const packageName = "aisdk:portable-opencode-fixture"
    await ctx.provider.transform(editor => editor.add({
      info: { id: providerID, name: "Portable local fixture", activation: "enabled", package: packageName },
      models: [{ ...Model.Info.default(providerID, modelID), package: packageName, limit: { context: 8192, output: 512 } }],
    }))
    await ctx.aisdk.hook("sdk", event => { event.sdk = { languageModel: () => model } }, { providerID })
    await ctx.tool.transform(tools => {
      for (const tool of tools.list()) {
        if (!questionFormGap || tool.name !== "question") tools.remove(tool.id)
      }
    })
  } })
}

const environmentReport = process.env.PORTABLE_ENV_REPORT
if (!environmentReport) throw new Error("PORTABLE_ENV_REPORT is required")
const actualEnvKeys = Object.keys(process.env).sort()
const expectedEnvValue = process.env.PORTABLE_ALLOWED_ENV_KEYS
if (!expectedEnvValue) throw new Error("PORTABLE_ALLOWED_ENV_KEYS is required")
const expectedEnvKeys = JSON.parse(expectedEnvValue) as string[]
if (JSON.stringify(actualEnvKeys) !== JSON.stringify([...expectedEnvKeys].sort())) {
  throw new Error(`OpenCode child process received an unexpected environment key: ${actualEnvKeys.filter(key => !expectedEnvKeys.includes(key)).join(",")}`)
}
writeFileSync(environmentReport, JSON.stringify({ actualEnvKeys, clean: true }), { mode: 0o600 })
function workspacePeerPort(origin?: string, peer?: string) {
  if (!origin?.startsWith("http://127.0.0.1:") || !peer) throw new Error("trusted loopback workspace peer is required")
  return { fetch: (request: Request) => forwardPrivateWorkspaceRequest(request, origin, peer) }
}

const ledgerStateDirectory = process.env.PORTABLE_LEDGER_STATE
const admissionPath = process.env.PORTABLE_ADMISSION
const ownerOrigin = process.env.PORTABLE_OWNER_ORIGIN
const ownerPeer = process.env.PORTABLE_OWNER_PEER
const nativeWriterEnabled = process.env.PORTABLE_NATIVE_WRITER === "1"
const lockedTools = process.env.PORTABLE_LOCKED_TOOLS
const lockedOperation = process.env.PORTABLE_LOCKED_OPERATION
if (lockedTools && [ledgerStateDirectory, admissionPath, ownerOrigin, nativeWriterEnabled, eventState,
  process.env.PORTABLE_WORKSPACE_ORIGIN, process.env.PORTABLE_WORKSPACE_PEER].some(Boolean)) throw new Error("Ambiguous locked owner")
if (lockedOperation && !lockedTools) throw new Error("Locked operation identity requires locked tools")
if (!lockedTools && (!ledgerStateDirectory || (!admissionPath && !ownerOrigin))) throw new Error("a workspace ledger and admission owner are required")
if (admissionPath && ownerOrigin) throw new Error("Ambiguous standalone admission owner")
const provider = fixtureProvider()

// The joined trace binds the controller admission to the Settings reservation
// written by the verifier before dispatch; the fixture keeps its synthetic id.
function lockedOperationID(path: string | undefined, sessionID: string): string {
  if (!path) return "portable-operation-" + sessionID
  const ticket = JSON.parse(readFileSync(path, "utf8")) as { sessionID?: unknown; operationID?: unknown }
  if (ticket.sessionID !== sessionID || typeof ticket.operationID !== "string") {
    throw new Error("locked operation identity is outside the admitted session")
  }
  return ticket.operationID
}

function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function peerTools(config: string, operationPath?: string): ScopedTool[] {
  const { origin, peer, generation, tools } = JSON.parse(config)
  const names = [workspaceToolNames.head, workspaceToolNames.read, workspaceToolNames.edit, workspaceToolNames.editResult]
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) || new URL(origin).origin !== origin ||
    !peer || !Number.isSafeInteger(generation) || generation < 1 || !Array.isArray(tools) ||
    JSON.stringify(tools.map(tool => tool.name)) !== JSON.stringify(names)) throw new Error("Invalid locked tool admission")
  return tools.map((tool: ScopedTool) => ({
    ...tool,
    async execute(input: unknown, context: unknown) {
      const call = openCodeToolIdentity(context)
      const body = JSON.stringify({ generation, operationID: lockedOperationID(operationPath, call.sessionID), call, input })
      if (Buffer.byteLength(body) > MAX_WORKSPACE_REQUEST_BYTES) throw new Error("Oversized tool request")
      const response = await fetch(new URL("/private/turn/" + tool.name, origin), {
        method: "POST", headers: { authorization: "Bearer " + peer, "content-type": "application/json" },
        body, redirect: "error", signal: deadline(15000, toolSignal(context)),
      })
      if (!response.ok) throw new Error("Controller refused scoped tool")
      const result = await readBoundedJsonResponse(response, WORKSPACE_TOOL_LIMITS.maxResponseBytes, 5000)
      if (!result || typeof result !== "object" || !("content" in result) || typeof result.content !== "string") {
        throw new Error("Invalid controller response")
      }
      return { content: result.content }
    },
  }))
}

function localLedger() {
  if (!ledgerStateDirectory) throw new Error("Missing ledger")
  return openStandaloneWorkspaceLedger(ledgerStateDirectory)
}

async function decision(action: "pin" | "discard" | "inspect", call: NativeToolCall, candidateRevision?: string) {
  if (!ownerOrigin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(ownerOrigin) || !ownerPeer) throw new Error("trusted session peer required")
  const response = await fetch(new URL("/private/session/edit-decision", ownerOrigin), {
    method: "POST", headers: { authorization: "Bearer " + ownerPeer, "content-type": "application/json" },
    body: JSON.stringify({ action, call, candidateRevision }), redirect: "error", signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error("Standalone edit decision was not confirmed")
  return await response.json() as Record<string, unknown>
}

async function editTurnID(call: NativeToolCall, operationID: string) {
  const pin = await decision("pin", call)
  if (pin.operationID !== operationID || typeof pin.fence !== "string" || !pin.fence) throw new Error("Edit owner changed")
  return pin.fence
}

function candidateID(value: unknown, discard: boolean) {
  if (!value || typeof value !== "object" || !("candidateRevision" in value) ||
    typeof value.candidateRevision !== "string" || (discard && Object.keys(value).length !== 1)) {
    throw new Error("Expected a candidate revision")
  }
  return value.candidateRevision
}

// The product peer is the sole disposition writer. Replays of either the edit
// or the receipt project the same decision over the immutable local conflict.
function hostedTool(tool: ScopedTool): ScopedTool {
  const discard = tool.name === workspaceToolNames.discard
  if (!discard && tool.name !== workspaceToolNames.edit && tool.name !== workspaceToolNames.editResult) return tool
  return { ...tool, async execute(input, context) {
    const call = openCodeToolIdentity(context)
    const local = discard ? undefined : await tool.execute(input, context)
    const value = local ? JSON.parse(local.content) : input
    if (local && value.status !== "conflict") return local
    const candidate = candidateID(value, discard)
    const result = await decision(discard ? "discard" : "inspect", call, candidate)
    if (result.candidateRevision !== candidate || (result.status !== "discarded" && (discard || result.status !== "conflict"))) {
      throw new Error("Invalid edit decision")
    }
    return { content: JSON.stringify(result) }
  } }
}

export default Plugin.define({ id: "portable-opencode-workspace-fixture", async setup(ctx) {
  await provider.setup(ctx)
  if (lockedTools) {
    const scope = peerTools(lockedTools, lockedOperation)
    await ctx.tool.transform(tools => { for (const tool of scope) tools.add(tool) })
    return
  }
  if (eventState) {
    await ctx.tool.transform(tools => tools.add({
      name: "approved_read", description: "Read a fixed synthetic value", options: { codemode: true },
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_input, context) {
        const ask = () => ctx.permission.assert({ action: "fixture.approve", resources: ["synthetic"], save: [],
          sessionID: context.sessionID, agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id } })
        const approve = () => {
          appendFileSync(eventState + "/calls", "approved\n")
          return { content: "approved value" }
        }
        if (!existsSync(eventState + "/guarded")) {
          await ask()
          return approve()
        }
        const signal = context.signal
        try { return await runApprovedTool(signal, ask, approve) }
        catch (error) {
          if (signal.aborted && error === signal.reason) appendFileSync(eventState + "/calls", "guard-denied\n")
          throw error
        }
      },
    }))
    return
  }
  const workspace = workspacePeerPort(process.env.PORTABLE_WORKSPACE_ORIGIN, process.env.PORTABLE_WORKSPACE_PEER)
  const scoped: Parameters<ScopedToolPlugin["setup"]>[0] = { tool: { async transform(register) {
    await ctx.tool.transform(tools => register({ add: tool => tools.add(admissionPath ? tool : hostedTool(tool)) }))
  } } }
  // Reopening a terminal session for observation must not claim the edit ledger.
  async function openTools() {
    const store = await localLedger()
    try {
      const owner = await openStandaloneWorkspaceOwnership(store)
      return { store, owner, workspace: owner.guardWorkspace(workspace) }
    } catch (error) {
      await store.close()
      throw error
    }
  }
  let opening: ReturnType<typeof openTools> | undefined
  let closed = false
  function tools() {
    if (closed) throw new Error("Workspace tools closed")
    return opening ??= openTools()
  }
  async function close() {
    closed = true
    const active = await opening
    if (!active) return
    try { await active.owner.dispose() } finally { await active.store.close() }
  }
  try {
    const workspacePlugin = createWorkspaceToolsPlugin({
      editTurnID: admissionPath ? undefined : editTurnID,
      workspace: { async fetch(request) { return (await tools()).workspace.fetch(request) } },
      ledger: { async transaction(run) { return (await tools()).owner.ledger.transaction(run) } },
      readPaths: nativeWriterEnabled ? ["README.md", "native-result.txt"] : ["README.md"], writePaths: ["README.md"],
      async operationID(call) {
        if (!admissionPath) {
          if (!ownerOrigin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(ownerOrigin) || !ownerPeer) throw new Error("trusted session peer required")
          const response = await fetch(new URL("/private/session/tool-owner", ownerOrigin), {
            method: "POST", headers: { authorization: "Bearer " + ownerPeer, "content-type": "application/json" },
            body: JSON.stringify(call), redirect: "error", signal: AbortSignal.timeout(5000),
          })
          if (!response.ok) throw new Error("standalone admission refused the workspace tool call")
          const owner = await response.json() as { operationID?: string }
          if (!owner.operationID) throw new Error("standalone admission returned no operation")
          return owner.operationID
        }
        const ticket = JSON.parse(readFileSync(admissionPath, "utf8")) as {
          sessionID: string
          operationID: string
          toolCalls?: Array<{ sessionID: string; messageID: string; callID: string }>
        }
        if (call.sessionID !== ticket.sessionID) throw new Error("session is outside the one-turn fixture admission")
        ticket.toolCalls ??= []
        ticket.toolCalls.push(call)
        writeFileSync(admissionPath, JSON.stringify(ticket), { mode: 0o600 })
        return ticket.operationID
      },
    })
    await workspacePlugin.setup(scoped)
    if (nativeWriterEnabled) {
      if (!ownerOrigin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(ownerOrigin) || !ownerPeer) throw new Error("trusted native writer peer required")
      const readWriter = async (requestID: string, sessionID: string, call: NativeToolCall, { signal, inspect }: { signal?: AbortSignal; inspect?: true }) => {
        const response = await fetch(new URL("/private/session/native-writer/result", ownerOrigin), {
          method: "POST", headers: { authorization: "Bearer " + ownerPeer, "content-type": "application/json" },
          body: JSON.stringify({ requestID, sessionID, call, inspect }), redirect: "error", signal: deadline(90_000, signal),
        })
        if (!response.ok) throw new Error("standalone admission refused the native writer result")
        return response.json()
      }
      const nativePlugin = nativeWriterTools(() => ({
        async start(revisionID, call, signal) {
          const response = await fetch(new URL("/private/session/native-writer/start", ownerOrigin), {
            method: "POST", headers: { authorization: "Bearer " + ownerPeer, "content-type": "application/json" },
            body: JSON.stringify({ revisionID, call }), redirect: "error", signal: deadline(10_000, signal),
          })
          if (!response.ok) throw new Error("standalone admission refused the native writer start")
          return response.json()
        },
        wait: (requestID, sessionID, call, signal) => readWriter(requestID, sessionID, call, { signal }),
        inspect: (requestID, sessionID, call, signal) => readWriter(requestID, sessionID, call, { signal, inspect: true }),
      }))
      await nativePlugin.setup(scoped)
    }
  } catch (error) {
    await close()
    throw error
  }
  return close
} })
