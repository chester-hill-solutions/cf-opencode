import { expect, test } from "bun:test"
import { agentToolToken } from "../../../src/agent-tool-token.ts"
import { handleAgentTool } from "../../../src/conversation/agent-tools.ts"
import plugin from "./server.ts"

const origin = "https://fixture.invalid"
const conversation = "tenant:test:agent:default:review"
const containerToken = "synthetic-container-control-token"
const commit = "1".repeat(40)
const tree = "2".repeat(40)
const values = { ABOITEAU_ORIGIN: origin, ABOITEAU_CONVERSATION: conversation, ABOITEAU_TOOL_TOKEN: agentToolToken(containerToken) }

test("the registered commit capability hands off the exact local revision without a publisher", async () => {
  const prior = Object.keys(values).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, values)
  const originalFetch = globalThis.fetch
  const outbound: string[] = []
  let receipt = { committed: true, commit, tree }
  const commitRequest = { message: "Fix the test", paths: ["src/example.ts"] }
  const ports = {
    controlToken: containerToken,
    binding: async () => undefined,
    token: async () => { throw new Error("Unexpected GitHub credential lookup") },
    notify: async () => { throw new Error("Unexpected notification") },
    useWarm: <T>(task: () => Promise<T>) => task(),
    control: () => ({
      fetch: async (input: string, init?: RequestInit) => {
        expect(input).toBe("http://container/workspace/commit")
        expect(JSON.parse(String(init?.body))).toEqual(commitRequest)
        return Response.json(receipt)
      },
    }),
  }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    outbound.push(request.url)
    expect(request.headers.get("x-aboiteau-conversation")).toBe(conversation)
    const path = new URL(request.url).pathname.slice("/api".length)
    return handleAgentTool(request, path, ports)
  }) as typeof fetch
  try {
    type CommitTool = { name: string; execute(input: typeof commitRequest, context: unknown): Promise<{ content: string }> }
    const tools = new Map<string, CommitTool>()
    const editor = { add: (tool: CommitTool) => { tools.set(tool.name, tool) } }
    const context = { location: { directory: "/workspace" }, tool: { transform: async (fn: (value: typeof editor) => void) => fn(editor) } }
    await plugin.setup(context as unknown as Parameters<typeof plugin.setup>[0])
    expect(tools.has("publish_workspace")).toBe(false)
    const tool = tools.get("commit_workspace")
    expect(tool).toBeDefined()
    const result = await tool?.execute(commitRequest, {})
    expect(result?.content).toContain(commit + " (tree " + tree + ")")
    expect(result?.content).toContain(origin + "/workspace/?conversation=tenant%3Atest%3Aagent%3Adefault%3Areview")
    expect(result?.content).toContain("authorized reviewer")
    receipt = { ...receipt, tree: "" }
    const incomplete = await tool?.execute(commitRequest, {})
    expect(incomplete?.content).toContain("verify the commit and tree")
    expect(incomplete?.content).not.toContain(commit)
    expect(outbound).toEqual([origin + "/api/agent/commit", origin + "/api/agent/commit"])
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
