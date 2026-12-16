import { describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { dispatchOwner } from "../src/conversation/session-recheck"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import type { ConversationEventStream } from "../src/conversation/event-stream"
import { newTurn } from "../src/turns"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs, startConversationJobs, waitForConversationJobs } from "./helpers/conversation-jobs"

/**
 * A stored session id is a cache of OpenCode's own database. After a reset or a
 * checkpoint restore without that session, prompts used to fail forever. The
 * harness must verify the session and create a replacement.
 */

function fakeContainer(lookupStatus = 404, oldSession = "ses_old", next: unknown[] = []) {
  const lookupBody = lookupStatus === 404
    ? { _tag: "SessionNotFoundError", sessionID: oldSession, message: "Session not found" }
    : { error: "lookup unavailable" }
  const prompts = { old: 0, fresh: 0 }
  const transport = (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        })

      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/configure") return json({ ok: true })

        if (url.pathname === "/start") return json(accountingPolicyStart)
        if (url.pathname === "/checkpoint") return new Response(null, { status: 204 })
        return json({ error: "not found" }, 404)
      }

      // The old session is gone from this OpenCode database.
      if (url.pathname === "/api/config") return json(accountingPolicyConfig)
      if (url.pathname === "/api/session/" + oldSession) return json(lookupBody, lookupStatus)
      if (url.pathname === "/api/session/" + oldSession + "/prompt") {
        prompts.old++
        return json({ error: "not found" }, 404)
      }

      if (url.pathname === "/api/session" && request.method === "POST") {
        return json({ data: { id: "ses_new" } })
      }
      if (url.pathname === "/api/session/ses_new") return json({ data: { id: "ses_new" } })
      if (url.pathname === "/api/session/ses_new/model") return new Response(null, { status: 204 })
      if (url.pathname === "/api/session/ses_new/prompt") {
        prompts.fresh++
        return json({ data: {} })
      }
      if (url.pathname === "/api/session/ses_new/context") return json({ data: next })
      if (url.pathname === "/api/session/ses_new/permission") return json({ data: [] })
      if (url.pathname === "/api/event") {
        return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return json({ error: "not found" }, 404)
    },
  })
  return { transport, prompts }
}

describe("session recovery", () => {
  it("retains the session and its approvals when lookup is unavailable", async () => {
    const stub = env.CONVERSATION.getByName("C1:session-lookup-unavailable")
    await runInDurableObject(stub, async (instance, runtime) => {
      const pending = { req_old: "ses_old" }
      await runtime.storage.put("state", { phase: "idle", sessionID: "ses_old", seen: [], pending })
      const fake = fakeContainer(503)
      instance.transport = fake.transport
      const response = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "continue" }),
      }))
      expect(response.status).toBe(202)
      expect(await runtime.storage.get("state")).toMatchObject({ sessionID: "ses_old", pending })
      expect(fake.prompts).toEqual({ old: 0, fresh: 0 })
    })
  })

  it("replaces a stored session that OpenCode no longer has", async () => {
    const stub = env.CONVERSATION.getByName("C1:session-recovery")
    const result = await runInDurableObject(stub, async (instance, storage) => {
      await storage.storage.put("state", {
        phase: "idle",
        sessionID: "ses_old",
        seen: [],
        pending: { req_old: "ses_old" },
      })
      const fake = fakeContainer()
      instance.transport = fake.transport

      const response = await instance.fetch(
        new Request("https://conversation/message", {
          method: "POST",
          body: JSON.stringify({ text: "hello" }),
        }),
      )
      const body = (await response.json()) as { sessionID?: string }
      const state = (await (
        await instance.fetch(new Request("https://conversation/state"))
      ).json()) as { sessionID?: string; pending?: Record<string, string> }
      return { status: response.status, body, state, prompts: fake.prompts }
    })

    expect(result.status).toBe(200)
    expect(result.body.sessionID).toBe("ses_new")
    expect(result.state.sessionID).toBe("ses_new")
    expect(result.state.pending).toEqual({})
    expect(result.prompts.fresh).toBe(1)
    expect(result.prompts.old).toBe(0)
  })
})

/** Observing a lost session must close the turn so retries cannot keep renewing its lease. */
function lostSessionContainer(observed: { context: number; permission: number }, beforeError?: () => Promise<void>) {
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) => Response.json(body, { status })
      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/start") return json(accountingPolicyStart)
        if (url.pathname === "/configure") return json({ ok: true })
        return json({ error: "not found" }, 404)
      }
      if (url.pathname === "/api/config") return json(accountingPolicyConfig)
      if (url.pathname === "/api/session/ses_lost/context") {
        observed.context += 1
        await beforeError?.()
        return json({ data: { message: "Session not found: private-runtime-detail" } }, 404)
      }
      if (url.pathname === "/api/session/ses_lost/permission") {
        observed.permission += 1
        return json({ data: { message: "Session not found" } }, 404)
      }
      return json({ data: {} })
    },
  })
}

async function startLegacyJobs(
  instance: { fetch(request: Request): Promise<Response>; alarm(): Promise<void> },
  storage: DurableObjectStorage,
): Promise<void> {
  await storage.setAlarm(Date.now() - 1)
  await (await instance.fetch(new Request("https://conversation/state"))).text()
  await instance.alarm()
}

function schedulerRows(storage: DurableObjectStorage) {
  return storage.sql.exec("SELECT id, running FROM cf_agents_jobs WHERE id = ?", "turn:observe").toArray()
}

async function trackedSession(instance: Conversation, runtime: DurableObjectState, observeDelayMs = 0) {
  const observed = { context: 0, permission: 0 }
  instance.transport = lostSessionContainer(observed)
  const sessionID = "ses_lost"
  const runStartedAt = Date.now() - 5000
  const turn = newTurn({ delivery: "queue", digest: "lost", state: "running", acceptedAt: runStartedAt })
  const reservationID = "hold-" + turn.id
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  const reserve = await settings.fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID: runtime.id.toString(), reservationID, costUSD: 0.1 }),
  })
  expect(reserve.status).toBe(200)
  const { date } = await reserve.json<{ date: string }>()
  const budgetReservation = { reservationID, date, dispatched: true }
  const active = { ...turn, startedAt: runStartedAt, sessionID, reservationID }
  await runtime.storage.put("state", {
    phase: "running", runStartedAt, sessionID, turnID: turn.id, turns: [active], budgetReservation,
    seen: [], pending: { perm_lost: sessionID, perm_other: "ses_other" },
  } satisfies ConversationState)
  const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
  await scheduler.schedule("turn:observe", Date.now() + observeDelayMs, { sessionID, reservationID, reservationDate: date, reason: "lost-session" })
  return { observed, active, budgetReservation, store: new ConversationStore(runtime.storage) }
}

function cleanupCalls(instance: Conversation, handlers: {
  stop?: () => Promise<void>; release?: () => Promise<void>
} = {}) {
  const calls = { stops: 0, releases: 0 }
  const runtime = Reflect.get(instance, "runtime") as { stop(): Promise<boolean> }
  const leases = Reflect.get(instance, "leases") as { releaseAfterStop(): Promise<boolean> }
  runtime.stop = async () => { calls.stops++; await handlers.stop?.(); return true }
  leases.releaseAfterStop = async () => { calls.releases++; await handlers.release?.(); return true }
  return calls
}

async function failMissingSessionWrite(instance: Conversation, storage: DurableObjectStorage, id: string) {
  const ctx = Reflect.get(instance, "ctx") as DurableObjectState
  const original = Object.getOwnPropertyDescriptor(ctx, "storage")
  const store = Reflect.get(instance, "store") as { storage: KeyValueStorage }
  const direct = store.storage
  const failure = new Error("synthetic terminal write failure")
  const injected: string[] = []
  let rejected: unknown
  function failOnce(state: ConversationState | undefined, path: string) {
    if (injected.length || !state?.turns?.some(turn => turn.id === id && turn.state === "failed")) return
    injected.push(path)
    throw failure
  }
  // Also exercise the same fault if the terminal write regresses to the old split store path.
  store.storage = {
    get: <T>(key: string) => direct.get<T>(key),
    delete: key => direct.delete(key),
    async put(key, value) {
      if (key === "state") failOnce(value as ConversationState, "direct")
      await direct.put(key, value)
    },
  }
  // Interrupt the actual commit after the state write. The entire transition must roll back.
  const guarded = new Proxy(storage, { get(target, key) {
    if (key === "transaction") return (write: (txn: DurableObjectTransaction) => Promise<unknown>) =>
      target.transaction(async txn => {
        const result = await write(txn)
        failOnce(await txn.get<ConversationState>("state"), "transaction")
        return result
      }).catch(error => {
        rejected = error
        throw error
      })
    const value = Reflect.get(target, key, target)
    return typeof value === "function" ? value.bind(target) : value
  } })
  Object.defineProperty(ctx, "storage", { configurable: true, value: guarded })
  try {
    await driveConversationJobs(instance, storage, ["turn:observe"])
    expect(injected).toHaveLength(1)
    return { injected, rejected }
  } finally {
    store.storage = direct
    if (original) Object.defineProperty(ctx, "storage", original)
    else Reflect.deleteProperty(ctx, "storage")
  }
}

const heldNotice = "The runtime lost this session. The usage hold remains active."

async function observeSlackPosts(instance: Conversation, storage: DurableObjectStorage) {
  const posts: unknown[] = []
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    posts.push({ url: request.url, method: request.method, body: await request.json() })
    return Response.json({ ok: true, ts: "100.4" })
  })
  try {
    await driveConversationJobs(instance, storage, ["turn:observe"])
    expect(outbound).toHaveBeenCalledTimes(posts.length)
    return posts
  } finally {
    outbound.mockRestore()
  }
}

async function unheldLoss(instance: Conversation, runtime: DurableObjectState, text: string) {
  const observed = { context: 0, permission: 0 }
  instance.transport = lostSessionContainer(observed)
  const sessionID = "ses_lost"
  const runStartedAt = Date.now() - 5000
  const turn = newTurn({ delivery: "queue", digest: "unheld", state: "running", acceptedAt: runStartedAt })
  const store = new ConversationStore(runtime.storage)
  await store.beginTurn({ ...turn, sessionID, startedAt: runStartedAt }, { active: true })
  await store.patch({ phase: "running", sessionID, runStartedAt })
  if (text) await store.appendEvent({ type: "assistant", turnID: turn.id, text })
  const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
  await scheduler.schedule("turn:observe", Date.now(), { sessionID, reason: "unheld-session" })
  await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
  expect(observed.context).toBeGreaterThan(0)
  expect((await store.get()).budgetReservation).toBeUndefined()
  expect(await store.getTurn(turn.id)).toMatchObject({ state: "failed", failureReason: "session_missing" })
  return turn.id
}

async function expectPriorLoss(instance: Conversation, id: string, text: string) {
  const get = (path: string) => instance.fetch(new Request("https://conversation/turns" + path))
  const output = text ? { available: true, replay: "retained" } : { available: false, replay: "expired" }
  const prior = {
    id, sessionID: "ses_lost", state: "failed", failureReason: "session_missing",
    accounting: { state: "unknown" }, cancellation: { observedStop: false }, recovery: { available: false },
  }
  expect(await (await get("/" + id)).json()).toMatchObject({ turn: { ...prior, output } })
  const list = await (await get("")).json<{ turns: Array<{ id: string }> }>()
  expect(list.turns.find(turn => turn.id === id)).toMatchObject(prior)
  const reply = await get("/" + id + "/reply")
  expect(reply.headers.get("cache-control")).toBe("no-store")
  expect(await reply.json()).toEqual({ ...output, reply: text })
}

async function retryPausedObservation(instance: Conversation, storage: DurableObjectStorage, observed: { context: number; permission: number }, duplicate = false) {
  const url = "https://conversation/recovery"
  const preview = await instance.fetch(new Request(url))
  const { snapshotID, actions } = await preview.json<{ snapshotID: string; actions: string[] }>()
  expect(actions).toContain("retry")
  const before = observed.context
  let prompts = 0
  const transport = lostSessionContainer(observed)
  instance.transport = port => ({
    fetch(input) {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.pathname.endsWith("/prompt")) prompts++
      return transport(port).fetch(input)
    },
  })
  const send = () => instance.fetch(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "retry", expectedSnapshotID: snapshotID }),
  }))
  const attempts = await Promise.all(duplicate ? [send(), send()] : [send()])
  const [retry, replay] = attempts.sort((a, b) => a.status - b.status)
  if (!retry) throw new Error("missing operator retry response")
  expect(retry.status).toBe(202)
  expect(await retry.json()).toEqual({ ok: true, scheduled: true })
  if (replay) {
    expect([202, 409]).toContain(replay.status)
    expect(await storage.get("turnMissingRecheck")).toMatchObject({ status: "pending" })
  }
  await driveConversationJobs(instance, storage, ["recovery:wake"])
  await driveConversationJobs(instance, storage, ["turn:observe"])
  expect(observed.context).toBe(before + 1)
  expect(prompts).toBe(0)
  expect(schedulerRows(storage)).toEqual([])
}

describe("a turn whose session the runtime lost", () => {
  it.each(["", "old partial"])("preserves the unheld loss after restart and a new session's reply (%s)", async text => {
    const name = "C1:lost-after-restart-" + text.length
    const stub = env.CONVERSATION.getByName(name)
    const id = await runInDurableObject(stub, (instance, runtime) => unheldLoss(instance, runtime, text))
    await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    await runInDurableObject(env.CONVERSATION.getByName(name), async (instance, runtime) => {
      const messages: unknown[] = []
      const fake = fakeContainer(404, "ses_lost", messages)
      instance.transport = fake.transport
      await expectPriorLoss(instance, id, text)
      const admission = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "new work" }),
      }))
      expect(admission.status).toBe(200)
      const { turn } = await admission.json<{ turn: { id: string } }>()
      expect(turn.id).not.toBe(id)
      expect(fake.prompts).toEqual({ old: 0, fresh: 1 })
      messages.push(
        { id: "u1", type: "user", content: [{ type: "text", text: "new work" }] },
        { id: "a1", type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "new answer" }] },
      )
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const successor = await instance.fetch(new Request("https://conversation/turns/" + turn.id + "/reply"))
      expect(await successor.json()).toEqual({ available: true, replay: "retained", reply: "new answer" })
      await expectPriorLoss(instance, id, text)
    })
  })

  it.each(["", "partial answer"])("closes only the missing session's dispatch and preserves its reply (%s)", async text => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-tracked-" + text.length)
    await runInDurableObject(stub, async (instance, runtime) => {
      const { observed, active, budgetReservation, store } = await trackedSession(instance, runtime)
      const now = Date.now()
      await store.patch({ settlementProgress: { pausedAt: now, lastAttemptAt: now, attempts: 1, nextRetryAt: now + 60_000 } })
      if (text) await store.appendEvent({ type: "assistant", text, turnID: active.id })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(observed.context).toBeGreaterThan(0)
      const status = await instance.fetch(new Request("https://conversation/turns/" + active.id))
      const reply = await instance.fetch(new Request("https://conversation/turns/" + active.id + "/reply"))
      const output = text ? { available: true, replay: "retained" } : { available: false, replay: "expired" }
      const errors = (await store.eventsAfter(0)).filter(({ event }) => event.type === "error")
      const response = { detail: await status.json(), reply: await reply.json(), errors }
      expect(JSON.stringify(response)).not.toContain("private-runtime-detail")
      expect(response).toMatchObject({
        detail: { turn: {
          id: active.id, state: "failed", failureReason: "session_missing", accounting: { state: "held" },
          cancellation: { observedStop: false }, recovery: { available: false }, output,
        } },
        reply: { ...output, reply: text },
        errors: [{ event: { type: "error", turnID: active.id, message: heldNotice } }],
      })
      const state = await store.get()
      expect(state).toMatchObject({ phase: "idle", closedTurn: { reason: "session_missing" }, budgetReservation })
      expect(state.turnID).toBeUndefined()
      expect(state.settlementProgress?.nextRetryAt).toBeUndefined()
      expect(state.pending).toEqual({ perm_other: "ses_other" })
      const polls = observed.context
      await startLegacyJobs(instance, runtime.storage)
      expect(observed.context).toBe(polls)
      expect(schedulerRows(runtime.storage)).toEqual([])
    })
  })

  it.each(["poll", "stop", "release"])("does not carry stale effects across a takeover during %s", async boundary => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-replaced-" + boundary)
    await runInDurableObject(stub, async (instance, runtime) => {
      const { active, store, observed } = await trackedSession(instance, runtime)
      const next = { ...active, id: "turn_successor", reservationID: "successor-hold", startedAt: Date.now() }
      const replacement = {
        phase: "running" as const, turnID: next.id, sessionID: next.sessionID, runStartedAt: next.startedAt,
        budgetReservation: { reservationID: next.reservationID, date: new Date().toISOString().slice(0, 10), dispatched: true },
        pending: { perm_next: next.sessionID }, lastReply: "successor text",
      }
      let cursor: number | undefined
      // Simulate another owner committing in the same session while the previous operation awaits I/O.
      const swap = async () => {
        const first = await store.getTurn(active.id)
        if (!first || cursor !== undefined) throw new Error("unexpected replacement")
        cursor = (await store.eventsAfter(0)).at(-1)?.seq ?? 0
        await runtime.storage.put("state", { ...replacement, turns: [first, next], seen: [] } satisfies ConversationState)
      }
      instance.transport = lostSessionContainer(observed, boundary === "poll" ? swap : undefined)
      const calls = cleanupCalls(instance, {
        stop: boundary === "stop" ? swap : undefined,
        release: boundary === "release" ? swap : undefined,
      })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      if (cursor === undefined) throw new Error("replacement was not exercised")
      expect(calls).toEqual({ stops: boundary === "poll" ? 0 : 1, releases: boundary === "release" ? 1 : 0 })
      expect(await store.getTurn(next.id)).toEqual(next)
      const state = await store.get()
      expect(state).toMatchObject(replacement)
      expect(state.pending).toEqual(replacement.pending)
      expect(state.closedTurn).toBeUndefined()
      expect(state.lastTurnError).toBeUndefined()
      expect((await store.eventsAfter(cursor)).filter(({ event }) => event.type === "error")).toEqual([])
    })
  })

  it.each([
    { tracked: true, swap: false },
    { tracked: true, swap: true },
    { tracked: false, swap: true },
  ])("keeps session-loss notices on the original Slack target (tracked=$tracked swap=$swap)", async ({ tracked, swap }) => {
    const stub = env.CONVERSATION.getByName("C1:lost-slack-" + tracked + "-" + swap)
    await runInDurableObject(stub, async (instance, runtime) => {
      const { active, store } = await trackedSession(instance, runtime)
      const slack = { channel: "CORIGINAL", replyTs: "100.1" }
      await store.patch({ slack, transport: "slack", ...(tracked ? {} : { turnID: undefined, turns: [] }) })
      const events = Reflect.get(instance, "eventStream") as ConversationEventStream
      const publish = events.publish.bind(events)
      const successor = { ...active, id: "turn_new", reservationID: "new-hold", startedAt: Date.now() }
      const destination = { channel: "CNEXT", replyTs: "200.1" }
      events.publish = async (event, seq) => {
        await publish(event, seq)
        if (event.type !== "error" || !swap) return
        const turns = (await store.get()).turns ?? []
        await store.patch({
          phase: "running", turnID: successor.id, turns: [...turns, successor], runStartedAt: successor.startedAt,
          slack: destination, closedTurn: undefined, reportedError: undefined, settlementError: undefined,
          budgetReservation: { reservationID: successor.reservationID, date: new Date().toISOString().slice(0, 10), dispatched: true },
        })
      }
      const posts = await observeSlackPosts(instance, runtime.storage)
      const errors = (await store.eventsAfter(0)).filter(({ event }) => event.type === "error")
      expect(errors).toMatchObject([{ event: { message: heldNotice } }])
      expect(errors[0]?.event.turnID).toBe(tracked ? active.id : undefined)
      if (swap) {
        expect(await store.get()).toMatchObject({ slack: destination, turnID: successor.id })
        expect(await store.getTurn(successor.id)).toEqual(successor)
        expect(posts).toEqual([])
      } else {
        expect(posts).toMatchObject([{ url: "https://slack.com/api/chat.postMessage", method: "POST",
          body: { channel: slack.channel, thread_ts: slack.replyTs, text: expect.stringContaining(heldNotice) } }])
      }
    })
  })

  it("pauses an unlinked dispatch without releasing its hold or polling again on a later alarm", async () => {
    const stub = env.CONVERSATION.getByName("C1:lost-unlinked-hold")
    await runInDurableObject(stub, async (instance, runtime) => {
      const { observed, active, store, budgetReservation } = await trackedSession(instance, runtime)
      const calls = cleanupCalls(instance)
      const unlinked = await store.transitionTurn(active.id, { reservationID: undefined })
      const now = Date.now()
      await store.patch({
        settlementError: "prior settlement pause",
        settlementProgress: { pausedAt: now - 1000, lastAttemptAt: now - 1000, attempts: 1, nextRetryAt: now },
      })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(observed.context).toBeGreaterThan(0)
      const polls = { ...observed }
      expect(schedulerRows(runtime.storage)).toEqual([])
      await startLegacyJobs(instance, runtime.storage)
      await waitForConversationJobs(runtime.storage)
      expect(observed).toEqual(polls)
      expect(schedulerRows(runtime.storage)).toEqual([])
      // A timeout may also have scheduled a replacement observation before settlement paused.
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      await scheduler.schedule("turn:observe", Date.now() + 60_000, {
        sessionID: active.sessionID, reservationID: budgetReservation.reservationID,
        reservationDate: budgetReservation.date, reason: "settlement-paused",
      })
      expect(schedulerRows(runtime.storage)).toHaveLength(1)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(observed).toEqual(polls)
      expect(schedulerRows(runtime.storage)).toEqual([])
      expect((await store.get()).settlementProgress).toMatchObject({ exhausted: true })
      await retryPausedObservation(instance, runtime.storage, observed)
      const state = await store.get()
      expect(state).toMatchObject({
        phase: "running", turnID: active.id, budgetReservation, pending: { perm_lost: active.sessionID },
        settlementError: "Cannot verify ownership of the missing session. Operator review required.",
        settlementProgress: { exhausted: true },
      })
      expect(state.settlementProgress?.nextRetryAt).toBeUndefined()
      expect(state.turns).toEqual([unlinked])
      expect(calls).toEqual({ stops: 0, releases: 0 })
      expect((await store.eventsAfter(0)).filter(({ event }) => event.type === "error")).toEqual([])
      const query = new URLSearchParams({ conversationID: runtime.id.toString(), reservationID: budgetReservation.reservationID })
      const settings = env.SETTINGS.getByName("tenant:default:agent:default")
      const ledger = await settings.fetch("https://settings/usage/cutover?" + query)
      expect(await ledger.json()).toMatchObject({ rows: [], holds: [{ reservationID: budgetReservation.reservationID, costUSD: 0.1 }] })
    })
  })

  it("coalesces overlapping wakes during a claimed runtime recheck", async () => {
    const stub = env.CONVERSATION.getByName("C1:overlapping-recheck")
    await runInDurableObject(stub, async (instance, runtime) => {
      const { active, store, observed, budgetReservation } = await trackedSession(instance, runtime)
      const calls = cleanupCalls(instance)
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      const marker = { epoch: await scheduler.epoch(), owner: dispatchOwner(await store.get()) }
      await runtime.storage.put("turnMissingRecheck", { ...marker, status: "pending" })
      let enter!: () => void, unblock!: () => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const release = new Promise<void>(resolve => { unblock = resolve })
      const fallback = lostSessionContainer(observed)
      instance.transport = port => ({
        async fetch(input) {
          const url = new URL(input instanceof Request ? input.url : input)
          if (!url.pathname.endsWith("/context")) return fallback(port).fetch(input)
          observed.context++
          enter()
          await release
          return Response.json({ data: [] })
        },
      })
      const first = driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      try {
        await Promise.race([entered, first.then(() => { throw new Error("recheck never entered") })])
        expect(await runtime.storage.get("turnMissingRecheck")).toMatchObject({ ...marker, status: "verifying" })
        const second = await startConversationJobs(instance, runtime.storage, ["turn:observe"])
        await second.completion
        expect(observed.context).toBe(1)
      } finally {
        unblock()
        await first
      }
      expect(observed.context).toBe(1)
      expect(await runtime.storage.get("turnMissingRecheck")).toBeUndefined()
      expect(await store.get()).toMatchObject({ turnID: active.id, phase: "running", budgetReservation })
      expect(schedulerRows(runtime.storage)).toHaveLength(1)
      expect(calls).toEqual({ stops: 0, releases: 0 })
    })
  })

  it("pauses an interrupted recheck across restart and allows one fresh read for the current owner", async () => {
    const name = "C1:interrupted-recheck"
    const stub = env.CONVERSATION.getByName(name)
    const url = "https://conversation/recovery"
    const before = await runInDurableObject(stub, async (instance, runtime) => {
      // Keep the wake queued through the owner swap. Drive it explicitly after restart.
      const { active, store, budgetReservation, observed } = await trackedSession(instance, runtime, 60_000)
      const stale = await (await instance.fetch(new Request(url))).json<{ snapshotID: string }>()
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      const next = { ...active, id: "turn_after_replacement" }
      const state = await store.patch({ turnID: next.id, turns: [next] })
      const marker = { epoch: await scheduler.epoch(), owner: dispatchOwner(state), status: "verifying" }
      await runtime.storage.put("turnMissingRecheck", marker)
      const claims = await runtime.storage.get<Record<string, unknown>>("conversationJobClaims")
      expect(schedulerRows(runtime.storage)).toEqual([{ id: "turn:observe", running: 0 }])
      expect(claims?.["turn:observe"]).toBeUndefined()
      expect(observed).toEqual({ context: 0, permission: 0 })
      return { stale, marker, next, budgetReservation }
    })
    await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    await runInDurableObject(env.CONVERSATION.getByName(name), async (instance, runtime) => {
      const observed = { context: 0, permission: 0 }
      instance.transport = lostSessionContainer(observed)
      const calls = cleanupCalls(instance)
      const store = new ConversationStore(runtime.storage)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const paused = await store.get()
      expect(paused).toMatchObject({
        turnID: before.next.id, turns: [before.next], budgetReservation: before.budgetReservation,
        settlementError: "Cannot verify which runtime reported the missing session. Operator review required.",
        settlementProgress: { exhausted: true },
      })
      expect(paused.settlementProgress?.nextRetryAt).toBeUndefined()
      const staleRetry = await instance.fetch(new Request(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "retry", expectedSnapshotID: before.stale.snapshotID }),
      }))
      expect(staleRetry.status).toBe(409)
      expect(await runtime.storage.get("turnMissingRecheck")).toMatchObject({ ...before.marker, status: "paused" })
      expect(observed).toEqual({ context: 0, permission: 0 })
      expect(calls).toEqual({ stops: 0, releases: 0 })
      expect(schedulerRows(runtime.storage)).toEqual([])
      await retryPausedObservation(instance, runtime.storage, observed, true)
      expect(await store.getTurn(before.next.id)).toMatchObject({ state: "failed", failureReason: "session_missing" })
      expect((await store.get()).budgetReservation).toEqual(before.budgetReservation)
      expect(calls).toEqual({ stops: 1, releases: 1 })
    })
  })

  it("discards another owner's marker on observation and clears residual markers on reset", async () => {
    const stub = env.CONVERSATION.getByName("C1:stale-recheck")
    const residual = await runInDurableObject(stub, async (instance, runtime) => {
      const { active, store, observed } = await trackedSession(instance, runtime)
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      const owner = dispatchOwner({ ...await store.get(), turnID: "turn_earlier" })
      const stale = { epoch: await scheduler.epoch(), owner, status: "paused" }
      await runtime.storage.put("turnMissingRecheck", stale)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(observed.context).toBe(1)
      expect(await store.getTurn(active.id)).toMatchObject({ failureReason: "session_missing" })
      expect(await runtime.storage.get("turnMissingRecheck")).toBeUndefined()
      return stale
    })
    await runInDurableObject(env.CONVERSATION.getByName("C1:idle-reset-recheck"), async (instance, runtime) => {
      await runtime.storage.put("turnMissingRecheck", residual)
      await (Reflect.get(instance, "scheduler") as ConversationScheduler).reset()
      expect(await runtime.storage.get("turnMissingRecheck")).toBeUndefined()
    })
  })

  it.each(["different session", "dangling ID"])("protects conflicting unheld work with a %s", async mismatch => {
    const stub = env.CONVERSATION.getByName("C1:lost-unheld-" + mismatch)
    await runInDurableObject(stub, async (instance, runtime) => {
      const observed = { context: 0, permission: 0 }
      instance.transport = lostSessionContainer(observed)
      const calls = cleanupCalls(instance)
      const startedAt = Date.now() - 5000
      const sessionID = "ses_lost"
      const turn = newTurn({ delivery: "queue", digest: "conflict", state: "running", acceptedAt: startedAt })
      const initial = {
        phase: "running", sessionID, runStartedAt: startedAt, seen: [], pending: { req: sessionID },
        turnID: mismatch === "dangling ID" ? "turn_absent" : turn.id,
        turns: [{ ...turn, startedAt, sessionID: mismatch === "different session" ? "ses_other" : sessionID }],
      } satisfies ConversationState
      await runtime.storage.put("state", initial)
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      await scheduler.schedule("turn:observe", Date.now(), { sessionID, reason: "unheld-conflict" })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(observed.context).toBeGreaterThan(0)
      const preserved = await runtime.storage.get<ConversationState>("state")
      expect(preserved).toMatchObject({
        ...initial, settlementError: "Cannot verify ownership of the missing session. Operator review required.",
        settlementProgress: { exhausted: true },
      })
      expect(preserved?.settlementProgress?.nextRetryAt).toBeUndefined()
      expect(preserved?.closedTurn).toBeUndefined()
      expect(preserved?.budgetReservation).toBeUndefined()
      expect(schedulerRows(runtime.storage)).toEqual([])
      expect(calls).toEqual({ stops: 0, releases: 0 })
      expect((await new ConversationStore(runtime.storage).eventsAfter(0)).filter(({ event }) => event.type === "error")).toEqual([])
    })
  })

  it("keeps an independently verified interruption cancelled while the reservation remains held", async () => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-verified")
    await runInDurableObject(stub, async (instance, runtime) => {
      const { active, budgetReservation, store } = await trackedSession(instance, runtime)
      await store.transitionTurn(active.id, { executionBaseline: 4 })
      await store.markTurnStopRequested(active.id)
      await store.patch({
        usageExecution: { sessionID: active.sessionID, startedSeq: 5, latestStepSeq: 6, terminalSeq: 7, terminalOutcome: "interrupted" },
      })
      await store.observeTurnStop(active.id)
      const stop = (await store.getTurn(active.id))?.cancellation
      expect(stop).toMatchObject({ requested: true, verified: true, observedStop: true, settled: false })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect((await store.get()).budgetReservation).toEqual(budgetReservation)
      expect((await store.getTurn(active.id))?.cancellation).toEqual(stop)
      const response = await instance.fetch(new Request("https://conversation/turns/" + active.id))
      const { turn } = await response.json<{ turn: unknown }>()
      expect(turn).toMatchObject({
        state: "cancelled", accounting: { state: "held" }, cancellation: { requested: true, observedStop: true, settled: false },
        recovery: { available: false }, output: { available: false, replay: "expired" },
      })
      expect(turn).not.toHaveProperty("failureReason")
      expect(schedulerRows(runtime.storage)).toEqual([])
    })
  })

  it("keeps the dispatch retryable when its missing-session outcome cannot be persisted", async () => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-write")
    await runInDurableObject(stub, async (instance, runtime) => {
      const { active, budgetReservation, store } = await trackedSession(instance, runtime)
      const calls = cleanupCalls(instance)
      const { injected, rejected } = await failMissingSessionWrite(instance, runtime.storage, active.id)
      const reloaded = await runtime.storage.get<ConversationState>("state")
      expect(reloaded).toMatchObject({
        turnID: active.id, turns: [active], phase: "running", runStartedAt: active.startedAt, budgetReservation,
        pending: { perm_lost: active.sessionID, perm_other: "ses_other" },
      })
      expect(reloaded?.closedTurn).toBeUndefined()
      expect(reloaded?.reportedError).toBeUndefined()
      expect(reloaded?.settlementError).toBeUndefined()
      expect(await store.getTurn(active.id)).toEqual(active)
      expect(await store.get()).toMatchObject({ phase: "running", turnID: active.id, budgetReservation, pending: { perm_lost: active.sessionID } })
      expect(calls).toEqual({ stops: 0, releases: 0 })
      expect((await store.eventsAfter(0)).filter(({ event }) => event.type === "error")).toEqual([])
      expect(injected).toEqual(["transaction"])
      expect(rejected).toMatchObject({ message: "synthetic terminal write failure" })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(await store.getTurn(active.id)).toMatchObject({ state: "failed", failureReason: "session_missing" })
      expect(calls).toEqual({ stops: 1, releases: 1 })
    })
  })

  it.each([
    { stage: "stop", notice: "The runtime stop could not be confirmed.", releases: 0 },
    { stage: "release", notice: "The runtime stopped, but lease release could not be confirmed.", releases: 1 },
  ])("reports a failed $stage separately from the missing session", async ({ stage, notice, releases }) => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-" + stage + "-failed")
    await runInDurableObject(stub, async (instance, runtime) => {
      const { active, budgetReservation, store } = await trackedSession(instance, runtime)
      const calls = cleanupCalls(instance, { [stage]: async () => { throw new Error("private-lease-detail") } })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(calls).toEqual({ stops: 1, releases })
      expect(await store.get()).toMatchObject({ phase: "idle", budgetReservation, closedTurn: { reason: "session_missing" } })
      expect(await store.getTurn(active.id)).toMatchObject({ state: "failed", failureReason: "session_missing" })
      const errors = (await store.eventsAfter(0)).filter(({ event }) => event.type === "error")
      expect(errors).toMatchObject([{ event: { turnID: active.id, message: heldNotice + " " + notice } }])
      expect(JSON.stringify(errors)).not.toContain("private-lease-detail")
      expect(schedulerRows(runtime.storage)).toEqual([])
    })
  })

  it("settles the turn, drops its orphaned prompts and stops observing", async () => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-observe")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const observed = { context: 0, permission: 0 }
      instance.transport = lostSessionContainer(observed)
      await runtime.storage.put("state", {
        phase: "running",
        runStartedAt: Date.now() - 5_000,
        sessionID: "ses_lost",
        turnID: "turn-lost",
        seen: [],
        pending: { perm_lost: "ses_lost" },
      } satisfies ConversationState)
      await startLegacyJobs(instance, runtime.storage)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const state = await runtime.storage.get<ConversationState>("state")
      const job = runtime.storage.sql.exec<{ id: string }>(
        "SELECT id FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      return { state, job, observed }
    })
    expect(result.observed.context).toBeGreaterThan(0)
    expect(result.state?.phase).toBe("idle")
    expect(result.state?.turnID).toBeUndefined()
    expect(result.state?.pending).toEqual({})
    expect(result.state?.lastTurnError).toContain("no longer knows this session")
    expect(result.state?.closedTurn).toBeUndefined()
    // A settled turn owes no observation: no retry row may survive it.
    expect(result.job).toBeUndefined()
  })

  it("retains a dispatched reservation for an operator without re-arming the turn", async () => {
    const stub = env.CONVERSATION.getByName("C1:session-lost-retained")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const observed = { context: 0, permission: 0 }
      instance.transport = lostSessionContainer(observed)
      await runtime.storage.put("state", {
        phase: "running",
        runStartedAt: Date.now() - 5_000,
        sessionID: "ses_lost",
        seen: [],
        pending: {},
        budgetReservation: { reservationID: "hold-lost", date: "2026-11-14", dispatched: true },
      } satisfies ConversationState)
      await startLegacyJobs(instance, runtime.storage)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const settled = await runtime.storage.get<ConversationState>("state")
      const afterSettlement = observed.context
      // A later alarm (a lease renewal is enough) must not rehydrate the turn.
      await startLegacyJobs(instance, runtime.storage)
      const rehydrated = runtime.storage.sql.exec<{ id: string }>(
        "SELECT id FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      return { settled, afterSettlement, rehydrated, observed }
    })
    // The spend was dispatched and cannot be measured, so an operator retires it.
    expect(result.settled?.budgetReservation?.reservationID).toBe("hold-lost")
    expect(result.settled?.settlementError).toContain("reservation retained")
    expect(result.settled?.closedTurn).toMatchObject({ reason: "session_missing", sessionID: "ses_lost" })
    expect(result.settled?.phase).toBe("idle")
    expect(result.rehydrated).toBeUndefined()
    expect(result.observed.context).toBe(result.afterSettlement)
  })
})
