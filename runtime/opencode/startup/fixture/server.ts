// An isolated streaming SDK boundary for startup qualification. No external transport.
import { Model, Plugin, Provider } from "@opencode/plugin"
import { writeFileSync, renameSync } from "node:fs"
const providerID = Provider.ID.make("local-startup")
const modelID = Model.ID.make("synthetic")
const spec = "aisdk:local-startup"

type Request = { prompt: Array<{ role: string; content: unknown }>, tools?: Array<{ name: string }> }
const model = {
  specificationVersion: "v3", provider: providerID, modelId: modelID, supportedUrls: {},
  async doGenerate() { throw new Error("startup fixture expects streaming") },
  async doStream({ prompt, tools }: Request) {
    const names = tools?.map(tool => tool.name).sort() ?? []
    const system = prompt.filter(item => item.role === "system").map(item => String(item.content)).join("\n")
    const observation = { names, bytes: Buffer.byteLength(JSON.stringify(tools ?? [])), system }
    const report = process.env.STARTUP_REPORT
    if (!report) throw new Error("Missing synthetic report path")
    writeFileSync(report + ".tmp", JSON.stringify(observation), { mode: 0o600 })
    renameSync(report + ".tmp", report)
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "text-start", id: "1" })
      controller.enqueue({ type: "text-delta", id: "1", delta: "done" })
      controller.enqueue({ type: "text-end", id: "1" })
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" },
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
