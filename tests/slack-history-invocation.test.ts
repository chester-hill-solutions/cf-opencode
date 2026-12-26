import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startRuntime } from "../integrations/harness/objective-execution-runtime"
import { openCodeToolIdentity } from "../src/conversation/native-check-tools"
import { proveInvocation } from "../src/conversation/slack-dispatch-proof"
import { agentToolToken } from "../src/agent-tool-token"
import { turnDigest } from "../src/turn-policy"

// A synthetic tool pauses inside execute while the test independently reads
// OpenCode's actual durable log. No Slack, deployment credentials or model.
function stream(first: boolean, extension: boolean) {
  const delta = first ? { tool_calls: [{ index: 0, id: "fixture_call", type: "function",
    function: { name: extension ? "request_turn_extension" : "slack_history", arguments: extension ? JSON.stringify({ minutes: 15 }) : "{}" } }] } : { content: "Done" }
  const chunk = (data: object, finish: string | null) => "data: " + JSON.stringify({
    id: "chatcmpl-local", model: "fixture", object: "chat.completion.chunk", created: 1,
    choices: [{ index: 0, delta: data, finish_reason: finish }],
  }) + "\n\n"
  return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, first ? "tool_calls" : "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
}

test.each(["Slack", "extension"])("only the actual running OpenCode call proves the %s dispatch, never its terminal replay", async kind => {
  const extension = kind === "extension"
  const home = await mkdtemp(join(tmpdir(), "slack-history-"))
  const root = join(home, "fixture")
  const signal = AbortSignal.timeout(30_000)
  const called = Promise.withResolvers<unknown>()
  const release = Promise.withResolvers<void>()
  const apiKey = crypto.randomUUID()
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/api/agent/turn-extension") {
        const body = await request.json() as Record<string, unknown>
        called.resolve({ ...body, id: body.callID, authorized: request.headers.get("authorization") === "Bearer " + agentToolToken(apiKey),
          key: request.headers.get("x-aboiteau-conversation") })
        await release.promise
        return Response.json({ status: "pending" }, { status: 202 })
      }
      if (request.headers.get("authorization") !== "Bearer " + apiKey) return new Response(null, { status: 403 })
      if (new URL(request.url).pathname === "/invoked") {
        called.resolve(await request.json())
        await release.promise
        return new Response(null)
      }
      return stream(++requests === 1, extension)
    },
  })
  const base = "http://127.0.0.1:" + server.port
  const modules = join(import.meta.dir, "../runtime/opencode/node_modules")
  try {
    await Bun.write(join(root, "server.ts"), extension ? `
      import plugin from ${JSON.stringify(join(import.meta.dir, "../runtime/opencode/agent-capabilities/server.ts"))}
      process.env.ABOITEAU_ORIGIN = "${base}"
      process.env.ABOITEAU_CONVERSATION = "tenant:test:agent:default:review"
      process.env.ABOITEAU_TOOL_TOKEN = "${agentToolToken(apiKey)}"
      export default plugin
    ` : `
      import { Plugin } from ${JSON.stringify(join(modules, "@opencode/plugin/dist/promise/index.js"))}
      import { Schema } from ${JSON.stringify(join(modules, "effect/dist/index.js"))}
      export default Plugin.define({ id: "fixture-history", async setup(ctx) {
        await ctx.tool.transform(tools => tools.add({
          name: "slack_history", description: "Synthetic history", input: Schema.Struct({}), options: { codemode: false },
          async execute(_, { sessionID, messageID, id }) {
            await fetch("${base}/invoked", { method: "POST", headers: { authorization: "Bearer ${apiKey}" },
              body: JSON.stringify({ sessionID, messageID, id }) })
            return { content: "Synthetic result" }
          }
        }))
      } })
    `)
    const config = { plugins: [root], model: "local/fixture", providers: { local: {
      name: "Local", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: base + "/v1", apiKey },
      models: { fixture: { name: "Fixture", limit: { context: 64000, output: 1024 } } },
    } } }
    const runtime = await startRuntime({ home: join(home, "isolated"), root, config, signal })
    try {
      const { client } = runtime
      const { id: sessionID } = await client.session.create({ location: { directory: root }, title: "Synthetic" })
      await client.session.switchModel({ sessionID, model: { providerID: "local", id: "fixture" } })
      const baseline = 0
      const text = "Synthetic message"
      const dispatch = { promptID: "msg_" + crypto.randomUUID(), baseline, digest: await turnDigest({ text, delivery: "queue" }) }
      await client.session.prompt({ sessionID, id: dispatch.promptID, text, delivery: "queue" })
      const wait = client.session.wait({ sessionID })
      const context = await Promise.race([called.promise, wait])
      const call = openCodeToolIdentity(context)
      if (extension) {
        expect(context).toMatchObject({ minutes: 15, authorized: true, key: "tenant:test:agent:default:review", sessionID })
        await expect(proveInvocation(client, call, dispatch, 30)).rejects.toThrow()
        await expect(proveInvocation(client, call, dispatch)).rejects.toThrow()
        await expect(proveInvocation(client, call, { ...dispatch, promptID: "msg_foreign" }, 15)).rejects.toThrow()
      }
      const verify = () => proveInvocation(client, call, dispatch, extension ? 15 : undefined)
      await verify()
      release.resolve()
      await wait
      await expect(verify()).rejects.toThrow()
    } finally { await runtime.close() }
  } finally {
    release.resolve()
    await server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 40_000)
