import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, expect, it } from "vitest"
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import worker from "../src/index"
import type { Env } from "../src/env"
import { sha256Hex } from "../src/control-auth"
import { branchScope } from "../src/branch-grant"
import { ConversationStore } from "../src/state"
import { applyTenancySchema } from "./helpers/tenancy-schema"

const db = env.TENANCY as D1Database
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
const uri = "ui://aboiteau/branch-status/v1"
const mimeType = "text/html;profile=mcp-app"
const extension = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [mimeType] } } }
const bearer = crypto.randomUUID()
const grant = {
  tokenSHA256: await sha256Hex(bearer), runID: crypto.randomUUID(),
  tenantID: "app-tenant", agentID: "app-agent", repository: "https://github.com/test/private",
  baseBranch: "main", expectedBaseCommit: "b".repeat(40), slots: ["checks"],
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
}
const bindings = (changes = {}) => ({
  ...env, TENANCY_MODE: "strict", WORKSPACE_PINNED_STARTS: "true", BRANCH_MCP_GRANTS: JSON.stringify([{ ...grant, ...changes }]),
}) as Env

beforeAll(async () => {
  await applyTenancySchema(db)
  await db.prepare("INSERT INTO tenants VALUES ('app-tenant','app-team','App',1)").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('app-agent','app-tenant','Agent',1)").run()
})

function request(method: string, params: object, auth = bearer, modern = false) {
  const version = "2026-07-28"
  const meta = { [PROTOCOL_VERSION_META_KEY]: version, [CLIENT_CAPABILITIES_META_KEY]: extension }
  const rpc = { jsonrpc: "2.0", id: 1, method, params: modern ? { ...params, _meta: meta } : params }
  return new Request("https://branches.test/mcp/branches?ignored=private", {
    method: "POST", body: JSON.stringify(rpc), headers: {
      authorization: "Bearer " + auth, "content-type": "application/json", accept: "application/json, text/event-stream",
      "x-forwarded-host": "forged.invalid",
      ...(modern ? { "mcp-protocol-version": version, "mcp-method": method, "mcp-name": uri } : {}),
    },
  })
}

async function rpc(method: string, params = {}, modern = false) {
  const response = await worker.fetch(request(method, params, bearer, modern), bindings(), ctx)
  const raw = await response.text()
  expect(response.status, raw.slice(0, 500)).toEqual(200)
  return JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw)
}

it("advertises one static app on the read-only branch status tool with a text fallback", async () => {
  const hello = await rpc("initialize", {
    protocolVersion: "2025-11-25", clientInfo: { name: "test", version: "1" }, capabilities: extension,
  })
  expect(hello.result.capabilities).toMatchObject({ ...extension, resources: {} })
  const { tools } = (await rpc("tools/list")).result
  expect(tools).toHaveLength(5)
  for (const tool of tools) {
    if (tool.name === "branch_status") {
      expect(tool.annotations.readOnlyHint).toBe(true)
      expect(tool._meta.ui).toEqual({ visibility: ["model", "app"], resourceUri: uri })
    } else expect(tool._meta.ui).toEqual({ visibility: ["model"] })
  }
  const { result } = await rpc("tools/call", { name: "branch_status", arguments: { slot: "checks" } })
  expect(result.structuredContent.status).toBe("unused")
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
})

it("serves only the declared credential-free document to authorized legacy and modern hosts", async () => {
  const policy = { ui: { prefersBorder: true, permissions: {}, csp: {
    connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [],
  } } }
  expect((await rpc("resources/list")).result.resources).toMatchObject([{ uri, mimeType, _meta: policy }])
  for (const modern of [false, true]) {
    const document = (await rpc("resources/read", { uri }, modern)).result.contents[0]
    expect(document).toMatchObject({ uri, mimeType, _meta: policy })
    expect(document.text).toContain("<!doctype html>")
    expect(document.text).toContain('content="https://branches.test"')
    for (const forbidden of [bearer, grant.tokenSHA256, grant.runID, "app-tenant", "app-agent", grant.repository,
      "forged.invalid", "ignored=private", "start_branch", "cancel_branch", "innerHTML", "fetch(", "localStorage"]) {
      expect(document.text).not.toContain(forbidden)
    }
  }
  expect((await rpc("resources/read", { uri: uri + "/other" })).error).toBeDefined()
})

it("checks the original tenant and grant on every resource read and refresh", async () => {
  for (const [method, params] of [
    ["resources/read", { uri }],
    ["tools/call", { name: "branch_status", arguments: { slot: "checks" } }],
  ] as const) {
    const send = (target: Env, auth = bearer) => worker.fetch(request(method, params, auth), target, ctx)
    expect((await send(bindings(), "wrong")).status).toBe(401)
    expect((await send(bindings({ expiresAt: "2020-01-01T00:00:00.000Z" }))).status).toBe(401)
    expect((await send(bindings({ agentID: "missing" }))).status).toBe(403)
    expect((await send({ ...bindings(), WORKSPACE_PINNED_STARTS: "false" })).status).toBe(404)
  }
  const denied = await rpc("tools/call", { name: "branch_status", arguments: { slot: "elsewhere" } })
  expect(denied.result.isError).toBe(true)
})

it("refreshes the exact delegated turn without resubmitting, disclosing prompts or loading a sibling", async () => {
  const input = { slot: "checks", goal: "private goal", acceptanceCriteria: "private criteria" }
  const start = await rpc("tools/call", { name: "start_branch", arguments: input })
  const refresh = () => rpc("tools/call", { name: "branch_status", arguments: { slot: input.slot } })
  const [one, two] = await Promise.all([refresh(), refresh()])
  const receipt = start.result.structuredContent
  expect(one.result.structuredContent).toMatchObject({ turn: { state: "queued", id: receipt.turn.id }, workURL: receipt.workURL })
  expect(two.result).toEqual(one.result)
  expect(JSON.stringify(one.result)).not.toMatch(/private goal|private criteria|ignored=private|forged.invalid/)
  const key = (await branchScope(grant)).branches[0]?.key
  if (!key) throw new Error("Missing synthetic branch")
  const url = new URL(receipt.workURL)
  expect(url.origin).toBe("https://branches.test")
  expect(url.searchParams.get("conversation")).toBe(key)
  expect(url.searchParams.get("turn")).toBe(receipt.turn.id)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    expect((await new ConversationStore(state.storage).get()).queue).toHaveLength(1)
  })
})


it("lets a standard MCP client discover and read the same resource without a separate HTTP credential", async () => {
  const transport = new StreamableHTTPClientTransport(new URL("https://branches.test/mcp/branches"), {
    requestInit: { headers: { authorization: "Bearer " + bearer } },
    fetch: async (url, init) => worker.fetch(new Request(url, init), bindings(), ctx),
  })
  const client = new Client({ name: "test-client", version: "1" }, { capabilities: extension })
  try {
    await client.connect(transport)
    const listing = await client.listTools()
    const detail = listing.tools.find(tool => tool.name === "branch_status")
    expect(detail?._meta?.ui).toEqual({ visibility: ["model", "app"], resourceUri: uri })
    const resource = await client.readResource({ uri })
    expect(resource.contents).toMatchObject([{ uri, mimeType }])
    const status = await client.callTool({ name: "branch_status", arguments: { slot: "checks" } })
    expect(status.structuredContent).toMatchObject({ slot: "checks" })
  } finally { await client.close() }
})
