import { messageRoute } from "../src/index-messages"
import { beforeAll, describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { defaultConversationKey, defaultTenantAuth, issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

const BASE = "https://harness.test"
const API = { authorization: "Bearer test-token" }
const TENANT = { authorization: "" }

beforeAll(async () => { TENANT.authorization = (await defaultTenantAuth(env)).authorization })

async function sign(secret: string, timestamp: string, body: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  return "v0=" + Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function signed(body: string, secret = "test-secret") {
  const timestamp = String(Math.floor(Date.now() / 1000))
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": await sign(secret, timestamp, body),
  }
}

describe("worker surface", () => {
  it("answers health", async () => {
    const res = await SELF.fetch(`${BASE}/health`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
  })

  it("rejects API requests without a token", async () => {
    const res = await SELF.fetch(`${BASE}/api/conversations/demo`)
    expect(res.status).toBe(401)
  })

  it("returns conversation state with a tenant token", async () => {
    const res = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(defaultConversationKey("demo"))}`, { headers: TENANT })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ seen: [], pending: {} })
  })

  it("refuses the operator token on the tenant model catalogue and accepts a tenant key", async () => {
    const denied = await SELF.fetch(`${BASE}/api/models`, { headers: API })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: "operator_token_not_allowed" })
    const token = await issueTestTenantKey(env, tenantKeyScope("default", "default"), ["conversations:read"], "worker models fixture")
    const res = await SELF.fetch(`${BASE}/api/models`, { headers: { authorization: `Bearer ${token}` } })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { models: Array<{ ref: string }>; recommended: string }
    expect(data.models.length).toBeGreaterThan(0)
    expect(data.recommended).toContain("/")
  })

  it("serves settings with a token", async () => {
    const res = await SELF.fetch(`${BASE}/api/settings`, { headers: API })
    expect(res.status).toBe(200)
    const settings = (await res.json()) as { model: string; pollSeconds: number; version: number }
    expect(settings.model).toContain("/")
    expect(settings.pollSeconds).toBeGreaterThanOrEqual(2)
    expect(settings.version).toBe(1)
  })

  it("rejects invalid settings", async () => {
    const res = await SELF.fetch(`${BASE}/api/settings`, {
      method: "PUT",
      headers: { ...API, "content-type": "application/json" },
      body: JSON.stringify({ model: "not-a-model" }),
    })
    expect(res.status).toBe(400)
  })

  it("saves settings and bumps the version", async () => {
    const res = await SELF.fetch(`${BASE}/api/settings`, {
      method: "PUT",
      headers: { ...API, "content-type": "application/json" },
      body: JSON.stringify({ pollSeconds: 5 }),
    })
    expect(res.status).toBe(200)
    const settings = (await res.json()) as { pollSeconds: number; version: number }
    expect(settings.pollSeconds).toBe(5)
    expect(settings.version).toBe(2)
  })

  it("rejects invalid conversation keys", async () => {
    const res = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent("bad key!")}`, { headers: TENANT })
    expect(res.status).toBe(400)
  })

  it("answers the Slack url_verification challenge", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc123" })
    const res = await SELF.fetch(`${BASE}/slack/events`, { method: "POST", headers: await signed(body), body })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ challenge: "abc123" })
  })

  it("rejects a bad Slack signature", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc123" })
    const headers = await signed(body, "wrong-secret")
    const res = await SELF.fetch(`${BASE}/slack/events`, { method: "POST", headers, body })
    expect(res.status).toBe(401)
  })

  it("accepts a signed Slack event and routes it", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "evt_bot_1",
      event: { type: "message", channel: "C1", ts: "1", bot_id: "B1", text: "ignore me" },
    })
    const res = await SELF.fetch(`${BASE}/slack/events`, { method: "POST", headers: await signed(body), body })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
  })

  it("returns 400 for a signed malformed Slack event instead of throwing", async () => {
    const body = "{not-json"
    const res = await SELF.fetch(`${BASE}/slack/events`, { method: "POST", headers: await signed(body), body })
    expect(res.status).toBe(400)
    expect(await res.text()).toBe("invalid json")
  })

  it("forwards the public SSE cursor, resets expired cursors, and exposes legacy state inspection", async () => {
    const key = defaultConversationKey("public-events-replay")
    const stub = env.CONVERSATION.getByName(key)
    const completed = newTurn({ delivery: "queue", digest: "reply-cursor", state: "running" })
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put("seq", 9)
      await state.storage.put("events", [
        { seq: 7, event: { type: "assistant", text: "final reply", turnID: completed.id } },
        { seq: 8, event: { type: "settled", turnID: completed.id } },
        { seq: 9, event: { type: "assistant", text: "unrelated latest", turnID: "turn_other" } },
      ])
      await state.storage.put("state", {
        sessionID: "ses_current",
        phase: "idle",
        seen: [],
        pending: {},
      })
      const store = new ConversationStore(state.storage)
      await store.beginTurn(completed)
      await store.transitionTurn(completed.id, { state: "completed", startedAt: 1, finishedAt: 2 })
    })

    async function readStream(headers: Record<string, string> = {}): Promise<string> {
      const response = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(key)}/events`, {
        headers: { ...TENANT, ...headers },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let result = ""
      try {
        while (!result.includes(": connected\n\n")) {
          const next = await reader.read()
          if (next.done) break
          result += decoder.decode(next.value, { stream: true })
        }
      } finally {
        await reader.cancel()
      }
      return result
    }

    const resumed = await readStream({ "last-event-id": "8" })
    expect(resumed).toContain(`id: 9\nevent: assistant\ndata: {"type":"assistant","text":"unrelated latest","turnID":"turn_other"}`)
    expect(resumed).not.toContain("id: 8\n")
    expect(resumed).not.toContain("id: 7\n")

    const fromStart = await readStream()
    expect(fromStart).toContain("id: 7\n")
    expect(fromStart).toContain("id: 8\n")
    expect(fromStart).toContain("id: 9\n")

    const expired = await readStream({ "last-event-id": "1" })
    expect(expired.indexOf("event: reset\ndata: {\"type\":\"reset\"}")).toBeGreaterThanOrEqual(0)
    expect(expired).not.toMatch(/id: \d+\nevent: reset/)
    expect(expired.indexOf("event: reset")).toBeLessThan(expired.indexOf("id: 7\n"))
    expect(expired).toContain(": connected\n\n")

    const replyResponse = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(key)}/turns/${completed.id}/reply`, { headers: TENANT })
    expect(replyResponse.status).toBe(200)
    expect(replyResponse.headers.get("x-aboiteau-reply-cursor")).toBe("9")
    expect(await replyResponse.json()).toEqual({ available: true, reply: "final reply", replay: "retained" })

    const stateResponse = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(key)}`, { headers: TENANT })
    expect(stateResponse.status).toBe(200)
    expect(await stateResponse.json()).toMatchObject({ sessionID: "ses_current", phase: "idle" })
  })

  it("evicts beyond the 200-event retention window while keeping the exact-turn reply and global cursor", async () => {
    const key = defaultConversationKey("public-events-retention-eviction")
    const stub = env.CONVERSATION.getByName(key)
    const completed = newTurn({ delivery: "queue", digest: "reply-retention", state: "running" })
    await runInDurableObject(stub, async (_instance, state) => {
      // Seed pre-upgrade rows both with and without a turn identity.
      await state.storage.put("seq", 2)
      await state.storage.put("events", [
        { seq: 1, event: { type: "assistant", text: "legacy assistant without turnID" } },
        { seq: 2, event: { type: "assistant", text: "older reply snapshot", turnID: completed.id } },
      ])
      const store = new ConversationStore(state.storage)
      await store.beginTurn(completed)
      await store.transitionTurn(completed.id, { state: "completed", startedAt: 1, finishedAt: 2 })
      await store.appendEvent({ type: "assistant", text: "newest reply snapshot", turnID: completed.id })
      for (let index = 0; index < 199; index += 1) {
        await store.appendEvent({ type: "assistant", text: `unrelated ${index}`, turnID: "turn_other" })
      }
    })

    const turnURL = `${BASE}/api/conversations/${encodeURIComponent(key)}/turns/${completed.id}`
    const beforeEviction = await SELF.fetch(`${turnURL}/reply`, { headers: TENANT })
    expect(beforeEviction.headers.get("x-aboiteau-reply-cursor")).toBe("202")
    expect(await beforeEviction.json()).toEqual({ available: true, reply: "newest reply snapshot", replay: "retained" })
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new ConversationStore(state.storage)
      await store.appendEvent({ type: "assistant", text: "unrelated 199", turnID: "turn_other" })
      await store.appendEvent({ type: "assistant", text: "unrelated 200", turnID: "turn_other" })
    })

    const response = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(key)}/events`, {
      headers: { ...TENANT, "last-event-id": "1" },
    })
    expect(response.status).toBe(200)
    if (!response.body) throw new Error("event stream has no body")
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let stream = ""
    try {
      while (!stream.includes(": connected\n\n")) {
        const next = await reader.read()
        if (next.done) break
        stream += decoder.decode(next.value, { stream: true })
      }
    } finally {
      await reader.cancel()
    }
    expect(stream.startsWith('event: reset\ndata: {"type":"reset"}\n\n')).toBe(true)
    const replayedIDs = [...stream.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
    expect(replayedIDs).toEqual(Array.from({ length: 200 }, (_, index) => index + 5))
    expect(stream).not.toContain("older reply snapshot")
    expect(stream).not.toContain("newest reply snapshot")
    expect(stream).not.toContain("legacy assistant without turnID")

    const replyResponse = await SELF.fetch(`${turnURL}/reply`, { headers: TENANT })
    expect(replyResponse.status).toBe(200)
    expect(replyResponse.headers.get("x-aboiteau-reply-cursor")).toBe("204")
    expect(await replyResponse.json()).toEqual({ available: true, reply: "newest reply snapshot", replay: "retained" })

    const turnResponse = await SELF.fetch(turnURL, { headers: TENANT })
    expect(turnResponse.status).toBe(200)
    expect(await turnResponse.json()).toMatchObject({
      turn: { id: completed.id, state: "completed", output: { available: true, replay: "retained" } },
    })

    const currentStream = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(key)}/events`, {
      headers: { ...TENANT, "last-event-id": "203" },
    })
    expect(currentStream.status).toBe(200)
    if (!currentStream.body) throw new Error("event stream has no body")
    const currentReader = currentStream.body.getReader()
    const currentDecoder = new TextDecoder()
    let current = ""
    try {
      while (!current.includes(": connected\n\n")) {
        const next = await currentReader.read()
        if (next.done) break
        current += currentDecoder.decode(next.value, { stream: true })
      }
    } finally {
      await currentReader.cancel()
    }
    expect(current).toContain("id: 204\n")
  })

  it("rejects interactivity with an unknown action", async () => {
    const payload = JSON.stringify({ type: "block_actions", actions: [{ action_id: "nope", value: "{}" }] })
    const body = new URLSearchParams({ payload }).toString()
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = await sign("test-secret", timestamp, body)
    const res = await SELF.fetch(`${BASE}/slack/interactivity`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body,
    })
    expect(res.status).toBe(200)
  })

  it("returns 400 for a malformed conversation key instead of throwing", async () => {
    const res = await SELF.fetch(`${BASE}/api/conversations/%E0%A4%A`, { headers: TENANT })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "invalid conversation key" })
  })

  it("returns 400 for a malformed permission id instead of throwing", async () => {
    const res = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(defaultConversationKey("demo"))}/permissions/%E0%A4%A`, {
      method: "POST",
      headers: { ...TENANT, "content-type": "application/json" },
      body: JSON.stringify({ decision: "once" }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "invalid request id" })
  })

  it("rejects a non-string message body", async () => {
    const res = await SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(defaultConversationKey("demo"))}/messages`, {
      method: "POST",
      headers: { ...TENANT, "content-type": "application/json" },
      body: JSON.stringify({ text: 123 }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "empty message" })
  })

  it("accepts native write grant syntax only after API authentication and path validation", async () => {
    const url = `${BASE}/api/conversations/${encodeURIComponent(defaultConversationKey("native-write-grant-parse"))}/messages`
    const body = { text: "run the granted writer", idempotencyKey: "native-write:parse:1",
      nativeCheckGrant: { scope: "workspace-write-v1", paths: [".git/config"] } }
    const unauthorized = await SELF.fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const forbiddenPath = await SELF.fetch(url, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: JSON.stringify(body),
    })
    expect(unauthorized.status).toBe(401)
    expect(forbiddenPath.status).toBe(400)
    expect(await forbiddenPath.json()).toMatchObject({ error: "invalid nativeCheckGrant" })
  })

  it("rejects consumed invalid JSON before recording conversations or changing settings", async () => {
    const key = defaultConversationKey(`invalid-json-${crypto.randomUUID()}`)
    const conversationPath = `${BASE}/api/conversations/${encodeURIComponent(key)}`
    const malformed = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: "{",
    })
    const nullBody = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: "null",
    })
    const arrayBody = await SELF.fetch(`${conversationPath}/permissions/req-1`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: "[]",
    })
    const badField = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: JSON.stringify({ text: "hi", user: 7 }),
    })
    const badIdempotencyKey = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: JSON.stringify({ text: "hi", idempotencyKey: "bad key" }),
    })
    const numberText = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: JSON.stringify({ text: 123 }),
    })
    const blankText = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: JSON.stringify({ text: "  " }),
    })
    const missingText = await SELF.fetch(`${conversationPath}/messages`, {
      method: "POST", headers: { ...TENANT, "content-type": "application/json" }, body: JSON.stringify({}),
    })
    expect([malformed.status, nullBody.status, arrayBody.status, badField.status, badIdempotencyKey.status, numberText.status, blankText.status, missingText.status]).toEqual([400, 400, 400, 400, 400, 400, 400, 400])
    expect(await numberText.json()).toMatchObject({ error: "empty message" })
    expect(await blankText.json()).toMatchObject({ error: "empty message" })
    expect(await missingText.json()).toMatchObject({ error: "text is required" })
    const conversations = await SELF.fetch(`${BASE}/api/conversations`, { headers: API })
    expect(conversations.status).toBe(403)
    expect(await conversations.json()).toMatchObject({ code: "operator_token_not_allowed" })

    const beforeResponse = await SELF.fetch(`${BASE}/api/settings`, { headers: API })
    const before = await beforeResponse.json() as { version: number }
    for (const body of ["{", "null", "[]", JSON.stringify({ model: "bad" })]) {
      const invalidSettings = await SELF.fetch(`${BASE}/api/settings`, {
        method: "PUT", headers: { ...API, "content-type": "application/json" }, body,
      })
      expect(invalidSettings.status).toBe(400)
    }
    const afterResponse = await SELF.fetch(`${BASE}/api/settings`, { headers: API })
    const after = await afterResponse.json() as { version: number }
    expect(after.version).toBe(before.version)

    const invalidIntegration = await SELF.fetch(`${BASE}/api/onboarding/opencode/integrations/provider/connect/key`, {
      method: "POST", headers: { ...API, "content-type": "application/json" }, body: "[]",
    })
    expect(invalidIntegration.status).toBe(400)
  })

  it("rejects invalid integration bodies before transport and forwards valid JSON unchanged", async () => {
    const transportLog: { calls: number; integrationBodies: string[] } = {
      calls: 0,
      integrationBodies: [],
    }
    const stub = env.CONVERSATION.getByName("onboarding")
    await runInDurableObject(stub, async (instance) => {
      instance.transport = (port) => ({
        async fetch(input) {
          const request = input instanceof Request ? input : new Request(input)
          const path = new URL(request.url).pathname
          transportLog.calls++
          if (port === 4001 && path === "/status") {
            return Response.json({ initialized: true })
          }
          if (port === 4001 && path === "/configure") return Response.json({ ok: true })
          if (port === 4001 && path === "/start") return Response.json(accountingPolicyStart)
          if (port !== 4001 && path === "/api/config") return Response.json(accountingPolicyConfig)
          if (path.startsWith("/integrations/")) {
            transportLog.integrationBodies.push(await request.text())
          }
          return Response.json({ ok: true })
        },
      })
    })

    for (const body of ["{", "null", "[]"]) {
      const response = await SELF.fetch(`${BASE}/api/onboarding/opencode/integrations/provider/connect/key`, {
        method: "POST",
        headers: { ...API, "content-type": "application/json" },
        body,
      })
      expect(response.status).toBe(400)
    }
    expect(transportLog.calls).toBe(0)

    const originalBody = '{"apiKey":"secret-value","providerExtension":{"region":"test","flag":true}}'
    const validResponse = await SELF.fetch(`${BASE}/api/onboarding/opencode/integrations/provider/connect/key`, {
      method: "POST",
      headers: { ...API, "content-type": "application/json" },
      body: originalBody,
    })
    expect(validResponse.status).toBe(200)
    expect(transportLog.integrationBodies).toEqual([originalBody])
    expect(transportLog.calls).toBeGreaterThan(0)
  })

  it("does not expose control-plane routes through the onboarding proxy", async () => {
    for (const path of ["configure", "start", "restore", "seed-state", "checkpoint"]) {
      const res = await SELF.fetch(`${BASE}/api/onboarding/opencode/${path}`, {
        method: "POST",
        headers: { ...API, "content-type": "application/json" },
        body: "{}",
      })
      expect(res.status).toBe(404)
    }
  })

  it("rejects encoded traversal in the onboarding proxy", async () => {
    const res = await SELF.fetch(`${BASE}/api/onboarding/opencode/%2e%2e/configure`, {
      method: "POST",
      headers: { ...API, "content-type": "application/json" },
      body: "{}",
    })
    expect(res.status).toBe(404)
  })
})

describe("public message forwarding", () => {
  it("checks browser authority before the envelope and identity before text", async () => {
    const conversation = { fetch: async () => { throw new Error("unexpected fetch") } }
    for (const [body, browser, status, error] of [
      [{ nativeCheckGrant: null, user: false }, true, 403, "operator authorization required"],
      [{ nativeCheckGrant: null, user: false }, false, 400, "invalid user"],
      [{ nativeCheckGrant: null, idempotencyKey: "!" }, false, 400, "invalid nativeCheckGrant"],
      [{ text: "x", idempotencyKey: "" }, false, 400, "invalid idempotencyKey"],
      [{ text: "x", delivery: null }, false, 400, "invalid delivery options"],
    ] as const) {
      const request = new Request("https://example.org", { method: "POST", body: JSON.stringify(body) })
      const result = await messageRoute(request, conversation, undefined, { browser })
      expect(result.status).toBe(status)
      expect(await result.json()).toEqual({ error })
    }
  })
  it("replay preserves field order, whitespace and false without recording", async () => {
    const trace: unknown[] = []
    const conversation = { fetch: async (url: string, init?: RequestInit) => {
      trace.push(url, init?.body)
      return new Response(null, { status: 202 })
    } }
    const request = new Request("https://example.org", { method: "POST",
      body: JSON.stringify({ text: " x ", delivery: "queue", replaceQueue: false, user: "" }) })
    const result = await messageRoute(request, conversation, () => trace.push("record"), { replayOnly: true })
    expect(result.status).toBe(202)
    expect(trace).toEqual(["https://conversation/message/replay", '{"delivery":"queue","replaceQueue":false,"text":" x ","transport":"http"}'])
  })
})

it("validates the permission decision before counting UTF-16 note units", async () => {
  const send = (decision: string, message: unknown) => SELF.fetch(`${BASE}/api/conversations/${encodeURIComponent(defaultConversationKey("demo"))}/permissions/req`, {
    method: "POST", headers: TENANT, body: JSON.stringify({ decision, message }),
  })
  const long = "😀".repeat(251)
  expect(await (await send("unknown", long)).json()).toEqual({ error: "decision is required" })
  for (const note of [long, null]) {
    const response = await send("reject", note)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "message must be at most 500 characters" })
  }
})
