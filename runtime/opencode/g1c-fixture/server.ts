// Deterministic zero-inference model for disposable G1-C staging qualification.
// Loaded only when G1_SYNTHETIC_PROVIDER=g1c-v1 is set; no network transport.
import { Model, Plugin, Provider } from "@opencode/plugin"
import {
  G1C_PROMPT_COMPLETE, G1C_PROMPT_HOLD, G1C_PROMPT_QUESTION,
  G1C_SYNTHETIC_MODEL_ID, G1C_SYNTHETIC_PROVIDER_ID,
} from "../../../src/g1c-synthetic.ts"

const providerID = Provider.ID.make(G1C_SYNTHETIC_PROVIDER_ID)
const modelID = Model.ID.make(G1C_SYNTHETIC_MODEL_ID)
const spec = "aisdk:" + G1C_SYNTHETIC_PROVIDER_ID
const HOLD_MS = 120_000

type PromptItem = { role: string; content: unknown }
type Request = { prompt: PromptItem[]; abortSignal?: AbortSignal }

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.flatMap(part => {
    if (typeof part !== "object" || part === null) return []
    const record = part as { type?: unknown; text?: unknown }
    return record.type === "text" && typeof record.text === "string" ? [record.text] : []
  }).join("\n")
}

function userText(prompt: PromptItem[]): string {
  return prompt.filter(item => item.role === "user").map(item => textOf(item.content)).join("\n")
}

function hasToolResult(prompt: PromptItem[]): boolean {
  return prompt.some(item => item.role === "tool")
}

function usage() {
  return {
    inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  }
}

function finish(controller: ReadableStreamDefaultController<unknown>, reason = "stop") {
  controller.enqueue({ type: "finish", finishReason: { unified: reason, raw: reason }, usage: usage() })
  controller.close()
}

function completeStream(text: string) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({ type: "text-start", id: "1" })
        controller.enqueue({ type: "text-delta", id: "1", delta: text })
        controller.enqueue({ type: "text-end", id: "1" })
        finish(controller)
      },
    }),
  }
}

const formInput = {
  questions: [{
    header: "Choice", question: "Which fixture option?",
    options: [
      { label: "Blue", description: "First synthetic option" },
      { label: "Orange", description: "Second synthetic option" },
    ],
  }],
}

function questionStream(toolName: "read" | "question", input: object) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "tool-call", toolCallId: "g1c-question-1", toolName, input: JSON.stringify(input),
        })
        finish(controller, "tool-calls")
      },
    }),
  }
}

function holdStream(abortSignal: AbortSignal | undefined) {
  return {
    stream: new ReadableStream({
      start(controller) {
        let settled = false
        const stop = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try { finish(controller) } catch { /* stream cancelled */ }
        }
        const timer = setTimeout(stop, HOLD_MS)
        abortSignal?.addEventListener("abort", stop, { once: true })
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({ type: "text-start", id: "1" })
        controller.enqueue({ type: "text-delta", id: "1", delta: "synthetic hold active" })
        controller.enqueue({ type: "text-end", id: "1" })
      },
      cancel() {
        // Runtime aborted the stream.
      },
    }),
  }
}

const model = {
  specificationVersion: "v3", provider: providerID, modelId: modelID, supportedUrls: {},
  async doGenerate() { throw new Error("synthetic fixture expects streaming") },
  async doStream(request: Request) {
    const text = userText(request.prompt)
    if (text.includes(G1C_PROMPT_QUESTION)) {
      return hasToolResult(request.prompt) ? completeStream("synthetic question answered") : questionStream("read", { path: "/etc/hostname" })
    }
    if (text.includes("G1C_FORM")) {
      return hasToolResult(request.prompt) ? completeStream("synthetic question answered") : questionStream("question", formInput)
    }
    if (text.includes(G1C_PROMPT_HOLD)) return holdStream(request.abortSignal)
    if (text.includes(G1C_PROMPT_COMPLETE)) return completeStream("synthetic complete")
    return completeStream("synthetic fixture reply")
  },
}

export default Plugin.define({ id: "g1c-synthetic-fixture", async setup(ctx) {
  await ctx.provider.transform(editor => editor.add({
    info: { id: providerID, name: "G1-C synthetic fixture", activation: "enabled", package: spec },
    models: [{
      ...Model.Info.default(providerID, modelID), package: spec,
      limit: { context: 128000, output: 512 },
    }],
  }))
  await ctx.aisdk.hook("sdk", event => { event.sdk = { languageModel: () => model } }, { providerID })
} })
