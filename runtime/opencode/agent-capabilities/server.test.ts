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

type Tool = { name: string; execute(input: unknown, context: unknown): Promise<{ content: string; output?: unknown }> }
type PluginContext = Parameters<typeof plugin.setup>[0]

async function withEnvironment<T>(environment: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const prior = Object.keys(environment).map(key => [key, process.env[key]] as const)
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function setupPlugin(): Promise<Map<string, Tool>> {
  const tools = new Map<string, Tool>()
  const editor = { add: (tool: Tool) => { tools.set(tool.name, tool) } }
  const context = { location: { directory: "/workspace" }, tool: { transform: async (fn: (value: typeof editor) => void) => fn(editor) } }
  await plugin.setup(context as unknown as PluginContext)
  return tools
}

test("the registered commit capability hands off the exact local revision without a publisher", async () => {
  await withEnvironment(values, async () => {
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
      const tools = await setupPlugin()
      expect(tools.has("publish_workspace")).toBe(false)
      expect(tools.has("github_repository_inspection")).toBe(false)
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
      expect(outbound).toEqual([
        origin + "/api/agent/commit",
        origin + "/api/agent/commit",
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

test("registers the fixed GitHub inspection consent tool and keeps unsafe values out of results", async () => {
  await withEnvironment({ ...values, ABOITEAU_GITHUB_CONSENT: "1" }, async () => {
    const originalFetch = globalThis.fetch
    const outbound: string[] = []
    const actions: Array<Record<string, unknown>> = []
    const ports = {
      controlToken: containerToken,
      binding: async () => undefined,
      token: async () => { throw new Error("Unexpected GitHub credential lookup") },
      notify: async () => { throw new Error("Unexpected notification") },
      useWarm: <T>(task: () => Promise<T>) => task(),
      control: () => ({ fetch: async () => { throw new Error("Unexpected container call") } }),
      credentialConsent: async (body: string) => {
        const parsed = JSON.parse(body) as Record<string, unknown>
        actions.push(parsed)
        if (parsed.action === "request") {
          return Response.json({
            requestId: "req_1", state: "pending", leaseState: null, outcome: "pending",
            operation: "github.repository.inspect", resource: parsed.resource,
            expiresAt: 1_800_000_300_000, receiptId: null, reason: null, secret: "raw-secret-value",
          })
        }
        if (parsed.action === "status") {
          return Response.json({
            requestId: "req_1", state: "approved", leaseState: "active", outcome: "approved",
            operation: "github.repository.inspect", resource: "example/repo",
            expiresAt: 1_800_000_300_000, receiptId: null, reason: null, secret: "raw-secret-value",
          })
        }
        if (parsed.action === "use") return Response.json({ accessible: true, receiptId: "att_1", secret: "raw-secret-value" })
        if (parsed.action === "release") {
          return Response.json({
            requestId: "req_1", state: "cancelled", leaseState: null, outcome: "cancelled",
            operation: "github.repository.inspect", resource: "example/repo",
            expiresAt: 1_800_000_300_000, receiptId: null, reason: null, secret: "raw-secret-value",
          })
        }
        return Response.json({ error: "Unexpected action." }, { status: 400 })
      },
    }
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      outbound.push(request.url)
      expect(request.headers.get("x-aboiteau-conversation")).toBe(conversation)
      expect(request.headers.get("authorization")).toBe("Bearer " + agentToolToken(containerToken))
      const path = new URL(request.url).pathname.slice("/api".length)
      return handleAgentTool(request, path, ports)
    }) as typeof fetch
    try {
      const tools = await setupPlugin()
      expect(tools.has("github_repository_inspection")).toBe(true)
      const tool = tools.get("github_repository_inspection")
      if (!tool) throw new Error("Missing consent tool")
      const requestResult = await tool.execute({ action: "request", repository: "example/repo" }, {})
      expect(requestResult.content).toContain("req_1")
      expect(requestResult.content).toContain("pending")
      expect(requestResult.content).toContain("Allow once")
      expect(requestResult.content).not.toContain("raw-secret-value")
      expect(actions[0]).toEqual({
        action: "request", ref: "vault://connection/github",
        operation: "github.repository.inspect", resource: "example/repo",
      })

      const statusResult = await tool.execute({ action: "status", requestId: "req_1" }, {})
      expect(statusResult.content).toContain("approved")
      expect(statusResult.content).toContain("action use")
      expect(statusResult.content).not.toContain("raw-secret-value")
      expect(actions[1]).toEqual({ action: "status", requestId: "req_1" })

      const useResult = await tool.execute({ action: "use", requestId: "req_1" }, {})
      expect(useResult.content).toContain("succeeded")
      expect(useResult.content).toContain("att_1")
      expect(useResult.content).not.toContain("raw-secret-value")
      expect(actions[2]).toEqual({ action: "use", requestId: "req_1", operationId: "req_1" })

      await tool.execute({ action: "use", requestId: "req_1", operationId: "op_custom" }, {})
      expect(actions[3]).toEqual({ action: "use", requestId: "req_1", operationId: "op_custom" })
      const releaseResult = await tool.execute({ action: "release", requestId: "req_1" }, {})
      expect(releaseResult.content).toContain("cancelled")
      expect(actions[4]).toEqual({ action: "release", requestId: "req_1" })

      const beforeInvalid = actions.length
      await expect(tool.execute({ action: "decision", requestId: "req_1" }, {})).rejects.toThrow("Action must be")
      await expect(tool.execute({ action: "request", repository: "https://github.com/example/repo" }, {})).rejects.toThrow("owner/name")
      await expect(tool.execute({ action: "use", requestId: "bad id" }, {})).rejects.toThrow("requestId")
      expect(actions).toHaveLength(beforeInvalid)
      expect(outbound).toHaveLength(beforeInvalid)
      expect(outbound[0]).toBe(origin + "/api/agent/credential-consent")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

test("discovers GitHub setup status and guides setup, stale and resource mismatch errors", async () => {
  await withEnvironment({ ...values, ABOITEAU_GITHUB_CONSENT: "1" }, async () => {
    const originalFetch = globalThis.fetch
    const outbound: string[] = []
    const actions: Array<Record<string, unknown>> = []
    let mode = "approval_required"
    const status = (state: string, resource: string | null) => ({
      ref: "vault://connection/github", provider: "github", operation: "github.repository.inspect",
      state, resource, setupPath: "/settings/#github", secret: "raw-secret-value",
    })
    const discoverResponses: Record<string, Record<string, unknown>> = {
      approval_required: status("approval_required", "example/repo"),
      missing: status("missing", null),
      expired: status("expired", "example/repo"),
      inconsistent: status("approval_required", null),
      malformed: { ...status("missing", null), setupPath: "https://evil.invalid/settings" },
    }
    const errors: Record<string, string> = {
      setup_error: "github_setup_required", stale: "stale", mismatch: "resource_mismatch",
    }
    const ports = {
      controlToken: containerToken,
      binding: async () => undefined,
      token: async () => { throw new Error("Unexpected GitHub credential lookup") },
      notify: async () => { throw new Error("Unexpected notification") },
      useWarm: <T>(task: () => Promise<T>) => task(),
      control: () => ({ fetch: async () => { throw new Error("Unexpected container call") } }),
      credentialConsent: async (body: string) => {
        const parsed = JSON.parse(body) as Record<string, unknown>
        actions.push(parsed)
        if (parsed.action === "discover") {
          const response = discoverResponses[mode]
          return response ? Response.json(response) : Response.json({ error: "Unexpected action." }, { status: 400 })
        }
        const code = errors[mode]
        if (code) return Response.json({ error: "host error", code, secret: "raw-secret-value" }, { status: 409 })
        return Response.json({ error: "Unexpected action." }, { status: 400 })
      },
    }
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      outbound.push(request.url)
      expect(request.headers.get("x-aboiteau-conversation")).toBe(conversation)
      const path = new URL(request.url).pathname.slice("/api".length)
      return handleAgentTool(request, path, ports)
    }) as typeof fetch
    try {
      const tools = await setupPlugin()
      const tool = tools.get("github_repository_inspection")
      if (!tool) throw new Error("Missing consent tool")

      const approval = await tool.execute({ action: "discover" }, {})
      expect(approval.content).toContain("approval_required")
      expect(approval.content).toContain("example/repo")
      expect(approval.content).toContain("/settings/#github")
      expect(approval.content).toContain("Allow once")
      expect(approval.content).not.toContain("raw-secret-value")
      expect(actions.at(-1)).toEqual({ action: "discover" })

      await tool.execute({ action: "discover", repository: "evil/other" }, {})
      expect(actions.at(-1)).toEqual({ action: "discover" })

      mode = "missing"
      const missing = await tool.execute({ action: "discover" }, {})
      expect(missing.content).toContain("missing")
      expect(missing.content).toContain("Settings > GitHub")
      expect(missing.content).toContain("/settings/#github")
      expect(missing.content).toContain("connect")
      expect(missing.content).toContain("discover again")
      expect(missing.content).not.toContain("raw-secret-value")

      mode = "expired"
      const expired = await tool.execute({ action: "discover" }, {})
      expect(expired.content).toContain("expired")
      expect(expired.content).toContain("example/repo")
      expect(expired.content).toContain("/settings/#github")
      expect(expired.content).toContain("reconnect")
      expect(expired.content).not.toContain("raw-secret-value")

      mode = "inconsistent"
      expect((await tool.execute({ action: "discover" }, {})).content).toContain("unrecognized status")
      mode = "malformed"
      const malformed = await tool.execute({ action: "discover" }, {})
      expect(malformed.content).toContain("unrecognized status")
      expect(malformed.content).not.toContain("evil.invalid")
      expect(malformed.content).not.toContain("raw-secret-value")

      mode = "setup_error"
      const setup = await tool.execute({ action: "request", repository: "example/repo" }, {})
      expect(setup.content).toContain("github_setup_required")
      expect(setup.content).toContain("/settings/#github")
      expect(setup.content).toContain("discover again")
      expect(setup.content).not.toContain("raw-secret-value")

      mode = "stale"
      const stale = await tool.execute({ action: "status", requestId: "req_1" }, {})
      expect(stale.content).toContain("stale")
      expect(stale.content).toContain("discover again")

      mode = "mismatch"
      const mismatch = await tool.execute({ action: "request", repository: "example/repo" }, {})
      expect(mismatch.content).toContain("resource_mismatch")
      expect(mismatch.content).toContain("discover")
      expect(mismatch.content).toContain("/settings/#github")
      expect(outbound.every(url => url === origin + "/api/agent/credential-consent")).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

test("makes no startup requests for legacy conversation keys", async () => {
  const legacy = { ...values, ABOITEAU_CONVERSATION: "synthetic" }
  await withEnvironment(legacy, async () => {
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
      calls++
      return new Response(null, { status: 404 })
    }) as typeof fetch
    try {
      const tools = await setupPlugin()
      expect(tools.has("github_repository_inspection")).toBe(false)
      expect(tools.has("use_credential")).toBe(true)
      expect(calls).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
