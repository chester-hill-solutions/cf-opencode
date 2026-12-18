import { createExecutionContext, env as bindings, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { Env } from "../src/env"
import worker from "../src/index"
import { drainSlackIntake, handleSlackIntake } from "../src/slack-intake"
import type { SlackPolicy } from "../src/slack-policy"
import { signedSlackEvent } from "./helpers/slack-events"
import { historyRuntime } from "./helpers/slack-retrieval"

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

function dispatchFixture(storage: DurableObjectStorage, ts: string, policy: SlackPolicy | null, reply = false) {
  const event = { type: "app_mention", channel, ts, user, text: "Synthetic dispatch",
    ...(reply ? { thread_ts: ts, ts: ts.split(".")[0] + ".000003" } : {}) }
  const eventID = "Ev-dispatch-" + ts
  const thread = channel + ":" + ts
  const key = "tenant:room:agent:agent:" + thread
  const access: Access = { binding: original, policy, members: [user] }
  const http: string[] = []
  const history = vi.fn(async (_request: Request) => Response.json({ ok: false }))
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    const call = request.method + " " + request.url
    http.push(call)
    if (call === reaction) return Response.json({ ok: true })
    if (call === "POST https://slack.com/api/conversations.history" || call === "POST https://slack.com/api/conversations.replies") return history(request)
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
  return { access, env, submit, drain, pending, pendingKey, key, terminal, conversation, http, history, forward, ts }
}

/** Keep the production mailbox transaction and control exactly when its alarm dispatches. */
async function withReceipt(check: (fixture: ReturnType<typeof dispatchFixture>, storage: DurableObjectStorage) => Promise<void>,
  policy: SlackPolicy | null = selected, reply = false) {
  const ts = String(1710000000 + ++sequence) + ".000001"
  const mailbox = bindings.SETTINGS.getByName(`slack-intake:${channel}:${ts}`)
  await runInDurableObject(mailbox, async (instance, { storage }) => {
    const alarm = vi.spyOn(instance, "alarm").mockResolvedValue(undefined)
    try {
      const f = dispatchFixture(storage, ts, policy, reply)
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

type Retrieval = Awaited<ReturnType<typeof historyRuntime>> & ReturnType<typeof dispatchFixture>
const message = { user: "UOTHER", channel, ts: "1700000000.000001", text: "private synthetic context" }
const page = () => Response.json({ ok: true, messages: [message] })
const denied = /Slack history unavailable/

async function withRetrieval(check: (f: Retrieval) => Promise<void>, options: { legacy?: boolean; queued?: boolean } = {}) {
  await withReceipt(async f => {
    await f.drain()
    const input = JSON.parse(String(f.forward.mock.calls[0]?.[1].body))
    const stub = () => bindings.CONVERSATION.getByName(f.key)
    const rows = await runInDurableObject(stub(), async (_instance, { storage }) => {
      const host = await historyRuntime(storage, f.env, f.key, options.queued)
      f.history.mockResolvedValueOnce(Response.json({ ok: false })).mockImplementation(async () => page())
      let failure: unknown
      if (!options.queued) host.runtime.beforeAck = async () => {
        expect((await host.store.get()).phase).toBe("admitting")
        await check({ ...f, ...host }).catch(error => { failure = error })
      }
      const response = await host.send(input)
      if (failure) throw failure
      expect(await response.json()).toEqual(options.queued ? expect.objectContaining({ queued: true }) : { ok: true, sessionID: "ses_slack" })
      if (options.queued) await host.promote()
      expect(await (await host.send(input)).json()).toMatchObject({ duplicate: true })
      expect(host.runtime.prompts).toBe(1)
      return host.runtime.rows
    })
    if (!options.queued) return
    await evictDurableObject(stub())
    await runInDurableObject(stub(), async (_instance, { storage }) => {
      const recovered = await historyRuntime(storage, f.env, f.key)
      recovered.runtime.rows = rows
      await check({ ...f, ...recovered })
      expect(recovered.runtime.prompts).toBe(0)
    })
  }, options.legacy ? null : selected, options.queued)
}

it.each([false, true])("filters prior bot commands in scoped history with no current ID (queued: %s)", async queued => {
  await withRetrieval(async f => {
    expect(f.env.SLACK_BOT_USER_ID).toBeUndefined()
    const ts = queued ? f.ts : message.ts
    f.history.mockResolvedValueOnce(Response.json({ ok: true, messages: [
      { ...message, ts, text: "<@UPREVIOUS> !remember team revoked-history" },
      { ...message, ts, text: "!rem<@UOLD>ember revoked-history-token" },
      { ...message, ts, text: "!remember<@UOLD> team revoked-history-boundary" },
      { ...message, ts, text: "<@UPREVIOUS> ordinary context" },
    ] }))
    const output = await f.read()
    expect(output).toContain("ordinary context")
    expect(output).not.toContain("revoked-history")
  }, { queued })
})

it("retrieves a lost channel window before acknowledgement once, even across competing calls and reload", async () => {
  await withRetrieval(async f => {
    expect(JSON.stringify(f.runtime.rows)).toContain("use slack_history once")
    const values = await Promise.all([f.read(), f.read()])
    expect(values.filter(value => value.includes(message.text))).toHaveLength(1)
    expect(values.join("")).not.toContain("Bearer")
    expect(await (await f.connect()).read()).toMatch(denied)
    expect(f.history).toHaveBeenCalledTimes(2)
    expect(await f.history.mock.calls[1]?.[0].json()).toEqual({ channel, latest: f.ts, inclusive: false, limit: 20 })
    expect(f.http.filter(call => call === membership)).toHaveLength(2)
  }, { legacy: true })
})

it("reopens the original queued thread after promotion with fresh authorization and bounded output", async () => {
  await withRetrieval(async f => {
    f.history.mockResolvedValueOnce(Response.json({ ok: true, messages: [
      ...Array.from({ length: 58 }, () => ({ ...message, ts: f.ts, text: "x".repeat(500) })),
      { ...message, ts: f.ts, thread_ts: "other", text: "wrong thread" }, { ...message, ts: f.ts },
      { ...message, ts: f.ts, text: "past message limit" },
    ] }))
    const recovered = await f.connect()
    const value = JSON.parse(await recovered.read())
    expect(value.status).toBe("partial")
    expect(value.untrustedHistory).toContain(message.text)
    expect(value.untrustedHistory).not.toContain("wrong thread")
    expect(value.untrustedHistory).not.toContain("past message limit")
    expect(value.untrustedHistory.length).toBeLessThanOrEqual(3000)
    expect(await f.history.mock.calls[1]?.[0].json()).toEqual({ channel, ts: f.ts, limit: 60 })
    expect(f.http.filter(call => call === membership)).toHaveLength(3)
  }, { queued: true })
})

it("rejects caller scope, obsolete session calls, competing prompts and broken durable evidence without a read", async () => {
  await withRetrieval(async f => {
    expect(await f.read({ channel: "COTHER" })).toMatch(denied)
    for (const change of [{ sessionID: "other" }, { id: "other" }, { messageID: "obsolete" }]) {
      expect(await f.read({}, change)).toMatch(denied)
    }
    const rows = f.runtime.rows
    for (const [index, change] of [
      [0, { inboxID: "msg_previous" }], [0, { item: { type: "user", delivery: "queue", payload: { text: "other" } } }],
      [3, { inboxID: "msg_competitor" }], [4, { assistantMessageID: "competing" }],
      [6, { name: "other" }], [8, { executed: true }], [8, { id: "other" }],
    ] as const) {
      f.runtime.rows = rows.map((row, i) => i === index ? { ...row, data: { ...row.data, ...change } } : row)
      expect(await f.read()).toMatch(denied)
    }
    f.runtime.rows = rows.filter(row => row.type !== "session.instructions.updated")
    expect(await f.read()).toMatch(denied)
    for (const type of ["session.inbox.enqueued", "session.execution.interrupted", "session.tool.success"]) {
      f.runtime.rows = rows.map((row, i) => i === 9 ? { ...row, type } : row)
      expect(await f.read()).toMatch(denied)
    }
    f.runtime.rows = rows
    f.runtime.synced = false
    expect(await f.read()).toMatch(denied)
    expect(f.history).toHaveBeenCalledTimes(1)
  })
})

it.each(["legacy removed", "legacy outage", "rebound", "revoked", "cancelled", "wrong target", "same session reused"] as const)(
  "does not retrieve on %s after queue promotion", async reason => {
    await withRetrieval(async f => {
      if (reason === "legacy removed") f.access.members = []
      if (reason === "legacy outage") f.access.outage = "membership"
      if (reason === "rebound") f.access.binding = { ...original, agent_id: "other" }
      if (reason === "revoked") f.access.policy = { ...selected, userIDs: [] }
      if (reason === "wrong target") await f.store.patch({ slack: { channel, replyTs: "1.0" } })
      if (reason === "cancelled") {
        const state = await f.store.get()
        await f.store.patch({ turns: state.turns?.map(turn => ({ ...turn, cancellation: { requested: true, observedStop: false, settled: false } })) })
      }
      if (reason === "same session reused") {
        const state = await f.store.get()
        await f.store.patch({ turnID: "other", budgetReservation: { reservationID: "successor", dispatched: true },
          turns: state.turns?.map(turn => ({ ...turn, id: "other", reservationID: "successor" })) })
      }
      expect(await f.read()).toMatch(denied)
      expect(f.history).toHaveBeenCalledTimes(1)
    }, { legacy: reason.startsWith("legacy"), queued: true })
  },
)

it.each(["membership", "turn", "invocation", "retry"] as const)("withholds data when %s changes during retrieval", async reason => {
  await withRetrieval(async f => {
    f.history.mockImplementationOnce(async () => {
      if (reason === "turn") await f.store.patch({ turnID: "replacement" })
      if (reason === "invocation") f.runtime.synced = false
      if (reason === "membership" || reason === "retry") f.access.members = []
      if (reason === "retry") return new Response(null, { status: 429, headers: { "retry-after": "0" } })
      return page()
    })
    const answer = await f.read()
    expect(answer).toMatch(denied)
    expect(answer).not.toContain(message.text)
    expect(f.history).toHaveBeenCalledTimes(2)
  }, { legacy: true })
})
