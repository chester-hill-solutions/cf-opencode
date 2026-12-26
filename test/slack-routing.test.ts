import { personalMemoryUser } from "../src/conversation/memory-port"
import type { SlackEventRequest } from "../src/conversation/requests"
import { afterEach, describe, expect, it, vi } from "vitest"
import worker from "../src/index"
import type { Env } from "../src/env"
import { captureSlackIntake, signedSlackEvent } from "./helpers/slack-events"
import { captureSlackReactions, eyes } from "./helpers/slack-requests"

const SECRET = "test-secret"

async function signature(body: string, timestamp = String(Math.floor(Date.now() / 1000))): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`))
  return `v0=${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`
}

function harness(options: { binding?: { tenant_id: string; agent_id: string } | null } = {}) {
  const calls: Array<{ key: string; path: string; body: Record<string, unknown>; method?: string }> = []
  const pending: Promise<unknown>[] = []
  const env = {
    SLACK_SIGNING_SECRET: SECRET,
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_BOT_USER_ID: "UBOT",
    SETTINGS: captureSlackIntake(calls),
    TENANCY: {
      prepare: () => ({ bind: () => ({ first: async () => options.binding === undefined ? { tenant_id: "tenant-a", agent_id: "agent-a" } : options.binding }) }),
    },
    CONVERSATION: {
      getByName(name: string) {
        return {
          async fetch(input: string | URL | Request, init?: RequestInit) {
            const request = input instanceof Request ? input : new Request(input, init)
            const key = request.headers.get("x-conversation-key") ?? name
            const path = new URL(request.url).pathname
            if (request.method === "GET") {
              calls.push({ key, path, method: request.method, body: {} })
              if (request.url !== "https://conversation/slack/engagement") throw new Error("Unexpected conversation lookup")
              return new Response(null, { status: 204 })
            }
            calls.push({
              key, path,
              body: await request.clone().json() as Record<string, unknown>,
            })
            return new Response("ok")
          },
        }
      },
    },
  } as unknown as Env
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext
  return { env, ctx, calls, settle: () => Promise.all(pending) }
}

function eventHarness(options?: Parameters<typeof harness>[0]) {
  const state = harness(options)
  const assertReactions = captureSlackReactions()
  async function settle(reaction?: ReturnType<typeof eyes>) {
    await state.settle()
    assertReactions(reaction)
  }
  return { ...state, settle }
}

async function sendEvent(event: Record<string, unknown>, eventID: string, reaction?: ReturnType<typeof eyes>) {
  const state = eventHarness()
  const response = await worker.fetch(await signedSlackEvent(event, { eventID, teamID: "T1" }), state.env, state.ctx)
  await state.settle(reaction)
  return { response, calls: state.calls }
}

async function sendAction(payload: Record<string, unknown>, opts: Parameters<typeof harness>[0] = {}) {
  const state = harness(opts)
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const timestamp = String(Math.floor(Date.now() / 1000))
  const response = await worker.fetch(new Request("https://harness.test/slack/interactivity", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": await signature(body, timestamp),
    },
    body,
  }), state.env, state.ctx)
  await state.settle()
  return { response, calls: state.calls }
}

function formPayload(actionID: "form_answer" | "form_cancel", opts: {
  channel?: string
  buttonChannel?: string
  user?: string
  key?: string
} = {}) {
  return {
    type: "block_actions",
    team: { id: "T1" },
    channel: { id: opts.channel ?? "C1" },
    ...(opts.user === undefined ? {} : { user: { id: opts.user } }),
    actions: [{
      action_id: actionID,
      value: JSON.stringify({
        key: opts.key ?? "tenant:tenant-a:agent:agent-a:C1:10.0",
        requestID: "form_123",
        channel: opts.buttonChannel ?? "C1",
        sessionID: "ses_456",
        ...(actionID === "form_answer" ? { field: "choice", value: "fast" } : {}),
      }),
    }],
  }
}

function membersResponse(result: { ok: boolean; members?: string[] }) {
  const feedback: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).endsWith("/chat.postEphemeral")) {
      feedback.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }
    return Response.json(result)
  })
  return feedback
}

afterEach(() => vi.unstubAllGlobals())

describe("signed Slack event routing", () => {
  it("ignores bot, subtype, self, top-level channel messages, and mention text on message events", async () => {
    const ignored = [
      { type: "message", channel: "C1", ts: "1", bot_id: "B1", text: "bot" },
      { type: "message", channel: "C1", ts: "2", subtype: "message_changed", text: "edit" },
      { type: "message", channel: "C1", ts: "3", user: "UBOT", text: "self" },
      { type: "message", channel: "C1", ts: "4", user: "U1", text: "ordinary channel message" },
      { type: "message", channel: "C1", ts: "5", user: "U1", text: "<@UBOT> duplicate mention event" },
    ]
    for (const [index, event] of ignored.entries()) {
      const { response, calls } = await sendEvent(event, `ignored-${index}`)
      expect(response.status).toBe(200)
      expect(calls).toEqual([])
    }
  })

  it("preserves the signed note actor and grants a personal audience only for DM intake", async () => {
    const cases = [
      { type: "message", channel: "D469", channel_type: "im", key: "D469:dm", audience: "U1" },
      { type: "app_mention", channel: "C469", channel_type: "channel", key: "C469:10", audience: undefined },
    ]
    for (const { key, audience, ...route } of cases) {
      const event = { ...route, ts: "10", user: "U1", text: "!memory" }
      const { calls } = await sendEvent(event, "note-" + route.channel, eyes(route.channel, event.ts))
      expect(calls).toMatchObject([{
        path: "/slack/intake",
        body: { key: "tenant:tenant-a:agent:agent-a:" + key, teamID: "T1", dispatch: { event } },
      }])
      const dispatch = calls[0]?.body.dispatch as SlackEventRequest
      expect(personalMemoryUser(dispatch.event, route.channel)).toBe(audience)
    }
  })

  it("accepts app mentions, DMs, and threaded followups", async () => {
    const mentioned = await sendEvent(
      { type: "app_mention", channel: "C1", ts: "10", user: "U1", text: "<@UBOT> hi" }, "mention", eyes("C1", "10"),
    )
    expect(mentioned.calls).toMatchObject([{ key: "slack-intake:C1:10", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:C1:10" } }])

    const dm = await sendEvent(
      { type: "message", channel: "D1", channel_type: "im", ts: "11", user: "U1", text: "hello" }, "dm", eyes("D1", "11"),
    )
    expect(dm.calls).toMatchObject([{ key: "slack-intake:D1:dm", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:D1:dm" } }])

    const followup = await sendEvent(
      { type: "message", channel: "C1", ts: "12", thread_ts: "10", user: "U1", text: "follow up" }, "thread", eyes("C1", "12"),
    )
    expect(followup.calls).toMatchObject([
      { key: "slack-intake:C1:10", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:C1:10" } },
      { key: "tenant:tenant-a:agent:agent-a:C1:10", path: "/slack/engagement", method: "GET" },
    ])
  })

  it("namespaces the conversation when the channel is bound", async () => {
    const state = eventHarness({ binding: { tenant_id: "tenant-a", agent_id: "agent-a" } })
    const response = await worker.fetch(
      await signedSlackEvent({ type: "app_mention", channel: "C1", ts: "20", user: "U1", text: "bound" }, { eventID: "bound" }),
      state.env, state.ctx,
    )
    await state.settle(eyes("C1", "20"))
    expect(response.status).toBe(200)
    expect(state.calls).toMatchObject([{
      key: "slack-intake:C1:20",
      path: "/slack/intake",
      body: { key: "tenant:tenant-a:agent:agent-a:C1:20" },
    }])
  })

  it("does not enqueue a bound Slack mention without a user identity", async () => {
    const state = eventHarness({ binding: { tenant_id: "tenant-a", agent_id: "agent-a" } })
    const request = await signedSlackEvent({ type: "app_mention", channel: "C1", ts: "20", text: "missing identity" })
    expect((await worker.fetch(request, state.env, state.ctx)).status).toBe(200)
    await state.settle()
    expect(state.calls).toEqual([])
  })

  it("refuses an unbound channel in strict mode without creating a legacy conversation", async () => {
    const state = eventHarness({ binding: null })
    const response = await worker.fetch(
      await signedSlackEvent({ type: "app_mention", channel: "C1", ts: "21", text: "unbound" }, { eventID: "unbound" }),
      state.env, state.ctx,
    )
    await state.settle()
    expect(response.status).toBe(503)
    expect(state.calls).toEqual([])
  })



  it("refuses an invalid binding row instead of routing it", async () => {
    const state = eventHarness({ binding: { tenant_id: "../evil", agent_id: "agent-a" } })
    const response = await worker.fetch(
      await signedSlackEvent({ type: "app_mention", channel: "C1", ts: "23", text: "invalid" }, { eventID: "invalid" }),
      state.env, state.ctx,
    )
    await state.settle()
    expect(response.status).toBe(503)
    expect(state.calls).toEqual([])
  })

  it("keeps tenant lookup failures retryable without writing a legacy receipt", async () => {
    const f = eventHarness({ binding: { tenant_id: "tenant-a", agent_id: "agent-a" } })
    const request = await signedSlackEvent({ type: "app_mention", channel: "C1", ts: "10", user: "U1", text: "read this" })
    const retry = request.clone()
    retry.headers.set("x-slack-retry-num", "1")
    const failed = await worker.fetch(request, {
      ...f.env,
      TENANCY: { prepare() { throw new Error("Tenant lookup unavailable") } },
    }, f.ctx)
    await f.settle()
    expect(failed.status).toBe(503)
    expect(f.calls).toEqual([])

    expect((await worker.fetch(retry, f.env, f.ctx)).status).toBe(200)
    await f.settle(eyes("C1", "10"))
    expect(f.calls).toMatchObject([{
      key: "slack-intake:C1:10", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:C1:10" },
    }])
  })
})

describe("Slack form action routing", () => {
  it("verifies channel membership and forwards an answer to /form, never /permission", async () => {
    membersResponse({ ok: true, members: ["U1", "U2"] })
    const { response, calls } = await sendAction(formPayload("form_answer", { user: "U1" }))
    expect(response.status).toBe(200)
    expect(calls).toEqual([{
      key: "tenant:tenant-a:agent:agent-a:C1:10.0",
      path: "/form",
      body: { sessionID: "ses_456", formID: "form_123", channel: "C1", field: "choice", value: "fast" },
    }])
  })

  it("forwards cancel as a cancel action after membership verification", async () => {
    membersResponse({ ok: true, members: ["U1"] })
    const { calls } = await sendAction(formPayload("form_cancel", { user: "U1" }))
    expect(calls).toEqual([{
      key: "tenant:tenant-a:agent:agent-a:C1:10.0",
      path: "/form",
      body: { sessionID: "ses_456", formID: "form_123", channel: "C1", cancel: true },
    }])
  })

  it("blocks wrong channel, missing user, and unverifiable membership", async () => {
    membersResponse({ ok: true, members: ["U1"] })
    const wrongChannel = await sendAction(formPayload("form_answer", { user: "U1", channel: "C1", buttonChannel: "C2" }))
    expect(wrongChannel.calls).toEqual([])

    const missingUser = await sendAction(formPayload("form_answer"))
    expect(missingUser.calls).toEqual([])

    membersResponse({ ok: false })
    const unavailable = await sendAction(formPayload("form_cancel", { user: "U1" }))
    expect(unavailable.calls).toEqual([])
  })

  it("blocks a stale button whose conversation key belongs to another tenant", async () => {
    const feedback = membersResponse({ ok: true, members: ["U1"] })
    const { response, calls } = await sendAction(formPayload("form_answer", {
      user: "U1", key: "tenant:t1:agent:a1:C1:10.0",
    }), { binding: { tenant_id: "t2", agent_id: "a2" } })
    expect(response.status).toBe(200)
    expect(calls).toEqual([])
    expect(feedback).toContainEqual(expect.objectContaining({ user: "U1", text: expect.stringContaining("another agent") }))
  })
})
