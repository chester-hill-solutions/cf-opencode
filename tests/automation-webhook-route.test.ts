import { preAuthProbes, conversationEffects, interactionPlan, workerAccess, workerDestination } from "../src/blood/api-worker-routes"
import { wasm, writeText } from "../src/blood/runtime"
import { expect, test } from "bun:test"
import { backend } from "../src/blood/backend"

test("webhook signing and route token plans preserve the path and domain separator", () => {
  const { prefix, settingsPath, ingestPath } = backend.automationWebhookRouteConstants()
  expect(prefix).toBe("/api/automations/webhooks/")
  expect(ingestPath).toBe("/automation-webhook-ingest")
  expect(settingsPath).toBe("/automation-webhook-settings")
  const path = backend.automationWebhookCredentialPath("01".repeat(12), "ab".repeat(17))
  const token = backend.automationWebhookRouteToken(path)
  expect(token.ok && Buffer.from(token.bytes).toString("hex")).toBe(path.slice(prefix.length))
  expect(backend.automationWebhookSigningPlan({ masterBytes: 32, purpose: "signature", path })).toEqual({
    ok: true, message: "aboiteau:automation-webhook:v1\0signature:" + path,
  })
})

test("the forwarded payload retains a full signed body, BOM and field order", () => {
  const body = "\ufeff" + "x".repeat(65_533)
  const payload = backend.automationWebhookPayload({ stamp: "1800000000", deliveryID: "id", path: "/p", body })
  expect(JSON.stringify(payload)).toBe(JSON.stringify({ body, deliveryID: "id", path: "/p", timestamp: 1800000000000 }))
})

test("settings planning keeps arbitrary JSON in the host and preserves forwarding order", () => {
  for (const input of [null, false, 0, ""]) {
    expect(backend.automationWebhookSettingsBodyPlan(input)).toEqual({
      kind: "response", status: 400, body: { error: "Invalid webhook settings." },
    })
  }
  for (const input of [[], true, { userID: "ignored", text: "\ud800" }]) {
    expect(backend.automationWebhookSettingsBodyPlan(input)).toEqual({
      kind: "forward", path: "/automation-webhook-settings", fields: ["userID", "input"],
    })
  }
})

test("Worker dispatch respects exact paths, prefix order and credential boundaries", () => {
  const token = crypto.randomUUID()
  const { prefix } = backend.automationWebhookRouteConstants()
  expect(workerDestination(prefix + token)).toBe("automation")
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  expect(workerDestination("/api/webhooks/github/tickets")).toBe("tickets")
  expect(workerDestination("/api/webhooks/github/tickets/")).toBe("github")
  expect(workerDestination("/api/check-collector")).toBe("api")
  expect(workerDestination("/api/check-collector/pending")).toBe("collector")
  expect(workerDestination("/api")).toBe("missing")
  expect(workerDestination("/v1")).toBe("provider")
  expect(workerDestination("/v10")).toBe("missing")
  expect(workerDestination("/mcp/branches")).toBe("branches")
  expect(workerDestination("/mcp/branches/")).toBe("missing")
  for (const path of ["/slack/events", "/slack/interactivity", "/slack/canary-route"]) {
    expect(workerDestination(path)).toBe("slack")
    expect(workerDestination(path + "/")).toBe("missing")
  }
})

test("workspace forwarding only records successful automation PUTs and queries reviews", () => {
  expect(conversationEffects(["workspace", "automation"]).workspace).toEqual({ query: false, recordOnSuccess: "PUT" })
  expect(conversationEffects(["workspace", "review"]).workspace).toEqual({ query: true })
  for (const route of ["checks", "publish", "sync"]) expect(conversationEffects(["workspace", route]).workspace).toEqual({ query: false })
  expect(conversationEffects(["workspace", "profile"]).workspace).toBeUndefined()
})

test("conversation effects match exact methods and segment counts", () => {
  expect(conversationEffects(["workspace", "__proto__"]).workspace).toBeUndefined()
  expect(conversationEffects(["permissions", "id"]).permission("POST")).toBe(true)
  expect(conversationEffects(["permissions"]).permission("POST")).toBe(false)
  expect(conversationEffects(["events"]).events("GET")).toMatchObject({ cursor: "last-event-id" })
  expect(conversationEffects(["events", ""]).events("GET")).toBe(false)
  expect(conversationEffects([]).deletion("DELETE")).toMatchObject({ cleanup: "/conversations/delete" })
  expect(conversationEffects([""]).deletion("DELETE")).toBe(false)
  expect(conversationEffects(["messages"]).message("post")).toBe(false)
})

test("bounded routes preserve exact agent paths and pre-auth probe order", () => {
  for (const name of ["triage", "publish", "code-chat", "commit", "credential-use", "workspace-status"]) {
    const path = "/api/agent/" + name
    for (const candidate of [path, path + "/", path.slice(4), "/api/agent/unknown"]) {
      const matches = candidate === path
      const { pointer, length } = writeText(candidate)
      expect(Boolean(wasm.agent_tool_route_matches(pointer, length))).toBe(matches)
      expect(backend.agentToolRouteMatches(candidate)).toBe(matches)
    }
    expect(workerDestination(path)).toBe("api")
    expect(preAuthProbes("api", new URL("https://test" + path))).toEqual(["agent"])
  }
  const url = new URL("https://test/api/agent/unknown")
  expect(preAuthProbes("api", url)).toEqual(["config", "auth", "transfer", "tenancy"])
  expect(preAuthProbes("mcp", url)).toEqual(["config", "auth", "transfer", "mcp", "tenancy"])
  for (const route of ["provider", "automation", "branches"] as const) expect(preAuthProbes(route, url)).toEqual([route])
})

test("public route-step contracts remain callable", () => {
  const step = backend.workerRouteStep
  expect(step("setupAuthority", "", 0)).toEqual({ status: 403, error: "operator authorization required" })
  expect(step("interactionAuthority", "", 1)).toEqual({ status: 401, error: "unauthorized" })
  expect(step("cancel", "a/b")).toEqual({ effect: "recordForward", url: "https://conversation/turns/a%2Fb/cancel" })
})

test("setup precedes MCP restrictions and exact session selection defers method reads", () => {
  const unread = { get method(): string { throw Error("unexpected method read") } }
  const setup = "/api//conversations/key/workspace/checks/project-setup/"
  for (const actor of ["session", "mcp"] as const) {
    expect(workerAccess(unread, setup, actor)).toMatchObject({ status: 403, error: "operator authorization required" })
  }
  expect(workerAccess(unread, setup, "api")).toMatchObject({ githubCI: true, browser: false })
  expect(workerAccess(unread, "/api/session/agent", "session")).toBe("select")
  expect(workerAccess({ method: "GET" }, "/api/session", "session")).toBe("context")
  expect(workerAccess({ method: "POST" }, "/api/session", "session")).toMatchObject({ githubCI: true, browser: true })
  expect(workerAccess(unread, "/api/session/", "api")).toMatchObject({ browser: false })
})

test("interaction and delete restrictions keep conversation keys and decoded IDs out of Wasm", () => {
  const id = crypto.randomUUID()
  const key = crypto.randomUUID()
  const path = "/api/conversations/" + key
  const denied = { status: 401, error: "unauthorized" }
  expect(workerAccess({ method: "POST" }, path + "/questions/" + id, "mcp")).toMatchObject(denied)
  expect(workerAccess({ method: "GET" }, path + "/questions", "mcp")).toMatchObject(denied)
  expect(workerAccess({ method: "DELETE" }, "/api/other/x/workspace/automation", "mcp")).toMatchObject(denied)
  expect(workerAccess({ method: "POST" }, path + "/questions/%FF", "mcp")).toMatchObject({ githubCI: false, browser: false })
  expect(interactionPlan("POST", ["turns", "%EF%BB%BFa%2Fb", "cancel"])).toEqual({ url: "https://conversation/turns/a%2Fb/cancel" })
  expect(interactionPlan("POST", ["questions", "%EF%BB%BF"])).toBeNull()
  for (const value of [key, id]) expect(Buffer.from(wasm.memory.buffer).includes(value)).toBe(false)
})


test("webhook credentials, stored paths and signed payloads stay out of shared Wasm memory", () => {
  const privateValue = (value: string) => expect(Buffer.from(wasm.memory.buffer).includes(value)).toBe(false)
  const suffix = crypto.randomUUID().replaceAll("-", "") + "aa"
  const path = backend.automationWebhookCredentialPath("01".repeat(12), suffix)
  privateValue(suffix)
  expect(backend.automationWebhookRouteToken(path).ok).toBe(true)
  privateValue(path)
  backend.automationWebhookSigningPlan({ masterBytes: 32, purpose: "signature", path })
  privateValue(path)
  const secret = crypto.randomUUID()
  const { body, webhook } = backend.webhookSettingsApply({
    action: "create", prior: null, config: { enabled: true, event: "event", fields: ["x"] },
    path, owner: "owner", version: crypto.randomUUID(), hasSecret: true, secret,
  })
  expect(body).toMatchObject({ secret })
  privateValue(secret)
  privateValue(path)
  const stored = { webhook, runs: [], rule: { enabled: true } }
  backend.automationsDeliveryFull(stored)
  privateValue(path)
  backend.webhookReceiveGate(webhook, path, 100, 100)
  privateValue(path)
  const marker = crypto.randomUUID()
  backend.webhookEvaluate(JSON.stringify({ event: "event", x: marker }), webhook, true)
  privateValue(marker)
  privateValue(path)
})

test("automation gates preserve getter order and keep private rule and receipt data host-side", () => {
  const reads: string[] = []
  const task = crypto.randomUUID()
  const rule = { get task() { reads.push("task"); return task }, enabled: true, ruleID: "r", revision: 1 }
  const expected = { get expectedRuleID() { reads.push("id"); return "r" }, expectedRevision: 1 }
  const absent = (marker: string) => expect(Buffer.from(wasm.memory.buffer).includes(marker)).toBe(false)
  expect(backend.automationsMatchesRule(rule, expected)).toBe(true)
  expect(reads).toEqual(["task", "id"])
  absent(task)
  expect(backend.automationsRuleEnabled(rule)).toBe(true)
  absent(task)
  const deliveryText = crypto.randomUUID()
  const run = { status: "queued", slackDelivery: "pending", deliveryText }
  const path = crypto.randomUUID()
  const url = crypto.randomUUID()
  const stored = { rule, webhook: { path }, runs: [run], slackDestination: { url } }
  expect(backend.automationsHasPendingDelivery(stored)).toBe(true)
  for (const marker of [task, deliveryText, path, url]) absent(marker)
  expect(backend.automationsDestinationCurrent(stored, { url })).toBe(true)
  for (const marker of [task, deliveryText, path, url]) absent(marker)
  expect(backend.automationsReadyGate(run).text).toBe(deliveryText)
  absent(deliveryText)
  backend.automationsAdmissionReceipt({ stored, rule, runID: "r", trigger: "manual", at: 1, outcome: { kind: "blocked" } })
  for (const marker of [task, deliveryText, path, url]) absent(marker)
})
