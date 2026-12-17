import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Model, Plugin, Provider } from "@opencode/plugin"
type Prompt = Parameters<NonNullable<LanguageModelV3["doStream"]>>[0]["prompt"]
type AvailableTools = NonNullable<Parameters<NonNullable<LanguageModelV3["doStream"]>>[0]["tools"]>
type ModelHooks = {
  continuation?(result: string): string | undefined
  beforeResponse?(attempt: number | undefined, prompt: Prompt, signal?: AbortSignal): Promise<void>
  response?(): Promise<void>
}

export const providerID = Provider.ID.make("aboiteau-fixture")
export const modelID = Model.ID.make("receipt-reader")
const toolName = "read_fixture"
const codeToolName = "execute"
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}
const readProgram = 'const alpha = await tools.read_alpha({}); const beta = await tools.read_beta({}); return alpha + ":" + beta;'

function isCodeMode(prompt: Prompt) {
  return prompt.some(item => item.role === "user" && item.content.some(part =>
    part.type === "text" && part.text.includes("CodeMode")))
}

function toolResult(prompt: Prompt, codemode: boolean) {
  const name = codemode ? codeToolName : toolName
  const last = prompt.at(-1)
  // On recovery OpenCode appends a synthetic user notice after the saved tool result.
  const resumed = last?.role === "user" && last.content.some(part => part.type === "text" &&
    part.text === "The server restarted while you were working. Continue from where you left off without repeating completed work.")
  const message = resumed ? prompt.at(-2) : last
  if (resumed && message?.role !== "tool") throw new Error("Restart fixture has no preceding tool receipt")
  return message?.role === "tool" ? message.content.find(
    (part): part is Extract<typeof part, { type: "tool-result" }> => part.type === "tool-result" && part.toolName === name,
  ) : undefined
}

function toolCall(codemode: boolean, tools: AvailableTools | undefined, code: string, callID = "codemode-once"): LanguageModelV3StreamPart {
  const name = codemode ? codeToolName : toolName
  if (!tools?.some(tool => tool.type === "function" && tool.name === name)) {
    throw new Error(`SDK did not advertise ${name} to doStream`)
  }
  return codemode
    ? { type: "tool-call", toolCallId: callID, toolName: codeToolName, input: JSON.stringify({ code }) }
    : { type: "tool-call", toolCallId: "read-once", toolName, input: "{}" }
}

function resultParts(result: NonNullable<ReturnType<typeof toolResult>>): LanguageModelV3StreamPart[] {
  if (result.output.type !== "text") throw new Error("expected a text tool result")
  return [
    { type: "text-start", id: "answer" },
    { type: "text-delta", id: "answer", delta: result.output.value },
    { type: "text-end", id: "answer" },
  ]
}

function fixtureStep(result: ReturnType<typeof toolResult>, call: (program: string, id?: string) => LanguageModelV3StreamPart,
  code: string, continuation?: (result: string) => string | undefined) {
  if (!result) return { finished: false, parts: [call(code)] }
  const next = result.output.type === "text" ? continuation?.(result.output.value) : undefined
  if (next) return { finished: false, parts: [call(next, "codemode-continue")] }
  return { finished: true, parts: resultParts(result) }
}

function makeParts(prompt: Prompt, tools: AvailableTools | undefined, code: string, continuation?: (result: string) => string | undefined): LanguageModelV3StreamPart[] {
  const codemode = isCodeMode(prompt)
  const step = fixtureStep(toolResult(prompt, codemode), (program, id) => toolCall(codemode, tools, program, id), code, continuation)
  const parts: LanguageModelV3StreamPart[] = [{ type: "stream-start", warnings: [] }, ...step.parts]
  const finished = step.finished
  parts.push({ type: "finish", finishReason: { unified: finished ? "stop" : "tool-calls", raw: finished ? "stop" : "tool_calls" }, usage })
  return parts
}

function stream(parts: LanguageModelV3StreamPart[]) {
  return new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    for (const part of parts) controller.enqueue(part)
    controller.close()
  } })
}

// The second response must carry the value returned by the tool in this turn.
export function fixturePlugin(
  read: () => Promise<string>,
  readSynthetic: (key: "alpha" | "beta") => Promise<string>,
  countCall: () => Promise<void>,
) {
  return scriptedFixturePlugin(countCall, readProgram, { read, readSynthetic })
}

export function scriptedFixturePlugin(
  countCall: () => Promise<void | number>,
  code: string,
  reads?: { read(): Promise<string>; readSynthetic(key: "alpha" | "beta"): Promise<string> },
  hooks?: ModelHooks,
) {
  const model: LanguageModelV3 = {
    specificationVersion: "v3", provider: providerID, modelId: modelID, supportedUrls: {},
    async doGenerate() { throw new Error("stream required") },
    async doStream({ prompt, tools, abortSignal }) {
      abortSignal?.throwIfAborted()
      const attempt = await countCall()
      await hooks?.beforeResponse?.(typeof attempt === "number" ? attempt : undefined, prompt, abortSignal)
      abortSignal?.throwIfAborted()
      const parts = makeParts(prompt, tools, code, hooks?.continuation)
      await hooks?.response?.()
      return { stream: stream(parts) }
    },
  }
  return Plugin.define({ id: "aboiteau.hybrid-probe", async setup(ctx) {
    const pkg = "aisdk:aboiteau-fixture"
    await ctx.provider.transform(editor => editor.add({
      info: { id: providerID, name: "Local fixture", activation: "enabled", package: pkg },
      models: [{ ...Model.Info.default(providerID, modelID), package: pkg, limit: { context: 32768, output: 1024 } }],
    }))
    await ctx.aisdk.hook("sdk", event => { event.sdk = { languageModel: () => model } }, { providerID })
    await ctx.tool.transform(tools => {
      for (const tool of tools.list()) tools.remove(tool.id)
      if (!reads) return
      tools.add({ name: toolName, description: "Read the local fixture value.", options: { codemode: false },
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute() { return { content: await reads.read() } },
      })
      for (const key of ["alpha", "beta"] as const) {
        tools.add({ name: `read_${key}`, description: `Read synthetic ${key} value.`, options: { codemode: true },
          input: { type: "object", properties: {}, additionalProperties: false },
          async execute() { return { content: await reads.readSynthetic(key) } },
        })
      }
    })
  } })
}

export function codeModeToolResult(prompt: Prompt): string | undefined {
  const result = toolResult(prompt, true)
  return result?.output.type === "text" ? result.output.value : undefined
}
