import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationControlPlane } from "../src/conversation/control-plane"
import { ConversationStore } from "../src/state"
import type { makeClient } from "../src/opencode"
import {
  permissionDecisionReceiptSchema, recordPermissionDecision, type PermissionDecisionReceipt,
} from "../src/accountability/permission-receipts"
import {
  API_APPROVAL_HEADERS, APPROVAL_ACTOR_HEADER, APPROVAL_ROUTE_HEADER, SLACK_APPROVAL_HEADERS,
} from "../src/conversation/approval-context"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"

type Client = ReturnType<typeof makeClient>

const controlRoutes: Record<string, unknown> = {
  "/status": { initialized: true }, "/configure": { ok: true }, "/start": accountingPolicyStart,
}
const apiRoutes: Record<string, unknown> = {
  "/api/config": accountingPolicyConfig, "/api/session": { data: { id: "ses_1" } }, "/api/session/ses_1/prompt": { data: {} },
  "/api/session/ses_1/context": { data: [{ id: "u1", type: "user", content: [{ type: "text", text: "hello" }] }] },
  "/api/session/ses_1/permission": { data: [{ id: "req_1", action: "shell", resources: ["rm -rf /"] }] },
}

function fakeContainer(replies: Array<Record<string, unknown>>) {
  async function permission(request: Request, path: string) {
    const requestPath = "/api/session/ses_1/permission/req_1"
    if (path === requestPath) return Response.json({ data: { id: "req_1", sessionID: "ses_1", action: "shell" } })
    if (path !== requestPath + "/reply") return new Response(null, { status: 404 })
    replies.push(await request.json<Record<string, unknown>>())
    return new Response(null, { status: 204 })
  }
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
      if (port === 4001) return json(controlRoutes[url.pathname] ?? { error: "not found" }, controlRoutes[url.pathname] ? 200 : 404)
      if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
      if (url.pathname.startsWith("/api/session/ses_1/permission/")) return permission(request, url.pathname)
      if (url.pathname === "/api/event") return new Response("", { status: 200 })
      if (url.pathname in apiRoutes) return json(apiRoutes[url.pathname])
      return json({ error: "not found" }, 404)
    },
  })
}

function fakeClient(replies: Array<Record<string, unknown>>, actions: Record<string, string>): Client {
  return {
    permission: {
      get: async ({ requestID }: { sessionID: string; requestID: string }) => ({
        id: requestID, sessionID: "ses_1", action: actions[requestID] ?? "shell",
      }),
      reply: async (body: Record<string, unknown>) => { replies.push(body) },
    },
  } as unknown as Client
}

function makeControl(runtime: DurableObjectState, conversationID: string, replies: Array<Record<string, unknown>>) {
  const store = new ConversationStore(runtime.storage)
  const client = fakeClient(replies, { req_1: "shell", req_2: "edit" })
  const control = new ConversationControlPlane({
    conversationID,
    storage: runtime.storage,
    store,
    withClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    withWarmClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    withAdmissionLock: async <T>(task: () => Promise<T>) => task(),
    hasPendingRuntimeUpgrade: async () => false,
    scheduleObservation: async () => {},
    writeSecret: async () => {},
  })
  return { store, control }
}

async function storedReceipts(runtime: DurableObjectState): Promise<PermissionDecisionReceipt[]> {
  const rows = await runtime.storage.list({ prefix: "permissionDecision:", limit: 128 })
  return [...rows.values()].map((value) => permissionDecisionReceiptSchema.parse(value))
}

async function seedPending(runtime: DurableObjectState) {
  await runtime.storage.put("state", {
    phase: "running",
    sessionID: "ses_1",
    turnID: "turn_1",
    settingsVersion: 4,
    pending: { req_1: "ses_1", req_2: "ses_1" },
    seen: [],
    turns: [{
      id: "turn_1", state: "running", acceptedAt: Date.now(), sessionID: "ses_1",
      delivery: "queue", digest: "digest",
    }],
  })
}

describe("permission decision receipts", () => {
  it("records a real browser answer once and preserves unknown HTTP or Slack context", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-receipts")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await seedPending(runtime)
      const replies: Array<Record<string, unknown>> = []
      const { control } = makeControl(runtime, runtime.id.toString(), replies)
      const first = await control.answerQuestion("req_1", { turnID: "turn_1", decision: "once" }, "work")
      const duplicate = await control.answerQuestion("req_1", { turnID: "turn_1", decision: "once" }, "work")
      const http = await control.answerQuestion("req_2", { decision: "reject" })
      const unknown = await control.onPermission(
        { requestID: "missing", decision: "reject" },
        undefined,
        { route: "slack", actor: { kind: "slack_user", id: null } },
      )
      return {
        statuses: [first.status, duplicate.status, http.status, unknown.status],
        receipts: await storedReceipts(runtime),
        replies,
        pending: (await new ConversationStore(runtime.storage).get()).pending,
      }
    })
    expect(result.statuses).toEqual([204, 409, 204, 404])
    expect(result.replies.map((reply) => reply.decision)).toEqual(["once", "reject"])
    expect(result.pending).toEqual({})
    expect(result.receipts.length).toBe(3)
    const browser = result.receipts.find((row) => row.requestID === "req_1")
    expect(browser).toMatchObject({
      decision: "allow_once", outcome: "sent", reasonCode: "operator_allow_once", action: "shell",
      route: "browser", actor: { kind: "session", id: null }, turnID: "turn_1", sessionID: "ses_1",
      policyRevision: { settingsVersion: 4, policyDigest: null },
    })
    const http = result.receipts.find((row) => row.requestID === "req_2")
    expect(http).toMatchObject({
      decision: "deny", outcome: "sent", reasonCode: "operator_deny", action: "edit",
      route: "http", actor: { kind: "unknown", id: null },
    })
    const unknown = result.receipts.find((row) => row.requestID === "missing")
    expect(unknown).toMatchObject({
      decision: "deny", outcome: "blocked", reasonCode: "unknown_request",
      route: "slack", actor: { kind: "slack_user", id: null },
    })
  })

  it("declares the exact trusted provenance header names and producer values", () => {
    expect(APPROVAL_ROUTE_HEADER).toBe("x-aboiteau-approval-route")
    expect(APPROVAL_ACTOR_HEADER).toBe("x-aboiteau-approval-actor")
    expect(API_APPROVAL_HEADERS).toEqual({
      "x-aboiteau-approval-route": "api", "x-aboiteau-approval-actor": "api_key",
    })
    expect(SLACK_APPROVAL_HEADERS).toEqual({
      "x-aboiteau-approval-route": "slack", "x-aboiteau-approval-actor": "slack_user",
    })
  })

  const provenanceCases: Array<{ label: string; headers: Record<string, string>; route: string; actor: string }> = [
    { label: "trusted api", headers: { ...API_APPROVAL_HEADERS }, route: "api", actor: "api_key" },
    { label: "trusted slack", headers: { ...SLACK_APPROVAL_HEADERS }, route: "slack", actor: "slack_user" },
    { label: "absent headers", headers: {}, route: "unknown", actor: "unknown" },
    { label: "unknown values", headers: { [APPROVAL_ROUTE_HEADER]: "forged", [APPROVAL_ACTOR_HEADER]: "admin" }, route: "unknown", actor: "unknown" },
    { label: "mismatched pair", headers: { [APPROVAL_ROUTE_HEADER]: "slack", [APPROVAL_ACTOR_HEADER]: "api_key" }, route: "unknown", actor: "unknown" },
    { label: "non-producer pair", headers: { [APPROVAL_ROUTE_HEADER]: "browser", [APPROVAL_ACTOR_HEADER]: "session" }, route: "unknown", actor: "unknown" },
  ]

  it.each(provenanceCases)("records /permission provenance for $label", async ({ label, headers, route, actor }) => {
    const stub = env.CONVERSATION.getByName("C1:permission-headers-" + label.replaceAll(" ", "-"))
    const receipt = await runInDurableObject(stub, async (instance, runtime) => {
      const replies: Array<Record<string, unknown>> = []
      instance.transport = fakeContainer(replies)
      const sent = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "hello" }),
      }))
      expect(sent.status).toBe(200)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const response = await instance.fetch(new Request("https://conversation/permission", {
        method: "POST", headers: { ...headers }, body: JSON.stringify({ requestID: "req_1", decision: "once" }),
      }))
      expect(response.status).toBe(200)
      expect(replies).toEqual([{ decision: "once" }])
      const receipts = await storedReceipts(runtime)
      expect(receipts.length).toBe(1)
      return receipts[0]
    })
    expect(receipt).toMatchObject({ route, actor: { kind: actor, id: null }, decision: "allow_once", outcome: "sent" })
  })

  it.each(["reset", "delete"] as const)("clears source-owned receipts on %s", async (action) => {
    const stub = env.CONVERSATION.getByName(`C1:accountability-receipts-${action}`)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      await recordPermissionDecision(runtime.storage, {
        conversationID: runtime.id.toString(), requestID: "req-clean", turnID: null, sessionID: "ses_1",
        decision: "allow_once", outcome: "sent", reasonCode: "operator_allow_once", action: "shell",
        actor: { kind: "unknown", id: null }, route: "unknown",
        policyRevision: { settingsVersion: null, policyDigest: null },
      })
      const before = (await storedReceipts(runtime)).length
      const response = await instance.fetch(new Request(`https://conversation/${action}`, {
        method: action === "reset" ? "POST" : "DELETE",
      }))
      return { before, status: response.status, after: (await storedReceipts(runtime)).length }
    })
    expect(result.before).toBe(1)
    expect(result.status).toBe(200)
    expect(result.after).toBe(0)
  })
})
