import { conversationEffects, workerDestination } from "../src/blood/api-worker-routes"
import { wasm } from "../src/blood/runtime"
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
  expect(workerDestination("/api")).toBe("slack")
  expect(workerDestination("/v1")).toBe("provider")
  expect(workerDestination("/v10")).toBe("slack")
  expect(workerDestination("/mcp/branches")).toBe("branches")
  expect(workerDestination("/mcp/branches/")).toBe("slack")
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
