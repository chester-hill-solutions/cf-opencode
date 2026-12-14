import { afterEach, describe, expect, it, vi } from "vitest"
import worker from "../src/index"
import type { Env } from "../src/env"
import { captureSlackIntake, signedSlackEvent } from "./helpers/slack-events"
import { captureSlackReactions, eyes } from "./helpers/slack-requests"

/**
 * Route-level coverage for the Slack adapters: the signature gate, the
 * interactivity decision mapping, and the conversation key each event uses.
 */

const SECRET = "test-secret"

async function sign(body: string, timestamp = String(Math.floor(Date.now() / 1000))): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  return `v0=${Array.from(new Uint8Array(mac)).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`
}

function harness() {
  const calls: Array<{ key: string; path: string; body: Record<string, unknown> }> = []
  const pending: Promise<unknown>[] = []
  const env = {
    SLACK_SIGNING_SECRET: SECRET,
    SLACK_BOT_TOKEN: "xoxb-test",
    TENANCY: { prepare: () => ({ bind: () => ({ first: async () => ({ tenant_id: "tenant-a", agent_id: "agent-a" }) }) }) },
    SETTINGS: captureSlackIntake(calls),
    CONVERSATION: {
      getByName(name: string) {
        return {
          async fetch(input: string, init?: RequestInit) {
            calls.push({
              key: name,
              path: new URL(input).pathname,
              body: JSON.parse(String(init?.body)) as Record<string, unknown>,
            })
            return Response.json({ ok: true })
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

function stubMembers(members: string[]): Record<string, unknown>[] {
  const feedback: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).endsWith("/chat.postEphemeral")) feedback.push(JSON.parse(String(init?.body)))
    return Response.json({ ok: true, members })
  })
  return feedback
}

function stubMembersFailure(): Record<string, unknown>[] {
  const feedback: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).endsWith("/chat.postEphemeral")) {
      feedback.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }
    return Response.json({ ok: false, error: "missing_scope" })
  })
  return feedback
}

async function interact(
  payload: Record<string, unknown>,
): Promise<{ response: Response; calls: ReturnType<typeof harness>["calls"] }> {
  const { env, ctx, calls, settle } = harness()
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const timestamp = String(Math.floor(Date.now() / 1000))
  const response = await worker.fetch(
    new Request("https://harness.test/slack/interactivity", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": await sign(body, timestamp),
      },
      body,
    }),
    env,
    ctx,
  )
  await settle()
  return { response, calls }
}

function permissionPayload(options: {
  userId?: string
  channelId?: string
  buttonChannel?: string
}): Record<string, unknown> {
  return {
    type: "block_actions",
    team: { id: "T1" },
    ...(options.userId ? { user: { id: options.userId } } : {}),
    ...(options.channelId ? { channel: { id: options.channelId } } : {}),
    actions: [
      {
        action_id: "oc_perm_always",
        value: JSON.stringify({
          key: "tenant:tenant-a:agent:agent-a:C1:dm",
          requestID: "req_1",
          ...(options.buttonChannel ? { channel: options.buttonChannel } : {}),
        }),
      },
    ],
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("Slack interactivity", () => {
  it("forwards an allow decision from a channel member", async () => {
    stubMembers(["U1", "U2"])
    const { response, calls } = await interact(
      permissionPayload({ userId: "U1", channelId: "C1", buttonChannel: "C1" }),
    )

    expect(response.status).toBe(200)
    expect(calls).toEqual([
      { key: "tenant:tenant-a:agent:agent-a:C1:dm", path: "/permission", body: { requestID: "req_1", decision: "always" } },
    ])
  })

  it("ignores an approval from someone outside the channel", async () => {
    const feedback = stubMembers(["U2"])
    const { response, calls } = await interact(
      permissionPayload({ userId: "U1", channelId: "C1", buttonChannel: "C1" }),
    )

    expect(response.status).toBe(200)
    expect(calls).toEqual([])
    expect(feedback).toContainEqual(expect.objectContaining({ user: "U1", text: expect.stringContaining("Only members") }))
  })

  it("ignores a button that belongs to another channel", async () => {
    stubMembers(["U1"])
    const { response, calls } = await interact(
      permissionPayload({ userId: "U1", channelId: "C1", buttonChannel: "C2" }),
    )

    expect(response.status).toBe(200)
    expect(calls).toEqual([])
  })

  it("fails closed when channel membership cannot be verified", async () => {
    const feedback = stubMembersFailure()
    const { response, calls } = await interact(
      permissionPayload({ userId: "U1", channelId: "C1", buttonChannel: "C1" }),
    )

    expect(response.status).toBe(200)
    expect(calls).toEqual([])
    expect(feedback).toContainEqual(expect.objectContaining({ user: "U1", text: expect.stringContaining("Couldn't verify") }))
  })

  it("rejects a bad signature without dispatching", async () => {
    const { env, ctx, calls, settle } = harness()
    const body = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions", actions: [] }) }).toString()
    const response = await worker.fetch(
      new Request("https://harness.test/slack/interactivity", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
          "x-slack-signature": "v0=bad",
        },
        body,
      }),
      env,
      ctx,
    )
    await settle()

    expect(response.status).toBe(401)
    expect(calls).toEqual([])
  })
})

describe("Slack event routing", () => {
  async function dispatch(event: Record<string, unknown>, eventID: string, reaction: ReturnType<typeof eyes>) {
    const { env, ctx, calls, settle } = harness()
    const assertReactions = captureSlackReactions()
    const response = await worker.fetch(await signedSlackEvent(event, { eventID }), env, ctx)
    await settle()
    assertReactions(reaction)
    return { status: response.status, calls }
  }

  it("uses one conversation per DM and replies without a thread", async () => {
    const { status, calls } = await dispatch(
      { type: "message", channel: "D1", channel_type: "im", ts: "10", user: "U1", text: "hello" },
      "evt_dm",
      eyes("D1", "10"),
    )
    expect(status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ key: "slack-intake:D1:dm", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:D1:dm" } })
    expect(calls[0]?.body.dispatch).not.toHaveProperty("replyTs")
  })

  it("uses the thread root for a threaded mention", async () => {
    const { calls } = await dispatch(
      { type: "app_mention", channel: "C1", ts: "11", thread_ts: "10", user: "U1", text: "<@UBOT> hello" },
      "evt_thread",
      eyes("C1", "11"),
    )
    expect(calls[0]).toMatchObject({ key: "slack-intake:C1:10", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:C1:10", dispatch: { replyTs: "10" } } })
  })

  it("roots a top-level mention at its own timestamp", async () => {
    const { calls } = await dispatch(
      { type: "app_mention", channel: "C1", ts: "12", user: "U1", text: "<@UBOT> hello" },
      "evt_top",
      eyes("C1", "12"),
    )
    expect(calls[0]).toMatchObject({ key: "slack-intake:C1:12", path: "/slack/intake", body: { key: "tenant:tenant-a:agent:agent-a:C1:12", dispatch: { replyTs: "12" } } })
  })
})
