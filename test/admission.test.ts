import { describe, expect, it } from "vitest"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import type { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
import { ConversationStore, type SlackTarget } from "../src/state"
import { newTurn, turnDigest } from "../src/turns"
import { usageLogResponse } from "./helpers/usage-log"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { memoryServices } from "../src/conversation/memory-port"
import { conversationSettings } from "../src/vault"

/**
 * Two messages arriving together must admit exactly one turn and queue the
 * other. The queue drains after the first turn settles.
 */

function fakeContainer() {
  let prompted = false
  let answered = false
  const promptIDs: string[] = []
  const prompts: string[] = []

  const transport = (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/configure") return json({ ok: true })

        if (url.pathname === "/start") return json(accountingPolicyStart)
        if (url.pathname === "/checkpoint") return new Response(null, { status: 204 })
        return json({ error: "not found" }, 404)
      }

      if (url.pathname === "/api/config") return json(accountingPolicyConfig)

      if (["/api/session", "/api/session/ses_1"].includes(url.pathname)) return json({ data: { id: "ses_1" } })
      if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
      if (url.pathname === "/api/session/ses_1/prompt") {
        prompted = true
        const body = await request.json<{ id: string }>()
        promptIDs.push(body.id)
        prompts.push(JSON.stringify(body))
        return json({ data: {} })
      }
      if (url.pathname === "/api/session/ses_1/context") {
        const now = Date.now()
        return json({
          data: prompted
            ? [
                { id: "u1", type: "user", content: [{ type: "text", text: "hello" }] },
                ...(answered
                  ? [
                      {
                        id: "a1",
                        type: "assistant",
                        time: { created: now - 1, completed: now },
                        finish: "stop",
                        cost: 0,
                        content: [{ type: "text", text: "done" }],
                      },
                    ]
                  : []),
              ]
            : [],
        })
      }
      if (url.pathname === "/api/experimental/session/ses_1/log") {
        const now = Date.now()
        return usageLogResponse(input, "ses_1", answered
          ? [{ id: "a1", type: "assistant", cost: 0, time: { created: now - 1, completed: now } }]
          : [])
      }
      if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
      if (url.pathname === "/api/event") return new Response("", { status: 200 })
      return json({ error: "not found" }, 404)
    },
  })

  return { transport, promptIDs, prompts, answer: () => (answered = true) }
}

async function send(instance: { fetch(request: Request): Promise<Response> }, text: string) {
  const response = await instance.fetch(
    new Request("https://conversation/message", { method: "POST", body: JSON.stringify({ text }) }),
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function state(instance: { fetch(request: Request): Promise<Response> }) {
  const response = await instance.fetch(new Request("https://conversation/state"))
  return (await response.json()) as { phase?: string; queue?: unknown[] }
}

async function currentReservationID(storage: DurableObjectStorage) {
  const row = await storage.get<{ budgetReservation?: { reservationID: string } }>("state")
  const id = row?.budgetReservation?.reservationID
  if (!id) throw new Error("expected a durable budget reservation")
  return id
}

describe("simultaneous admissions", () => {
  it("does not replay forgotten or foreign notes when a queued Slack DM drains", async () => {
    const key = "D454:dm"
    const memory = memoryServices(() => conversationSettings(env, key))
    const shared = await memory.remember("team", "shared-454")
    const personal = await memory.remember("user", "owner-454", "U1")
    expect(await memory.remember("user", "foreign-454", "U2")).toMatchObject({ ok: true })
    if (!shared.ok || !personal.ok) throw new Error("missing synthetic notes")
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
      const fake = fakeContainer()
      instance.transport = fake.transport
      const slackAdapter: ConversationSlackAdapter = Reflect.get(instance, "slackAdapter")
      slackAdapter.slack = async () => ({ ok: true, messages: [
        { ts: "0.9", user: "U1", text: "<@UOLD> !remember revoked-dm" },
        { ts: "0.7", user: "U1", text: "!rem<@UOLD>ember revoked-dm-token" },
        { ts: "0.6", user: "U1", text: "!remember<@UOLD> team revoked-dm-boundary" },
        { ts: "0.8", user: "U1", text: "<@UOLD> valid context" },
      ] })
      const replies: { target: SlackTarget; text: string }[] = []
      slackAdapter.postFinalReply = async (target, text) => { replies.push({ target, text }) }
      const dm = async (text: string, ts: string) => (await instance.fetch(new Request("https://conversation/slack", {
        method: "POST", body: JSON.stringify({ eventID: "event-" + ts,
          event: { type: "message", user: "U1", channel: "D454", channel_type: "im", ts, text } }),
      }))).json()
      expect(await dm("first turn", "1")).toMatchObject({ ok: true, sessionID: "ses_1" })
      expect(fake.prompts[0]).toContain("owner-454")
      expect(fake.prompts[0]).toContain("shared-454")
      expect(fake.prompts[0]).toContain("valid context")
      expect(fake.prompts[0]).not.toMatch(/foreign-454|revoked-dm/)
      expect(await dm("follow up", "2")).toMatchObject({ queued: true })
      const stored = await runtime.storage.get<{ turnID: string; queue: { text: string }[] }>("state")
      expect(stored?.turnID).toBeTruthy()
      const queued = stored?.queue[0]?.text
      expect(queued).toContain("follow up")
      expect(await memory.forget({ scope: "team", index: 1, expectedId: shared.entry.id })).toMatchObject({ ok: true })
      expect(await memory.forget({ scope: "user", index: 1, expectedId: personal.entry.id }, "U1")).toMatchObject({ ok: true })
      expect(await memory.context("U1")).toEqual({ team: [], user: [] })
      expect((await memory.context("U2")).user).toMatchObject([{ text: "foreign-454" }])
      fake.answer()
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      if (!replies.length) await driveConversationJobs(instance, runtime.storage, ["reply:deliver"])
      expect(replies).toEqual([{ target: { channel: "D454" }, text: "done" }])
      const rows = await runtime.storage.list({ prefix: "finalReply:" })
      expect([...rows.values()]).toMatchObject([{
        turnID: stored?.turnID, sessionID: "ses_1", status: "delivered", attempts: 0, nextChunk: 1,
      }])
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      expect(replies).toHaveLength(1)
      expect(fake.prompts[1]).toContain("follow up")
      expect(fake.prompts[1]).not.toMatch(/(?:owner|shared|foreign)-454|revoked-dm/)
      expect(queued).not.toMatch(/(?:owner|shared|foreign)-454|revoked-dm/)
    })
  })

  it("preserves a legacy Slack queue payload and its original digest across eviction and dispatch", async () => {
    const stub = () => env.CONVERSATION.getByName("DOLD:dm")
    const text = '<memory scope="user">\n- legacy-454 café\n</memory>\n\nold request'
    const digest = "2c60ded8bb130a01553a113da0ebd942"
    expect(await turnDigest({ text, delivery: "queue" })).toBe(digest)
    const turn = newTurn({ state: "queued", delivery: "queue", digest })
    await runInDurableObject(stub(), async instance => {
      const admissions: ConversationAdmissions = Reflect.get(instance, "admissions")
      Reflect.get(instance, "slackAdapter").slack = async () => ({ ok: true })
      expect(await admissions.enqueue(text, { channel: "DOLD" }, { turn })).toMatchObject({ kind: "enqueued" })
    })
    await evictDurableObject(stub())
    await runInDurableObject(stub(), async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      expect((await store.get()).queue?.[0]).toMatchObject({ text, turnID: turn.id })
      expect((await store.getTurn(turn.id))?.digest).toBe(digest)
      const fake = fakeContainer()
      instance.transport = fake.transport
      Reflect.get(instance, "slackAdapter").slack = async () => ({ ok: true })
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      expect(fake.prompts).toHaveLength(1)
      expect(JSON.parse(fake.prompts[0] ?? "{}")).toMatchObject({ text })
      expect((await store.getTurn(turn.id))?.digest).toBe(digest)
    })
  })

  it("admits one message, queues the other, and drains after the turn", async () => {
    const stub = env.CONVERSATION.getByName("C1:simultaneous")
    await runInDurableObject(stub, async (instance, runtime) => {
      const fake = fakeContainer()
      instance.transport = fake.transport

      const [first, second] = await Promise.all([send(instance, "one"), send(instance, "two")])
      expect([first.status, second.status].sort()).toEqual([200, 202])
      const firstID = await currentReservationID(runtime.storage)
      expect(fake.promptIDs).toEqual([`msg_${firstID}`])
      expect((await state(instance)).queue).toHaveLength(1)

      // The first turn completes and settles.
      fake.answer()
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect((await state(instance)).phase).toBe("idle")

      // The queued message starts on the next alarm.
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const secondID = await currentReservationID(runtime.storage)
      expect(secondID).not.toBe(firstID)
      expect(fake.promptIDs).toEqual([`msg_${firstID}`, `msg_${secondID}`])
      expect((await state(instance)).queue).toHaveLength(0)
    })
  })
})
