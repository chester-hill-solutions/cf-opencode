import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, describe, expect, it } from "vitest"
import worker from "../src/index"
import { inspect } from "../integrations/harness/connect"
import type { Env } from "../src/env"
import { agentToolToken } from "../src/agent-tool-token"
import { containerStartupEnvironment, feedbackPreflightCapability } from "../src/harness-feedback-config"
import { branchScope } from "../src/branch-grant"
import { sha256Hex } from "../src/control-auth"
import { ConversationStore } from "../src/state"
import { applyTenancySchema, type TenancyTestDatabase } from "./helpers/tenancy-schema"

const token = crypto.randomUUID()
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
const grant = {
  tokenSHA256: await sha256Hex(token), runID: crypto.randomUUID(),
  tenantID: "branches", agentID: "builder", repository: "https://github.com/example/demo",
  baseBranch: "main", expectedBaseCommit: "a".repeat(40), slots: ["tests", "docs"], expiresAt: new Date(Date.now() + 3600000).toISOString(),
}
const order = { slot: "tests", goal: "Add tests", acceptanceCriteria: "All tests pass." }

function runtime(grants: unknown[] = [grant], overrides: Partial<Env> = {}): Env {
  return {
    TENANCY_MODE: "strict", WORKSPACE_PINNED_STARTS: "true", BRANCH_MCP_GRANTS: JSON.stringify(grants),
    CONVERSATION: env.CONVERSATION, SETTINGS: env.SETTINGS, TENANCY: env.TENANCY, ...overrides,
  } as unknown as Env
}

function rpc(bindings: Env, params?: unknown, bearer = token) {
  return worker.fetch(new Request("https://harness.test/mcp/branches", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: params ? "tools/call" : "tools/list", params: params ?? {} }),
  }), bindings, ctx)
}

async function call(name: string, args: unknown, bindings = runtime(), bearer = token) {
  const response = await rpc(bindings, { name, arguments: args }, bearer)
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  const body = JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw)
  return body.result ?? body.error
}

describe("scoped branch delegation", () => {
  beforeAll(async () => {
    const db = env.TENANCY as unknown as TenancyTestDatabase
    await applyTenancySchema(db)
    await db.prepare("INSERT INTO tenants VALUES ('branches', 'team-branches', 'Branches', 1)").run()
    await db.prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('builder', 'branches', 'Builder', 1)").run()
  })

  it("requires a unique, unexpired, independent grant and a live strict tenant binding", async () => {
    expect((await rpc(runtime([], { BRANCH_MCP_GRANTS: undefined }))).status).toBe(404)
    expect((await rpc(runtime([grant], { WORKSPACE_PINNED_STARTS: undefined }))).status).toBe(404)
    expect((await rpc(runtime([grant], { WORKSPACE_PINNED_STARTS: "false" }))).status).toBe(404)
    expect((await rpc(runtime([]))).status).toBe(401)
    expect((await rpc(runtime([grant, grant]))).status).toBe(401)
    const inconsistent = { ...grant, tokenSHA256: "b".repeat(64), expectedBaseCommit: "c".repeat(40) }
    expect((await rpc(runtime([grant, inconsistent]))).status).toBe(401)
    expect((await rpc(runtime([{ ...grant, expectedBaseCommit: undefined }]))).status).toBe(503)
    expect((await rpc(runtime([{ ...grant, expiresAt: new Date(0).toISOString() }]))).status).toBe(401)
    expect((await rpc(runtime([grant], { API_TOKEN: token }))).status).toBe(401)
    expect((await rpc(runtime([grant], { MCP_TOKEN: token }))).status).toBe(401)
    expect((await rpc(runtime([grant], { TENANCY_MODE: "legacy" }))).status).toBe(503)
    expect((await rpc(runtime([{ ...grant, tenantID: "other" }]))).status).toBe(403)
    expect((await rpc(runtime([{ ...grant, baseBranch: "../bad" }]))).status).toBe(503)
  })

  it("withholds shared capabilities even when the branch is explicitly allowlisted", async () => {
    const key = (await branchScope(grant)).branches[0]?.key
    if (!key) throw new Error("Missing branch key")
    const policy = {
      AGENT_TOOLS_ORIGIN: "https://agent.test", AGENT_TOOLS_CONVERSATIONS: key,
      HARNESS_FEEDBACK_REPORTERS: key, HARNESS_FEEDBACK_REPOSITORY: "owner/repo",
      HARNESS_FEEDBACK_GITHUB_TOKEN: "test-token", HARNESS_FEEDBACK_REPORT_TOKEN: crypto.randomUUID(),
      HARNESS_FEEDBACK_ORIGIN: "https://feedback.test", CRAB_BROWSER_ACCESS_CLIENT_SECRET: "browser-secret",
      CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_MCP: "/browser",
    }
    const control = crypto.randomUUID()
    expect(containerStartupEnvironment(policy, key, control)).toEqual({ CONTROL_TOKEN: control })
    expect(feedbackPreflightCapability(policy, key)).toBeNull()
    await Promise.all(["publish", "code-chat", "triage", "credential-use", "commit"].map(async action => {
      const response = await worker.fetch(new Request(`https://harness.test/api/agent/${action}`, {
        method: "POST", headers: { "x-aboiteau-conversation": key, authorization: `Bearer ${agentToolToken(control)}` }, body: "{}",
      }), runtime(), ctx)
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: "branch_agent_tools_disabled" })
    }))
  })

  it("lists only scoped tools and rejects slot, turn and repository overrides", async () => {
    const response = await rpc(runtime())
    const raw = await response.text()
    expect(response.status, raw).toBe(200)
    const tools = JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw).result.tools
    expect(tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "branch_status", "cancel_branch", "list_branches", "read_branch", "start_branch",
    ])
    const result = await call("list_branches", {})
    expect(result.structuredContent.branches).toHaveLength(2)
    expect(result.structuredContent.expectedBaseCommit).toBe(grant.expectedBaseCommit)
    expect(JSON.stringify(result)).not.toContain(grant.tokenSHA256)
    expect((await call("start_branch", { ...order, slot: "admin" })).isError).toBe(true)
    expect((await call("start_branch", { ...order, repository: "https://github.com/example/other" })).structuredContent).toBeUndefined()
    expect((await call("cancel_branch", { slot: "tests", turnID: "../other" })).structuredContent).toBeUndefined()
    expect((await call("branch_status", { slot: "tests" })).structuredContent.status).toBe("unused")
  })

  it("restricts new pinned starts after grant verification while keeping existing receipts available", async () => {
    const active = [{ ...grant, runID: crypto.randomUUID() }]
    const denied = runtime(active, { WORKSPACE_FEATURE_FLAGS: '{"other":{"pinnedStarts":true}}' })
    expect((await call("start_branch", order, denied)).isError).toBe(true)
    expect((await call("branch_status", { slot: "tests" }, denied)).structuredContent.status).toBe("unused")
    const allowed = runtime(active, { WORKSPACE_FEATURE_FLAGS: '{"branches":{"pinnedStarts":true}}' })
    const { structuredContent } = await call("start_branch", order, allowed)
    const turnID = structuredContent.turn.id
    expect((await call("branch_status", { slot: "tests" }, denied)).structuredContent.turn.id).toBe(turnID)
    expect((await call("cancel_branch", { slot: "tests", turnID }, denied)).structuredContent.ok).toBe(true)
  })

  it("keeps unrelated follow-ups private and refuses to replace a pruned turn", async () => {
    const bindings = runtime([{ ...grant, runID: crypto.randomUUID() }])
    const { structuredContent: receipt } = await call("start_branch", order, bindings)
    const key = new URL(receipt.workURL).searchParams.get("conversation") ?? ""
    const stub = env.CONVERSATION.getByName(key)
    const exact = { slot: "tests", turnID: receipt.turn.id }
    await call("cancel_branch", exact, bindings)
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new ConversationStore(state.storage)
      const original = (await store.get()).turns?.[0]
      if (!original) throw new Error("Expected delegated turn")
      await store.patch({ turns: [original, { ...original, id: "operator" }] })
    })
    expect((await call("branch_status", { slot: "tests" }, bindings)).structuredContent.turn.id).toBe(exact.turnID)
    expect((await call("read_branch", { ...exact, turnID: "operator" }, bindings)).isError).toBe(true)
    await runInDurableObject(stub, async (_instance, state) => {
      await new ConversationStore(state.storage).patch({ turns: [] })
    })
    expect((await call("branch_status", { slot: "tests" }, bindings)).structuredContent.status).toBe("unavailable")
    expect((await call("start_branch", order, bindings)).isError).toBe(true)
    await runInDurableObject(stub, async (_instance, state) => {
      expect((await new ConversationStore(state.storage).get()).queue ?? []).toHaveLength(0)
    })
  })

  it("recovers after eviction and token rotation, without admission twice or drifting to a sibling", async () => {
    const [one, retry, sibling] = await Promise.all([
      call("start_branch", order), call("start_branch", order), call("start_branch", { ...order, slot: "docs" }),
    ])
    expect(one.structuredContent, JSON.stringify(one)).toMatchObject({ status: "claimed", turn: { state: "queued" } })
    const { turn, workURL, workingBranch } = one.structuredContent
    expect(retry.structuredContent.turn.id).toBe(turn.id)
    expect(sibling.structuredContent.workingBranch).not.toBe(workingBranch)
    expect(workURL).not.toContain(token)
    const key = new URL(workURL).searchParams.get("conversation") ?? ""
    expect(key).toMatch(/^tenant:branches:agent:builder:branch:/)
    const stub = env.CONVERSATION.getByName(key)
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new ConversationStore(state.storage)
      const snapshot = await store.get()
      expect(snapshot.queue).toHaveLength(1)
      expect(snapshot.turns).toHaveLength(1)
      expect(snapshot.workspaceRepository?.expectedBaseCommit).toBe(grant.expectedBaseCommit)
      expect(snapshot.workspaceRepository?.workingBranch).toBe(workingBranch)
      await store.patch({ turnKeys: {}, checkpointPending: true })
    })
    await expect(runInDurableObject(stub, (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
    const sameSlot = runtime([{ ...grant, slots: ["tests"] }])
    const original = await inspect("https://harness.test", token, undefined, (url, init) =>
      worker.fetch(new Request(url, init), sameSlot, ctx))
    const rotated = crypto.randomUUID()
    const bindings = runtime([{ ...grant, slots: ["tests"], tokenSHA256: await sha256Hex(rotated) }])
    expect((await rpc(bindings)).status).toBe(401)
    const resumed = await inspect("https://harness.test", rotated, original.scope, (url, init) =>
      worker.fetch(new Request(url, init), bindings, ctx))
    expect(resumed.branches).toMatchObject([{ slot: "tests", status: "claimed", turnID: turn.id, workURL, recovery: { checkpointPending: true } }])
    const recovered = await call("branch_status", { slot: "tests" }, bindings, rotated)
    expect(recovered.structuredContent).toMatchObject({ workURL, turn: { id: turn.id }, recovery: { checkpointPending: true } })
    expect((await call("start_branch", order, bindings, rotated)).structuredContent.turn.id).toBe(turn.id)
    expect((await call("start_branch", { ...order, goal: "Change scope" })).isError).toBe(true)
    const repinned = runtime([{ ...grant, expectedBaseCommit: "b".repeat(40) }])
    expect((await call("start_branch", order, repinned)).isError).toBe(true)
    expect((await call("branch_status", { slot: "tests" }, repinned)).isError).toBe(true)
    expect((await call("branch_status", { slot: "docs" }, bindings, rotated)).isError).toBe(true)
    const exact = { slot: "tests", turnID: turn.id }
    expect((await call("read_branch", exact)).structuredContent.available).toBe(false)
    expect((await call("cancel_branch", { ...exact, slot: "docs" })).isError).toBe(true)
    expect((await call("cancel_branch", exact)).structuredContent.cancellation.queuedCleared).toBe(true)
    expect((await call("start_branch", order)).structuredContent.turn.state).toBe("cancelled")
    expect((await call("branch_status", { slot: "docs" })).structuredContent.turn.state).toBe("queued")
  })
})
