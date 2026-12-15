import { createExecutionContext, env as bindings, runInDurableObject, waitOnExecutionContext } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { Env } from "../src/env"
import worker from "../src/index"
import { drainSlackIntake, handleSlackIntake } from "../src/slack-intake"
import type { SlackPolicy } from "../src/slack-policy"
import { signedSlackEvent } from "./helpers/slack-events"

const teamID = "TDISPATCH"
const channel = "CDISPATCH"
const user = "UAUTHOR"
const original = { tenant_id: "room", agent_id: "agent" }
const selected: SlackPolicy = { mode: "selected", channelIDs: [channel], userIDs: [user], allowDMs: false }
const reaction = "POST https://slack.com/api/reactions.add"
const membership = `GET https://slack.com/api/conversations.members?channel=${channel}&limit=200`
let sequence = 0

interface Access {
  binding: { tenant_id: string | null; agent_id: string } | null
  policy: SlackPolicy | null
  members: string[]
  outage?: "database" | "policy" | "membership"
}

function dispatchFixture(storage: DurableObjectStorage, ts: string, policy: SlackPolicy | null) {
  const event = { type: "app_mention", channel, ts, user, text: "Synthetic dispatch" }
  const eventID = "Ev-dispatch-" + ts
  const thread = channel + ":" + ts
  const key = "tenant:room:agent:agent:" + thread
  const access: Access = { binding: original, policy, members: [user] }
  const http: string[] = []
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    const call = request.method + " " + request.url
    http.push(call)
    if (call === reaction) return Response.json({ ok: true })
    if (call !== membership) throw new Error("Unexpected Slack request")
    if (access.outage === "membership") return new Response(null, { status: 503 })
    return Response.json({ ok: true, members: access.members })
  })

  const unexpected: string[] = []
  const settings = vi.fn(async (name: string, url: string, init: RequestInit) => {
    if (name === "slack-intake:" + thread && url === "https://settings/slack/intake") {
      return handleSlackIntake(new Request(url, init), storage)
    }
    if (name === "global" && url === "https://settings/conversations") return Response.json({ ok: true })
    if (name === "workspace-directory:room" && url === "https://settings/agent-access/team/slack-check" &&
      JSON.parse(String(init.body)).agentID === original.agent_id) {
      if (access.outage === "policy") return new Response(null, { status: 503 })
      return Response.json(access.policy ? { teamID, bindings: [channel], policy: access.policy } : { policy: null })
    }
    unexpected.push(name + " " + url)
    throw new Error("Unexpected settings request")
  })
  const bind = vi.fn((_team: string, _channel: string) => ({ first: async () => {
    if (access.outage === "database") throw new Error("Database unavailable")
    return access.binding
  } }))
  const forward = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }))
  const conversation = vi.fn((_key: string) => ({ fetch: forward }))
  const env = {
    SLACK_SIGNING_SECRET: "test-secret", SLACK_BOT_TOKEN: "synthetic", SLACK_ALLOWED_USERS: user,
    SETTINGS: { getByName: (name: string) => ({ fetch: settings.bind(null, name) }) },
    TENANCY: { prepare: () => ({ bind }) }, CONVERSATION: { getByName: conversation },
  } as unknown as Env

  async function submit() {
    const context = createExecutionContext()
    const request = await signedSlackEvent(event, { teamID, eventID })
    const response = await worker.fetch(request, env, context)
    await response.text()
    await waitOnExecutionContext(context)
    expect(response.status).toBe(200)
  }
  const drain = () => drainSlackIntake(storage, env)
  const pendingKey = "slack-intake:pending:" + eventID
  const pending = () => storage.get<{ nextAt: number; attempts: number; key: string }>(pendingKey)
  async function terminal(state: "failed" | "delivered", attempts: number, calls: string[]) {
    await drain()
    expect(http).toEqual(calls)
    expect(unexpected).toEqual([])
    for (const args of bind.mock.calls) expect(args).toEqual([teamID, channel])
    expect((await storage.list({ prefix: "slack-intake:pending:" })).size).toBe(0)
    expect(await storage.getAlarm()).toBeNull()
    const receipts = await storage.list({ prefix: "slack-intake:receipt:" })
    expect([...receipts.values()]).toMatchObject([{ key, eventID, attempts, state,
      ...(state === "failed" ? { reason: "authorization-changed" } : {}) }])
    expect(conversation.mock.calls).toEqual(state === "failed" ? [] : [[key]])
    expect(forward).toHaveBeenCalledTimes(state === "failed" ? 0 : 1)
    if (state === "delivered") {
      expect(forward).toHaveBeenCalledWith("https://conversation/slack", expect.objectContaining({ method: "POST" }))
      expect(JSON.parse(String(forward.mock.calls[0]?.[1].body))).toMatchObject({ eventID, teamID, event, replyTs: ts })
    }
  }
  return { access, env, submit, drain, pending, pendingKey, key, terminal, conversation, http }
}

/** Keep the production mailbox transaction and control exactly when its alarm dispatches. */
async function withReceipt(check: (fixture: ReturnType<typeof dispatchFixture>, storage: DurableObjectStorage) => Promise<void>,
  policy: SlackPolicy | null = selected) {
  const ts = String(1710000000 + ++sequence) + ".000001"
  const mailbox = bindings.SETTINGS.getByName(`slack-intake:${channel}:${ts}`)
  await runInDurableObject(mailbox, async (instance, { storage }) => {
    const alarm = vi.spyOn(instance, "alarm").mockResolvedValue(undefined)
    try {
      const f = dispatchFixture(storage, ts, policy)
      await f.submit()
      expect(await f.pending()).toMatchObject({ attempts: 0, key: f.key })
      expect(f.http).toEqual([reaction])
      expect(f.conversation).not.toHaveBeenCalled()
      await check(f, storage)
    } finally {
      await storage.deleteAlarm()
      alarm.mockRestore()
      vi.unstubAllGlobals()
    }
  })
}

it.each([
  ["operator revokes the user", { operator: "UOTHER" }],
  ["saved policy disables access", { policy: { mode: "disabled", channelIDs: [], userIDs: [], allowDMs: false } }],
  ["selected user is removed", { policy: { ...selected, userIDs: ["UOTHER"] } }],
  ["channel membership is removed", { members: ["UOTHER"] }],
  ["channel is unbound", { binding: null }],
  ["binding loses its tenant", { binding: { ...original, tenant_id: null } }],
  ["channel moves to another tenant", { binding: { ...original, tenant_id: "other" } }],
  ["channel moves to a similarly named agent", { binding: { ...original, agent_id: "agent-b" } }],
] as const)("never forwards an accepted event after the %s", async (_reason, change) => {
  await withReceipt(async f => {
    if ("operator" in change) f.env.SLACK_ALLOWED_USERS = change.operator
    else Object.assign(f.access, change)
    await f.drain()
    await f.terminal("failed", 1, "members" in change ? [reaction, membership] : [reaction])
  })
})

it.each(["database", "policy", "membership"] as const)("retries a %s outage against the original receipt once", async outage => {
  await withReceipt(async (f, storage) => {
    const initial = await f.pending()
    f.access.outage = outage
    await f.drain()
    expect(f.conversation).not.toHaveBeenCalled()
    const retry = await f.pending()
    expect(retry).toEqual({ ...initial, attempts: 1, nextAt: expect.any(Number) })
    expect(retry?.nextAt).toBeGreaterThan(initial?.nextAt ?? 0)
    expect(await storage.getAlarm()).toBe(retry?.nextAt)
    f.access.outage = undefined
    await f.submit()
    expect(await f.pending()).toEqual(retry)
    await storage.put(f.pendingKey, { ...retry, nextAt: 0 })
    await f.drain()
    await f.terminal("delivered", 2, outage === "membership" ? [reaction, membership, reaction, membership] : [reaction, reaction, membership])
  })
})

it.each([selected, null])("delivers once with unchanged policy %j", async policy => {
  await withReceipt(async f => {
    await f.drain()
    await f.submit()
    await f.terminal("delivered", 1, policy ? [reaction, membership, reaction] : [reaction, reaction])
  }, policy)
})
