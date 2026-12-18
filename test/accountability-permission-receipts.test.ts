import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationControlPlane } from "../src/conversation/control-plane"
import { ConversationStore } from "../src/state"
import type { makeClient } from "../src/opencode"
import {
  permissionDecisionReceiptSchema, recordPermissionDecision, type PermissionDecisionReceipt,
} from "../src/accountability/permission-receipts"

type Client = ReturnType<typeof makeClient>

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
