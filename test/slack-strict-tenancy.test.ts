import { env as cloudflareEnv } from "cloudflare:test"
import { afterEach, describe, expect, it, vi } from "vitest"
import worker from "../src/index"
import type { Env } from "../src/env"

const SECRET = cloudflareEnv.SLACK_SIGNING_SECRET ?? "test-secret"
const TOKEN = cloudflareEnv.SLACK_BOT_TOKEN ?? "xoxb-test"

type HarnessOptions = {
  tenancy?: "unbound" | "throws" | "bound"
}

function harness(options: HarnessOptions = {}) {
  const dispatches: Array<{ key: string; path: string; body: Record<string, unknown> }> = []
  const registryWrites: Record<string, unknown>[] = []
  const conversationLookups: string[] = []
  const slackPosts: Array<{ url: string; body: Record<string, unknown>; init?: RequestInit }> = []
  const pending: Promise<unknown>[] = []
  const env = {
    SLACK_SIGNING_SECRET: SECRET,
    SLACK_BOT_TOKEN: TOKEN,
    SLACK_BOT_USER_ID: "UBOT",
    ...(options.tenancy ? {
      TENANCY: {
        prepare: () => ({
          bind: () => ({
            first: async () => {
              if (options.tenancy === "throws") throw new Error("sensitive database detail")
              return options.tenancy === "bound" ? { tenant_id: "t1", agent_id: "a1" } : null
            },
            all: async () => ({ results: [] }),
            run: async () => ({ meta: { changes: 0 } }),
          }),
        }),
      },
    } : {}),
    CONVERSATION: {
      getByName(name: string) {
        conversationLookups.push(name)
        return {
          async fetch(input: string | URL | Request, init?: RequestInit) {
            const request = input instanceof Request ? input : new Request(input, init)
            dispatches.push({
              key: request.headers.get("x-conversation-key") ?? name,
              path: new URL(request.url).pathname,
              body: await request.clone().json() as Record<string, unknown>,
            })
            return Response.json({ ok: true })
          },
        }
      },
    },
    SETTINGS: {
      getByName: () => ({
        async fetch(_input: string | URL | Request, init?: RequestInit) {
          if (init?.method === "POST") registryWrites.push(JSON.parse(String(init.body)) as Record<string, unknown>)
          return Response.json({ ok: true })
        },
      }),
    },
  } as unknown as Env
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext
  return {
    env,
    ctx,
    dispatches,
    registryWrites,
    conversationLookups,
    slackPosts,
    async settle() {
      await Promise.all(pending)
    },
    stubSlack() {
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.endsWith("/chat.postEphemeral") || url.endsWith("/chat.postMessage")) {
          const raw = input instanceof Request ? await input.clone().text() : String(init?.body)
          slackPosts.push({ url, body: JSON.parse(raw) as Record<string, unknown>, init })
          return Response.json({ ok: true })
        }
        return Response.json({ ok: true, members: ["U1"] })
      })
    },
  }
}

async function sign(body: string, timestamp: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`))
  return `v0=${Array.from(new Uint8Array(mac)).map(byte => byte.toString(16).padStart(2, "0")).join("")}`
}

async function send(path: string, payload: Record<string, unknown>, state: ReturnType<typeof harness>) {
  const body = path === "/slack/events"
    ? JSON.stringify(payload)
    : new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const timestamp = String(Math.floor(Date.now() / 1000))
  const response = await worker.fetch(new Request(`https://harness.test${path}`, {
    method: "POST",
    headers: {
      "content-type": path === "/slack/events" ? "application/json" : "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": await sign(body, timestamp),
    },
    body,
  }), state.env, state.ctx)
  await state.settle()
  return response
}

function appMention(threadTs?: string): Record<string, unknown> {
  return {
    type: "event_callback",
    team_id: "T1",
    event_id: "evt_1",
    event: { type: "app_mention", channel: "C1", ts: "10.1", ...(threadTs ? { thread_ts: threadTs } : {}) },
  }
}

function permissionPayload(key: string): Record<string, unknown> {
  return {
    type: "block_actions",
    team: { id: "T1" },
    channel: { id: "C1" },
    user: { id: "U1" },
    actions: [{
      action_id: "oc_perm_once",
      value: JSON.stringify({ key, requestID: "req_1" }),
    }],
  }
}

afterEach(() => vi.unstubAllGlobals())

describe("Slack strict tenancy ingress", () => {
  it("refuses an unbound channel without registry writes or conversation lookup", async () => {
    const state = harness({ tenancy: "unbound" })
    state.stubSlack()
    const response = await send("/slack/events", appMention("10"), state)

    expect(await response.text()).toBe("ok")
    expect(state.conversationLookups).toEqual([])
    expect(state.registryWrites).toEqual([])
    expect(state.slackPosts).toHaveLength(1)
    expect(state.slackPosts[0]).toMatchObject({
      url: "https://slack.com/api/chat.postMessage",
      body: {
        channel: "C1",
        thread_ts: "10",
        text: "This channel isn't connected to an agent yet, so I didn't run that. An operator can connect it in the workspace settings.",
      },
    })
    expect(state.slackPosts[0]?.init?.signal).toBeInstanceOf(AbortSignal)
  })

  it("fails closed when channel resolution throws without exposing the error", async () => {
    const state = harness({ tenancy: "throws" })
    state.stubSlack()
    const response = await send("/slack/events", appMention(), state)

    expect(await response.text()).toBe("ok")
    expect(state.conversationLookups).toEqual([])
    expect(state.registryWrites).toEqual([])
    expect(state.slackPosts).toHaveLength(1)
    expect(state.slackPosts[0]?.body.text).toContain("nothing ran")
    expect(state.slackPosts[0]?.body.text).not.toContain("sensitive database detail")
  })

  it("keeps legacy dispatch when tenancy is not bound", async () => {
    const state = harness()
    state.stubSlack()
    const response = await send("/slack/events", appMention(), state)

    expect(await response.text()).toBe("ok")
    expect(state.dispatches).toContainEqual(expect.objectContaining({ key: "C1:10.1", path: "/slack" }))
    expect(state.registryWrites).toContainEqual({ key: "C1:10.1" })
    expect(state.slackPosts).toEqual([])
  })

  it("refuses malformed tenant keys before membership checks or dispatch", async () => {
    const state = harness()
    state.stubSlack()
    await send("/slack/interactivity", permissionPayload("tenant::agent:a1:C1:10"), state)

    expect(state.dispatches).toEqual([])
    expect(state.slackPosts).toContainEqual(expect.objectContaining({
      url: "https://slack.com/api/chat.postEphemeral",
      body: expect.objectContaining({ text: "This response belongs to a malformed request." }),
    }))
    expect(state.slackPosts.some(post => post.url.endsWith("/chat.getUser"))).toBe(false)
  })

  it("refuses legacy controls while tenancy is bound", async () => {
    const state = harness({ tenancy: "bound" })
    state.stubSlack()
    await send("/slack/interactivity", permissionPayload("C1:10"), state)

    expect(state.dispatches).toEqual([])
    expect(state.slackPosts).toContainEqual(expect.objectContaining({
      body: expect.objectContaining({ text: expect.stringContaining("before tenancy was enabled") }),
    }))
  })

  it("still dispatches a valid agent control matching its channel binding", async () => {
    const state = harness({ tenancy: "bound" })
    state.stubSlack()
    await send("/slack/interactivity", permissionPayload("tenant:t1:agent:a1:C1:10"), state)

    expect(state.dispatches).toContainEqual({
      key: "tenant:t1:agent:a1:C1:10",
      path: "/permission",
      body: { requestID: "req_1", decision: "once" },
    })
  })
})
