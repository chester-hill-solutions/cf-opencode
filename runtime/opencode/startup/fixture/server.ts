// An isolated streaming SDK boundary for startup qualification. No external transport.
import { Model, Plugin, Provider } from "@opencode/plugin"
import { writeFileSync, renameSync } from "node:fs"
const providerID = Provider.ID.make("local-startup")
const modelID = Model.ID.make("synthetic")
const spec = "aisdk:local-startup"

type Request = { prompt: Array<{ role: string; content: unknown }>, tools?: Array<{ name: string }> }
let calls = 0
function userText({ prompt }: Request) {
  return prompt.flatMap(item => {
    if (item.role !== "user") return []
    if (typeof item.content === "string") return [item.content]
    return Array.isArray(item.content) ? item.content.filter(part => part.type === "text").map(part => part.text) : []
  }).join("\n")
}

const model = {
  specificationVersion: "v3", provider: providerID, modelId: modelID, supportedUrls: {},
  async doGenerate() { throw new Error("startup fixture expects streaming") },
  async doStream({ prompt, tools }: Request) {
    const names = tools?.map(tool => tool.name).sort() ?? []
    const system = prompt.filter(item => item.role === "system").map(item => String(item.content)).join("\n")
    const objective = process.env.STARTUP_OBJECTIVE === "1"
    const observation = { names, bytes: Buffer.byteLength(JSON.stringify(tools ?? [])), system,
      ...(objective && { user: userText({ prompt }), toolsSeen: prompt.filter(item => item.role === "tool").length }) }
    const path = process.env.STARTUP_REPORT
    if (!path) throw new Error("Missing synthetic report path")
    const report = objective ? path + "." + ++calls : path
    writeFileSync(report + ".tmp", JSON.stringify(observation), { mode: 0o600 })
    renameSync(report + ".tmp", report)
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] })
      const read = objective && calls === 1
      if (read) {
        controller.enqueue({ type: "tool-call", toolCallId: "read_contract", toolName: "read", input: '{"path":"contract.json"}' })
      } else {
        controller.enqueue({ type: "text-start", id: "1" })
        controller.enqueue({ type: "text-delta", id: "1", delta: "done" })
        controller.enqueue({ type: "text-end", id: "1" })
      }
      const reason = read ? "tool-calls" : "stop"
      controller.enqueue({ type: "finish", finishReason: { unified: reason, raw: reason },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } })
      controller.close()
    } }) }
  },
}
export default Plugin.define({ id: "local-startup-test", async setup(ctx) {
  await ctx.provider.transform(editor => editor.add({
    info: { id: providerID, name: "Isolated fixture", activation: "enabled", package: spec },
    models: [{ ...Model.Info.default(providerID, modelID), package: spec, limit: { context: 128000, output: 512 } }],
  }))
  await ctx.aisdk.hook("sdk", event => { event.sdk = { languageModel: () => model } }, { providerID })
} })
