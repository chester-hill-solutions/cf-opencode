import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationStore } from "../src/state"
import { runtimeCache } from "./helpers/runtime-cache"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { usageLogResponse, type UsageLogOptions } from "./helpers/usage-log"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import type { Conversation } from "../src/conversation"
import type { ConversationTurnExecution } from "../src/conversation/turn-execution"
import { ConversationFinalReplies } from "../src/conversation/final-replies"
import { chunkText } from "../src/adapters/slack"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { newTurn } from "../src/turns"

// The final-reply sender is stubbed separately. Ordinary settlement notices
// still go through the Slack adapter in the conversation's Worker isolate.
function withOfflineSlack(name: string, run: (
  instance: Conversation, runtime: DurableObjectState, expectPauseNotice: () => void,
) => Promise<void>) {
  return runInDurableObject(env.CONVERSATION.getByName("CREPLYTEST:" + name), async (instance, runtime) => {
    const posts: unknown[] = [], pending: Promise<unknown>[] = []
    const slack = Reflect.get(Reflect.get(instance, "slackAdapter"), "options")
    const waitUntil = slack.waitUntil
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (request.url !== "https://slack.com/api/chat.postMessage" || request.method !== "POST") {
        throw new Error("Unexpected external request during Slack settlement")
      }
      posts.push(await request.json())
      return Response.json({ ok: true, ts: "100.3" })
    })
    let expected: unknown[] = []
    try {
      slack.waitUntil = (task: Promise<unknown>) => pending.push(task)
      await run(instance, runtime, () => {
        expected = [{ channel: "CREPLYTEST", thread_ts: "100.1",
          text: "⚠️ Settlement paused: reservation release was not acknowledged; reservation retained" }]
        expect(posts).toEqual(expected)
      })
      await Promise.all(pending)
      // The adapter may catch failures, so count even rejected attempts.
      expect(outbound.mock.calls.length).toBe(expected.length)
      expect(posts).toEqual(expected)
    } finally {
      slack.waitUntil = waitUntil
      outbound.mockRestore()
    }
  })
}

async function fixture(instance: Conversation, runtime: DurableObjectState, failFirst: boolean, {
  text = "A concrete final answer.", execution,
}: { text?: string | null; execution?: UsageLogOptions["execution"] } = {}) {
  const store = new ConversationStore(runtime.storage), now = Date.now(), sessionID = "ses_reply_delivery"
  const messages = [
    { id: "u1", type: "user", content: [{ type: "text", text: "reply once" }], time: { created: now - 10 } },
    { id: "a1", type: "assistant", content: text === null ? [{ type: "reasoning", text: "PRIVATE_REASONING" }, { type: "tool-call", text: "PRIVATE_TOOL" }] : [{ type: "text", text }], finish: "stop", cost: 0.01,
      ...(execution === "interrupted" ? { error: { message: "Step interrupted" } } : {}),
      tokens: { input: 1, output: 1 }, time: { created: now - 5, completed: now } },
  ]
  let contextReads = 0, attempts = 0, checkpointCaptures = 0, prompts = 0
  const delivered: { text: string; channel: string; thread: string | undefined }[] = [], formats: ("markdown" | "text" | undefined)[] = []
  const sessionPath = `/api/session/${sessionID}`
  const runtimeResponses = new Map([
    ["/api/config", () => Response.json(accountingPolicyConfig)],
    [sessionPath, () => Response.json({ data: { id: sessionID } })],
    [`${sessionPath}/model`, () => new Response(null, { status: 204 })],
    [`${sessionPath}/prompt`, () => {
      prompts++
      return Response.json({ data: {} })
    }],
  ])
  instance.transport = port => ({ async fetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init), path = new URL(request.url).pathname
    if (path === "/health") return Response.json({ ok: true })
    if (port === 4001 && path === "/status") return Response.json({ initialized: true })
    if (port === 4001 && path === "/start") return Response.json(accountingPolicyStart)
    const runtimeResponse = runtimeResponses.get(path)
    if (runtimeResponse) return runtimeResponse()
    if (path.endsWith("/context")) { contextReads++; return Response.json({ data: messages }) }
    if (path.endsWith("/permission") || path.endsWith("/form")) return Response.json({ data: [] })
    if (path.endsWith("/log")) return usageLogResponse(request, sessionID, messages, { execution })
    throw new Error("Unexpected provider/session/control side effect")
  } })
  await Reflect.get(instance, "controlPlane").token()
  runtimeCache(instance).markVerified(instance.transport(4000), accountingPolicyStart.opencodeGeneration, true)
  const reservationID = crypto.randomUUID(), central = env.SETTINGS.getByName("tenant:default:agent:default")
  const reserve = await central.fetch("https://settings/usage/reserve", { method: "POST", body: JSON.stringify({ conversationID: runtime.id.toString(), reservationID, costUSD: 0.1 }) })
  expect(reserve.status).toBe(200)
  const { date } = await reserve.json() as { date: string }
  await store.patch({ phase: "running", sessionID, transport: "slack", slack: { channel: "CREPLYTEST", replyTs: "100.1" }, runStartedAt: now - 20,
    budgetReservation: { reservationID, date, dispatched: true } })
  const turn = Reflect.get(instance, "turnExecution") as ConversationTurnExecution
  const options = Reflect.get(turn, "options")
  options.checkpoints = { capture: async () => { checkpointCaptures++; return true } }
  const finalReplies = Reflect.get(instance, "finalReplies"), replyOptions = Reflect.get(finalReplies, "options")
  const realSchedule = replyOptions.schedule
  replyOptions.schedule = (at: number) => realSchedule(at + 60000) // Test clock owns physical wakes.
  replyOptions.send = async (target: { channel: string; replyTs?: string }, text: string, format?: "markdown" | "text") => {
    attempts++
    if (failFirst && attempts === 1) throw new Error("Synthetic transient Slack response failure")
    formats.push(format)
    delivered.push({ text, channel: target.channel, thread: target.replyTs })
  }
  const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
  await scheduler.schedule("turn:observe", Date.now(), { reservationID, reservationDate: date, sessionID, reason: "reply-regression" })
  async function dueReplies() {
    for (const [key, value] of await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })) {
      if (value.status === "pending") await runtime.storage.put(key, { ...value, nextAttemptAt: Date.now() - 1 })
    }
  }
  async function delivery() { await dueReplies(); await driveConversationJobs(instance, runtime.storage, ["reply:deliver"]) }
  return { store, scheduler, finalReplies, replyOptions, delivered, formats, delivery, dueReplies, attempts: () => attempts, contextReads: () => contextReads, checkpoints: () => checkpointCaptures, prompts: () => prompts }
}

async function trackRequestedStop(store: ConversationStore): Promise<string> {
  const state = await store.get()
  const turn = newTurn({ delivery: "queue", digest: "stop-reply", state: "running" })
  await store.beginTurn({ ...turn, sessionID: state.sessionID, reservationID: state.budgetReservation?.reservationID,
    executionBaseline: 0, cancellation: { requested: true, observedStop: false, settled: false } }, { active: true })
  return turn.id
}

function refuseFirstRelease(instance: Conversation) {
  const release = instance.releaseBudgetReservation.bind(instance)
  let attempts = 0
  instance.releaseBudgetReservation = async (reservation) => {
    if (++attempts === 1) return false
    return release(reservation)
  }
  return () => attempts
}

beforeEach(async () => {
  await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, runtime) => runtime.storage.deleteAll())
  await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }) })
})

describe("final Slack response acknowledgement", () => {
  it("keeps reply text, targets and turn context out of reusable Blood memory", () => {
    const channel = crypto.randomUUID(), text = crypto.randomUUID()
    const before = new Uint8Array(wasm.memory.buffer).slice()
    const payload = backend.finalReplyPayload({ text, channel, sourceDigest: "d", replyFormat: null })
    expect(payload).toEqual({ schemaVersion: 1, text })
    expect(backend.finalReplyParse({ value: { target: { channel }, text } })).toEqual({ ok: false, error: "state" })
    expect(backend.finalReplySourceMatches({ schemaVersion: 1, rowText: text, sourceText: text })).toBe(true)
    expect(backend.finalReplyPlan("segments", { text })).toEqual([text])
    expect(backend.finalReplyTurn({ seen: [], pending: {}, slack: { channel } }, "missing")).toBeNull()
    const after = new Uint8Array(wasm.memory.buffer)
    expect(after.length).toBe(before.length)
    expect(after.every((byte, index) => byte === before[index])).toBe(true)
  })

  it("skips hold getters on verified stops and cancellation checks while held", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("CREPLYTEST:reply-stages"), async (instance, runtime) => {
      const f = await fixture(instance, runtime, false)
      const state = await f.store.get()
      const turn = newTurn({ delivery: "queue", digest: "legacy", state: "running" })
      const legacy = { ...turn, sessionID: state.sessionID, reservationID: state.budgetReservation?.reservationID }
      await f.finalReplies.prepare({ ...state, turnID: undefined }, "held", "held")
      const store = Object.create(f.store) as ConversationStore
      const replies = new ConversationFinalReplies({ ...f.replyOptions, store })
      Object.defineProperty(legacy, "cancellation", { configurable: true, get() { throw new Error("read cancellation while held") } })
      store.get = async () => ({ ...state, turns: [legacy] })
      expect(await replies.deliver()).toHaveProperty("rescheduleAt")
      Object.defineProperty(legacy, "cancellation", { enumerable: true, value: { verified: true, observedStop: true } })
      store.get = async () => ({ ...state, turns: [legacy], get budgetReservation(): never { throw new Error("read hold after stop") } })
      expect(await replies.deliver()).toBeUndefined()
      expect(await replies.hasPending()).toBe(false)
      expect(f.attempts()).toBe(0)
    })
  })

  it("delivers a terminal text reply through normal settlement without an outage", async () => {
    await withOfflineSlack("delivery-control", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      expect(f.delivered).toEqual([{ text: "A concrete final answer.", channel: "CREPLYTEST", thread: "100.1" }])
      expect((await f.store.get()).phase).toBe("idle")
      expect((await f.store.get()).budgetReservation).toBeUndefined()
    })
  })

  it("persists bounded Markdown segments for a UTF-8 reply above the legacy limit", async () => {
    await withOfflineSlack("byte-limit", async (instance, runtime) => {
      const text = "é".repeat(49_152) + "!"
      expect(new TextEncoder().encode(text).byteLength).toBe(98_305)
      const f = await fixture(instance, runtime, false, { text })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])

      const rows = await runtime.storage.list({ prefix: "finalReply:" })
      const [row] = [...rows.values()] as [{ schemaVersion: number; text: string; segments: string[]; nextChunk: number; status: string }]
      expect(rows.size).toBe(1)
      expect(row).toMatchObject({ schemaVersion: 2, text, nextChunk: 0, status: "pending" })
      expect(row.segments.length).toBeGreaterThan(1)
      expect(row.segments.every(segment => segment.length <= 3900)).toBe(true)
      expect(await f.store.get()).toMatchObject({ phase: "idle" })
      expect((await f.store.get()).budgetReservation).toBeUndefined()
      for (let wake = 0; wake < 30; wake++) {
        await f.delivery()
        const current = (await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })).values().next().value
        if (current?.status === "delivered") break
      }
      const finalRows = await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })
      expect(finalRows.values().next().value).toMatchObject({ schemaVersion: 2, text, status: "delivered", nextChunk: row.segments.length })
      expect(f.delivered.map((reply) => reply.text)).toEqual(row.segments)
      expect(f.delivered.map((reply) => reply.text).join("")).toBe(text)
      expect(f.formats).toEqual(Array(f.delivered.length).fill("markdown"))
    })
  })

  it("replays an oversized Slack fallback across release retry and admits the queued successor", async () => {
    await withOfflineSlack("oversized-reply", async (instance, runtime, expectPauseNotice) => {
      const text = "👌".repeat(65_537) + "!"
      expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(256 * 1024)
      const f = await fixture(instance, runtime, false, { text })
      const initial = await f.store.get()
      const turn = newTurn({ delivery: "queue", digest: "oversized", state: "running" })
      await f.store.beginTurn({ ...turn, sessionID: initial.sessionID, reservationID: initial.budgetReservation?.reservationID }, { active: true })
      const submit = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "Queued successor" }),
      }))
      expect(submit.status).toBe(202)
      const { turn: successor } = await submit.json() as { turn: { id: string } }

      const releaseAttempts = refuseFirstRelease(instance)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])

      const paused = await f.store.get()
      expect(paused).toMatchObject({
        phase: "settling",
        budgetReservation: initial.budgetReservation,
        turnCompletion: { turnID: turn.id, outcome: "completed" },
      })
      expect(releaseAttempts()).toBe(1)
      expectPauseNotice()
      const rows = await runtime.storage.list({ prefix: "finalReply:" })
      const [entry] = [...rows]
      expect(rows.size).toBe(1)
      expect(entry?.[1]).toMatchObject({ schemaVersion: 2, turnID: turn.id, status: "pending", text: expect.stringMatching(/too large for Slack/i), segments: [expect.stringMatching(/too large for Slack/i)] })

      Reflect.set(instance, "finalReplies", new ConversationFinalReplies(f.replyOptions))
      await f.scheduler.capability.cancel("reply:deliver")
      await Reflect.get(f.scheduler, "installLegacyAlarmBootstrap").call(f.scheduler)
      expect(f.scheduler.has("reply:deliver")).toBe(true)
      await f.delivery()
      expect(f.delivered).toEqual([])

      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const settled = await f.store.get()
      expect(settled.phase).toBe("idle")
      expect(settled.budgetReservation).toBeUndefined()
      expect(settled.queue?.map((queued) => queued.turnID)).toEqual([successor.id])
      expect(await f.store.getTurn(turn.id)).toMatchObject({ state: "completed" })
      const afterRetry = await runtime.storage.list({ prefix: "finalReply:" })
      expect([...afterRetry.keys()]).toEqual([...rows.keys()])
      expect(afterRetry.get(entry?.[0] ?? "")).toMatchObject({ schemaVersion: 2, turnID: turn.id, status: "pending" })
      const original = await instance.fetch(new Request(`https://conversation/turns/${turn.id}/reply`))
      expect(await original.json()).toMatchObject({ reply: text, replay: "retained" })

      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const dispatched = await f.store.get()
      expect(dispatched).toMatchObject({ phase: "running", turnID: successor.id, queue: [] })
      expect(dispatched.budgetReservation?.reservationID).not.toBe(initial.budgetReservation?.reservationID)
      expect(f.prompts()).toBe(1)

      await f.delivery()
      await f.delivery()
      expect(f.delivered).toEqual([{ text: expect.stringMatching(/too large for Slack/i), channel: "CREPLYTEST", thread: "100.1" }])
      expect(f.attempts()).toBe(1)
    })
  })

  it("records Slack backlog refusal once and settles without displacing pending replies", async () => {
    await withOfflineSlack("saturated-outbox", async (instance, runtime, expectPauseNotice) => {
      const f = await fixture(instance, runtime, false)
      const initial = await f.store.get()
      for (let index = 1; index <= 20; index++) {
        const priorTurn = await f.store.patch({ runStartedAt: Date.now() - 100 + index })
        await f.finalReplies.prepare(priorTurn, `Pending answer ${index}`, `pending-${index}`)
      }
      await f.store.patch({ runStartedAt: initial.runStartedAt })
      const preceding = await runtime.storage.list({ prefix: "finalReply:" })
      expect(preceding.size).toBe(20)
      const turn = newTurn({ delivery: "queue", digest: "backlog-refusal", state: "running" })
      await f.store.beginTurn({ ...turn, sessionID: initial.sessionID, reservationID: initial.budgetReservation?.reservationID }, { active: true })
      const releaseAttempts = refuseFirstRelease(instance)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(releaseAttempts()).toBe(1)
      expectPauseNotice()
      expect((await f.store.get()).budgetReservation).toEqual(initial.budgetReservation)

      Reflect.set(instance, "finalReplies", new ConversationFinalReplies(f.replyOptions))
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])

      const settled = await f.store.get()
      expect(releaseAttempts()).toBe(2)
      expect(settled.phase).toBe("idle")
      expect(settled.budgetReservation).toBeUndefined()
      expect(settled.settlementError).toBeUndefined()
      expect(await f.store.getTurn(turn.id)).toMatchObject({ state: "completed" })
      expect(await runtime.storage.list({ prefix: "finalReply:" })).toEqual(preceding)
      const backlogEvents = (await f.store.eventsAfter(0)).map(({ event }) => event)
        .filter((event) => event.type === "error" && /Slack delivery backlog/i.test(event.message))
      expect(backlogEvents).toEqual([{ type: "error", turnID: turn.id, message: expect.stringMatching(/Slack delivery backlog/i) }])
      expect(f.delivered).toEqual([])
    })
  })

  it("keeps an interrupted turn's partial text in its turn history and out of Slack", async () => {
    await withOfflineSlack("interrupted-draft", async (instance, runtime) => {
      const draft = "I'll read the README first, then ask."
      const f = await fixture(instance, runtime, false, { text: draft, execution: "interrupted" })
      const turnID = await trackRequestedStop(f.store)
      await f.store.transitionTurn(turnID, { slackStopNotice: { channel: "CREPLYTEST", replyTs: "100.1", messageTs: "100.2" } })
      const adapter = Reflect.get(instance, "slackAdapter")
      const slack = Reflect.get(adapter, "options")
      const notifications: Promise<unknown>[] = []
      const calls: { method: string; body: unknown }[] = []
      slack.env = () => ({ SLACK_BOT_TOKEN: "test" })
      slack.waitUntil = (task: Promise<unknown>) => notifications.push(task)
      adapter.slack = async (method: string, body: unknown) => { calls.push({ method, body }); return { ok: true } }
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      await Promise.all(notifications)

      expect(await f.store.getTurn(turnID)).toMatchObject({ state: "cancelled", cancellation: { verified: true, settled: true } })
      expect((await f.store.get()).budgetReservation).toBeUndefined()
      expect((await f.store.get()).lastTurnError).toBeUndefined()
      expect(await f.store.eventsAfter(0)).toEqual(expect.arrayContaining([expect.objectContaining({
        event: { type: "error", message: "Step interrupted", turnID },
      })]))
      expect(calls).toEqual([{ method: "chat.update", body: expect.objectContaining({
        channel: "CREPLYTEST", ts: "100.2", text: "Stopped. Queued follow-ups can continue.",
        blocks: [expect.objectContaining({ type: "section" })],
      }) }])
      expect(await runtime.storage.list({ prefix: "finalReply:" })).toHaveProperty("size", 0)
      expect(f.delivered).toEqual([])
      const receipt = await instance.fetch(new Request(`https://conversation/turns/${turnID}/reply`))
      expect(await receipt.json()).toMatchObject({ reply: draft, replay: "retained" })
    })
  })

  it("preserves the final Slack answer when a requested stop loses to natural completion", async () => {
    await withOfflineSlack("completed-before-stop", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false)
      const turnID = await trackRequestedStop(f.store)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()

      expect(await f.store.getTurn(turnID)).toMatchObject({ state: "completed", cancellation: { requested: true, observedStop: false } })
      expect(f.delivered).toEqual([{ text: "A concrete final answer.", channel: "CREPLYTEST", thread: "100.1" }])
    })
  })

  it("discards a legacy pending reply for a verified stop after the outbox is recreated", async () => {
    await withOfflineSlack("legacy-interrupted-draft", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false)
      const turnID = await trackRequestedStop(f.store)
      await f.finalReplies.prepare(await f.store.get(), "Draft from interrupted turn.", "assistant-before-stop")
      for (const [key, value] of await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })) {
        const { turnID: _removed, segments: _segments, sourceDigest: _sourceDigest, ...legacy } = value
        await runtime.storage.put(key, { ...legacy, schemaVersion: 1 })
      }
      await f.store.patch({ budgetReservation: undefined })
      await f.delivery()
      expect(f.attempts()).toBe(0)

      await f.store.transitionTurn(turnID, { state: "cancelled", cancellation: { requested: true, observedStop: true, settled: true, verified: true } })
      const successor = newTurn({ delivery: "queue", digest: "next", state: "completed" })
      await f.store.beginTurn(successor, { active: true })
      await f.store.patch({ runStartedAt: Date.now() })
      await f.finalReplies.prepare(await f.store.get(), "Reply from completed follow-up.", "assistant-after-stop")
      Reflect.set(instance, "finalReplies", new ConversationFinalReplies(f.replyOptions))
      await f.delivery()

      expect(f.delivered.map(({ text }) => text)).toEqual(["Reply from completed follow-up."])
      expect(f.attempts()).toBe(1)
    })
  })

  it("delivers an identical answer in a new turn after accepted-turn job bookkeeping fails", async () => {
    await withOfflineSlack("identical-after-start-fault", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false)
      await f.store.patch({ lastReply: "A concrete final answer.", lastSlackReply: "A concrete final answer." })
      const admissions = Reflect.get(instance, "admissions"), options = Reflect.get(admissions, "options")
      const schedule = options.jobs.schedule
      let first = true
      options.jobs.schedule = async (...args: unknown[]) => {
        if (first) { first = false; throw new Error("Synthetic accepted-turn job write failure") }
        return schedule(...args)
      }
      await admissions.recordAccepted(undefined, "acknowledged")
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      expect(f.delivered).toEqual([{ text: "A concrete final answer.", channel: "CREPLYTEST", thread: "100.1" }])
      expect((await f.store.get()).phase).toBe("idle")
    })
  })

  it("retries the final Slack reply after successful accounting releases its reservation", async () => {
    await withOfflineSlack("delivery-after-release", async (instance, runtime) => {
      const f = await fixture(instance, runtime, true)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      const afterFailure = await f.store.get()
      expect(f.attempts()).toBe(1)
      expect(afterFailure.budgetReservation).toBeUndefined()
      const usage = await (await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/usage/today")).json() as { costUSD: number; reservedUSD: number }
      expect(usage.costUSD).toBeCloseTo(0.01)
      expect(usage.reservedUSD).toBe(0)
      // The independent job owns delivery after the old budget fence is gone.
      const readsBeforeRetry = f.contextReads()
      await f.delivery()
      expect(f.contextReads()).toBe(readsBeforeRetry)
      await f.delivery()
      expect(f.delivered).toEqual([{ text: "A concrete final answer.", channel: "CREPLYTEST", thread: "100.1" }])
      expect((await f.store.get()).lastSlackReply).toBe("A concrete final answer.")
      expect((await f.store.get()).budgetReservation).toBeUndefined()
    })
  })
  it("keeps the frozen target across a new session and reconstructs its delivery wake from durable rows", async () => {
    await withOfflineSlack("frozen-old-turn", async (instance, runtime) => {
      const f = await fixture(instance, runtime, true)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      await f.store.patch({ phase: "idle", sessionID: "ses_next", runStartedAt: Date.now() + 100, slack: { channel: "COTHER", replyTs: "200.1" }, lastSlackReply: "new turn marker" })
      const reads = f.contextReads()
      Reflect.set(instance, "finalReplies", new ConversationFinalReplies(f.replyOptions))
      await f.scheduler.capability.cancel("reply:deliver")
      await Reflect.get(f.scheduler, "installLegacyAlarmBootstrap").call(f.scheduler)
      expect(f.scheduler.has("reply:deliver")).toBe(true)
      await f.delivery()
      expect(f.delivered).toEqual([{ text: "A concrete final answer.", channel: "CREPLYTEST", thread: "100.1" }])
      expect((await f.store.get()).lastSlackReply).toBe("new turn marker")
      expect(f.contextReads()).toBe(reads)
    })
  })

  it("does not repeat acknowledged chunks when a later Slack chunk fails", async () => {
    await withOfflineSlack("chunk-progress", async (instance, runtime) => {
      const text = "A".repeat(3900) + "\n" + "B".repeat(3000)
      const f = await fixture(instance, runtime, false, { text }), accepted: string[] = [], sentFormats: ("markdown" | "text" | undefined)[] = []
      let attempts = 0
      f.replyOptions.send = async (_target: unknown, chunk: string, format?: "markdown" | "text") => {
        attempts++
        if (attempts === 2) throw new Error("Synthetic later chunk refusal")
        accepted.push(chunk)
        sentFormats.push(format)
      }
      Reflect.set(instance, "finalReplies", new ConversationFinalReplies({ ...f.replyOptions, replyFormat: "markdown:CREPLYTEST" }))
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      const [persisted] = [...(await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })).values()]
      expect(persisted).toMatchObject({ schemaVersion: 2, nextChunk: 1, status: "pending" })
      const preparedSegments = persisted?.segments as string[]
      Reflect.set(instance, "finalReplies", new ConversationFinalReplies({ ...f.replyOptions, replyFormat: undefined }))
      await f.delivery()
      expect(accepted).toEqual(preparedSegments)
      expect(accepted.join("")).toBe(text)
      expect(attempts).toBe(preparedSegments.length + 1)
      expect(sentFormats).toEqual(Array(attempts - 1).fill("markdown"))
      expect((await f.store.get()).lastSlackReply).toBe(text)
    })
  })

  it("resumes a partially acknowledged schema 1 row with its original plain-text chunk cursor", async () => {
    await withOfflineSlack("legacy-partial-cursor", async (instance, runtime) => {
      const text = "A".repeat(3900) + "\n" + "B".repeat(3100)
      const f = await fixture(instance, runtime, false, { text })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const entry = [...(await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })).entries()][0]
      const key = entry?.[0] ?? "missing"
      const prepared = entry?.[1] ?? {}
      const { segments: _segments, sourceDigest: _sourceDigest, nextChunk: _cursor, ...legacyBase } = prepared
      await runtime.storage.put(key, { ...legacyBase, schemaVersion: 1, text, status: "pending", nextChunk: 1 })

      await f.delivery()

      expect(f.delivered.map(reply => reply.text)).toEqual(chunkText(text).slice(1))
      expect(f.formats).toEqual(Array(f.delivered.length).fill("text"))
      expect((await runtime.storage.get<Record<string, unknown>>(key))).toMatchObject({ schemaVersion: 1, status: "delivered" })
    })
  })

  it("keeps schema 1's original oversized fallback choice when replaying preparation", async () => {
    await withOfflineSlack("legacy-fallback-choice", async (instance, runtime) => {
      const source = "A".repeat(96 * 1024 + 1)
      const f = await fixture(instance, runtime, false)
      const state = await f.store.get()
      const legacyWriter = new ConversationFinalReplies({ ...f.replyOptions, replyFormat: "markdown:COTHER" })
      await legacyWriter.prepare(state, source, "legacy-fallback")
      await f.finalReplies.prepare(state, source, "legacy-fallback")

      const rows = await runtime.storage.list<Record<string, unknown>>({ prefix: "finalReply:" })
      expect(rows.size).toBe(1)
      expect([...rows.values()][0]).toMatchObject({
        schemaVersion: 1, status: "pending", nextChunk: 0, text: expect.stringMatching(/too large for Slack/i),
      })
    })
  })

  it("retains at-least-once semantics when Slack accepted a chunk but its acknowledgement was lost", async () => {
    await withOfflineSlack("ack-loss", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false), accepted: string[] = []
      f.replyOptions.send = async (_target: unknown, text: string) => {
        accepted.push(text)
        if (accepted.length === 1) throw new Error("Synthetic accepted Slack response lost")
      }
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const reads = f.contextReads()
      await f.delivery(); await f.delivery()
      expect(accepted).toEqual(["A concrete final answer.", "A concrete final answer."])
      expect(f.contextReads()).toBe(reads)
      expect((await f.store.get()).budgetReservation).toBeUndefined()
    })
  })

  it("sends an honest fallback when successful terminal content contains no public text", async () => {
    await withOfflineSlack("no-public-text", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false, { text: null })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      expect(f.delivered).toHaveLength(1)
      expect(f.delivered[0]?.text).toContain("without a public answer")
      expect(JSON.stringify(f.delivered)).not.toContain("PRIVATE_")
      expect(JSON.stringify([...await runtime.storage.list({ prefix: "finalReply:" })])).not.toContain("PRIVATE_")
    })
  })

  it("preserves pending replies through sealed startup and republishes them with the resumed epoch", async () => {
    await withOfflineSlack("sealed-recovery", async (instance, runtime) => {
      const f = await fixture(instance, runtime, true)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await f.delivery()
      await f.scheduler.capability.cancel("reply:deliver")
      await runtime.storage.put("lifecycleJobsSealed", true)
      await f.store.patch({ lifecycleJobsSealed: true })
      await Reflect.get(f.scheduler, "installLegacyAlarmBootstrap").call(f.scheduler)
      expect(f.scheduler.has("reply:deliver")).toBe(false)
      await f.scheduler.resumeSealedIdle(await f.scheduler.evidence(), await f.store.get())
      expect(f.scheduler.has("reply:deliver")).toBe(true)
      await f.delivery()
      expect(f.delivered).toHaveLength(1)
      expect(f.delivered[0]?.text).toBe("A concrete final answer.")
    })
  })

  it("bounds a delivery wake to four attempted chunks even when every pending reply fails", async () => {
    await withOfflineSlack("outage-attempt-bound", async (instance, runtime) => {
      const f = await fixture(instance, runtime, false)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      for (let index = 1; index <= 4; index++) {
        await f.store.patch({ runStartedAt: Date.now() + index })
        await f.finalReplies.prepare(await f.store.get(), `Public answer ${index}`, `assistant-${index}`)
      }
      let attempts = 0
      f.replyOptions.send = async () => { attempts++; throw new Error("Synthetic total Slack outage") }
      await f.delivery()
      expect(attempts).toBe(4)
      expect([...await runtime.storage.list<{ status: string }>({ prefix: "finalReply:" })].filter(([, row]) => row.status === "pending")).toHaveLength(5)
    })
  })

})
