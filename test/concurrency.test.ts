import { describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs, startConversationJobs, waitForConversationJobs } from "./helpers/conversation-jobs"
import { emptySessionResponse } from "./helpers/usage-log"
import type { ConversationState } from "../src/conversation-state"

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")

async function setTestBudget(dailyBudgetUSD: number): Promise<void> {
  await runInDurableObject(settings(), async (_instance, state) => {
    await state.storage.deleteAll()
  })
  await settings().fetch("https://settings/put", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dailyBudgetUSD, streaming: false }),
  })
}

/**
 * Concurrency regression: two deliveries of the same Slack event reach the same
 * Durable Object at once. The claim must admit exactly one prompt.
 *
 * Inject the container transport and intercept Slack at the HTTP boundary.
 */

function fakeContainer(prompts: { count: number }) {
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/configure") return json({ ok: true })

        if (url.pathname === "/start") return json(accountingPolicyStart)
        return json({ error: "not found" }, 404)
      }

      if (url.pathname === "/api/config") return json(accountingPolicyConfig)

      if (url.pathname === "/api/session") return json({ data: { id: "ses_1" } })
      if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
      if (url.pathname === "/api/session/ses_1/prompt") {
        prompts.count++
        return json({ data: {} })
      }
      if (url.pathname === "/api/session/ses_1/context") return json({ data: [] })
      if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
      if (url.pathname === "/api/event") {
        return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return json({ error: "not found" }, 404)
    },
  })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe("admission queue", () => {
  it("rejects any reuse of a turnless queue key without disturbing either entry", async () => {
    const stub = env.CONVERSATION.getByName("C1:queue-idempotent-receipt")
    await runInDurableObject(stub, async (instance, runtime) => {
      const input = { text: "same request", idempotencyKey: "request-1" }
      const queue = [
        { id: "q-head", enqueuedAt: 1, source: "http", text: "first", attempts: 0 },
        { id: "q-same", enqueuedAt: 2, source: "http", ...input, attempts: 0 },
      ]
      await runtime.storage.put("state", { phase: "queued", queue, seen: [], pending: {} })
      const post = (body: object, suffix = "") => instance.fetch(new Request("https://conversation/message" + suffix, {
        method: "POST", body: JSON.stringify(body),
      }))
      for (const suffix of ["", "/replay"]) {
        for (const change of [{}, { replaceQueue: false }, { replaceQueue: true }, { text: "changed" }]) {
          const response = await post({ ...input, ...change }, suffix)
          expect(response.status).toBe(409)
          expect(await response.json()).toEqual({ ok: false, error: "idempotency_conflict" })
        }
      }
      const state = await runtime.storage.get<ConversationState>("state")
      expect(state?.queue).toEqual(queue)
      expect(state?.turns ?? []).toEqual([])
    })
  })

  it("drops only a terminally failed head and schedules the next FIFO item", async () => {
    const stub = env.CONVERSATION.getByName("C1:queue-terminal-head")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      await runtime.storage.put("state", { phase: "settling", seen: [], pending: {} })
      const submit = () => instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "cannot start", idempotencyKey: "failed-head" }),
      }))
      const accepted = await submit()
      expect(accepted.status).toBe(202)
      const { turn } = await accepted.json() as { turn: { id: string } }
      const current = await runtime.storage.get<ConversationState>("state")
      const head = current?.queue?.[0]
      if (!head) throw new Error("Missing queued follow-up")
      await runtime.storage.put("state", {
        ...current,
        phase: "queued",
        queue: [
          { ...head, attempts: 4, nextAttemptAt: Date.now() - 1 },
          { id: "q-next", enqueuedAt: 2, source: "slack", text: "keep this", attempts: 0, slack: { channel: "C1" } },
        ],
      })
      const internal = instance as unknown as {
        admissions: {
          drainQueue(): Promise<boolean>
          options: { session: { ensure(text: string, transport: "http" | "slack", slack?: { channel: string; replyTs?: string }): Promise<string> } }
        }
      }
      internal.admissions.options.session.ensure = async () => { throw new Error("permanent session start failure") }
      await internal.admissions.drainQueue()
      const after = await runtime.storage.get<ConversationState>("state")
      const replay = await submit()
      const job = runtime.storage.sql.exec<{ payload: string }>(
        "SELECT payload FROM cf_agents_jobs WHERE id = ? AND capability = ?",
        "admission:retry",
        "conversation-jobs",
      ).toArray()[0]
      return { after, turnID: turn.id, replayStatus: replay.status, replay: await replay.json(), payload: job ? JSON.parse(job.payload) as Record<string, unknown> : undefined }
    })
    expect(result.after?.phase).toBe("queued")
    expect(result.after?.queue?.map(({ id }) => id)).toEqual(["q-next"])
    expect(result.after?.lastTurnError).toBe("permanent session start failure")
    expect(result.after?.turns?.[0]).toMatchObject({ id: result.turnID, state: "failed", finishedAt: expect.any(Number), admissionFailure: "session_start_retry_limit" })
    expect(result.replayStatus).toBe(200)
    expect(result.replay).toMatchObject({ replayed: true, turn: { id: result.turnID, state: "failed", admissionFailure: "session_start_retry_limit" } })
    expect(result.payload).toMatchObject({ queueID: "q-next", reason: "queued-after-retry-limit" })
  })

  it("queues when the container cannot start, then drains on the alarm", async () => {
    await setTestBudget(0.1)
    const stub = env.CONVERSATION.getByName("C1:queue")
    const result = await runInDurableObject(stub, async (instance, state) => {
      let starts = 2
      let prompts = 0
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
          if (port === 4001) {
            if (url.pathname === "/status") return json({ initialized: true })
            if (url.pathname === "/configure") return json({ ok: true })
            if (url.pathname === "/start") {
              if (starts > 0) {
                starts--
                return json({ error: "capacity" }, 500)
              }
              return json(accountingPolicyStart)
            }
            return json({ error: "not found" }, 404)
          }
          if (url.pathname === "/api/config") return json(accountingPolicyConfig)
          if (["/api/session", "/api/session/ses_1"].includes(url.pathname)) return json({ data: { id: "ses_1" } })
          if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
          if (url.pathname === "/api/session/ses_1/prompt") {
            prompts++
            return json({ data: {} })
          }
          if (url.pathname === "/api/session/ses_1/context") return json({ data: [] })
          if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
          if (url.pathname === "/api/event") {
            return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } })
          }
          return json({ error: "not found" }, 404)
        },
      })

      const response = await instance.fetch(
        new Request("https://conversation/message", { method: "POST", body: JSON.stringify({ text: "hello" }) }),
      )
      const status = response.status
      const body = await response.text()
      const beforeDrain = await (await settings().fetch("https://settings/usage/today")).json() as {
        costUSD?: number
        reservedUSD?: number
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        await driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
      }
      const afterDrain = await (await settings().fetch("https://settings/usage/today")).json() as {
        costUSD?: number
        reservedUSD?: number
      }
      return { status, body, prompts, starts, beforeDrain, afterDrain }
    })

    expect(result.status).toBe(202)
    expect(result.body).toContain("queued")
    expect(result.prompts).toBe(1)
    expect(result.starts).toBe(0)
    expect(result.beforeDrain).toMatchObject({ costUSD: 0, reservedUSD: 0 })
    expect(result.afterDrain).toMatchObject({ costUSD: 0, reservedUSD: 0.1 })
  })

  it("queues when the pre-dispatch turn-baseline read fails without taking a hold", async () => {
    await setTestBudget(0.1)
    const stub = env.CONVERSATION.getByName("C1:baseline-read-fails")
    const result = await runInDurableObject(stub, async (instance, state) => {
      let contextReads = 0
      let prompts = 0
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
          if (port === 4001) {
            if (url.pathname === "/status") return json({ initialized: true })
            if (url.pathname === "/configure") return json({ ok: true })

            if (url.pathname === "/start") return json(accountingPolicyStart)
            return json({ error: "not found" }, 404)
          }
          if (url.pathname === "/api/config") return json(accountingPolicyConfig)
          const session = emptySessionResponse(url.pathname, input)
          if (session) return session
          if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
          if (url.pathname === "/api/session/ses_1/context") {
            contextReads++
            return contextReads === 1 ? json({ error: "context unavailable" }, 503) : json({ data: [] })
          }
          if (url.pathname === "/api/session/ses_1/prompt") {
            prompts++
            return json({ data: {} })
          }
          if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
          return json({ error: "not found" }, 404)
        },
      })
      const response = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "hello" }),
      }))
      const initialStatus = response.status
      const initial = await (await settings().fetch("https://settings/usage/today")).json() as {
        reservedUSD?: number
      }
      await driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
      const recovered = await (await settings().fetch("https://settings/usage/today")).json() as {
        reservedUSD?: number
      }
      return { initialStatus, initial, recovered, prompts }
    })

    expect(result.initialStatus).toBe(202)
    expect(result.initial.reservedUSD).toBe(0)
    expect(result.prompts).toBe(1)
    expect(result.recovered.reservedUSD).toBe(0.1)
  })

  it("does not replay a queued prompt after an ambiguous provider response", async () => {
    await setTestBudget(0.1)
    const stub = env.CONVERSATION.getByName("C1:queue-prompt-loss")
    const result = await runInDurableObject(stub, async (instance, state) => {
      let starts = 1
      let prompts = 0
      let prompted = false
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
          if (port === 4001) {
            if (url.pathname === "/status") return json({ initialized: true })
            if (url.pathname === "/configure") return json({ ok: true })
            if (url.pathname === "/start") {
              if (starts-- > 0) return json({ error: "temporary startup failure" }, 500)
              return json(accountingPolicyStart)
            }
            return json({ error: "not found" }, 404)
          }
          if (url.pathname === "/api/config") return json(accountingPolicyConfig)
          if (url.pathname === "/api/session") return json({ data: { id: "ses_1" } })
          if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
          if (url.pathname === "/api/session/ses_1/prompt") {
            prompts++
            prompted = true
            throw new Error("connection reset after dispatch")
          }
          if (url.pathname === "/api/session/ses_1/context") {
            return json({ data: prompted ? [{ id: "u1", type: "user" }] : [] })
          }
          if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
          if (url.pathname === "/api/event") return new Response("", { status: 200 })
          return json({ error: "not found" }, 404)
        },
      })

      const first = await instance.fetch(
        new Request("https://conversation/message", { method: "POST", body: JSON.stringify({ text: "hello" }) }),
      )
      const firstStatus = first.status
      const tailResponse = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "tail must remain queued" }),
      }))
      const beforeDrain = await (await settings().fetch("https://settings/usage/today")).json() as {
        costUSD?: number
        reservedUSD?: number
      }
      await driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
      const afterDispatch = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        phase?: string
        queue?: { text?: string }[]
        budgetReservation?: { dispatched?: boolean }
      }
      await driveConversationJobs(instance, state.storage, ["turn:observe"])
    return { firstStatus, tailStatus: tailResponse.status, beforeDrain, afterDispatch, prompts }
    })
    const usage = await (await settings().fetch("https://settings/usage/today")).json() as { reservedUSD?: number }

    expect(result.firstStatus).toBe(202)
    expect(result.tailStatus).toBe(202)
    expect(result.beforeDrain).toMatchObject({ costUSD: 0, reservedUSD: 0 })
    expect(result.afterDispatch.phase).toBe("running")
    expect(result.afterDispatch.queue?.map(({ text }) => text)).toEqual(["tail must remain queued"])
    expect(result.afterDispatch.budgetReservation).toMatchObject({ dispatched: true })
    expect(result.prompts).toBe(1)
    expect(usage.reservedUSD).toBe(0.1)
  })

  it("preserves a new follow-up queued while the drained prompt is in flight", async () => {
    await setTestBudget(0.1)
    const stub = env.CONVERSATION.getByName("C1:queue-followup-inflight")
    const result = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000)
      await state.storage.put("state", {
        phase: "queued",
        queue: [{ id: "original-queued", enqueuedAt: 1, source: "http", text: "original queued prompt", attempts: 0, nextAttemptAt: Date.now() + 60_000 }],
        seen: [],
        pending: {},
      })
      let enterPrompt!: () => void
      let finishPrompt!: () => void
      const entered = new Promise<void>((resolve) => { enterPrompt = resolve })
      const gate = new Promise<void>((resolve) => { finishPrompt = resolve })
      let prompts = 0
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
          if (port === 4001) {
            if (url.pathname === "/status") return json({ initialized: true })
            if (url.pathname === "/configure") return json({ ok: true })

            if (url.pathname === "/start") return json(accountingPolicyStart)
            return json({ error: "not found" }, 404)
          }
          if (url.pathname === "/api/config") return json(accountingPolicyConfig)
          if (url.pathname === "/api/session") return json({ data: { id: "ses_1" } })
          if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
          if (url.pathname === "/api/session/ses_1/prompt") {
            prompts++
            enterPrompt()
            await gate
            return json({ data: {} })
          }
          if (url.pathname === "/api/session/ses_1/context") return json({ data: [{
            id: "prior-assistant",
            type: "assistant",
            time: { created: Date.now() - 10_000, completed: Date.now() - 9_000 },
            finish: "stop",
            cost: 0,
            content: [{ type: "text", text: "prior turn" }],
          }] })
          if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
          return json({ error: "not found" }, 404)
        },
      })

      // Consume the one-time legacy alarm translation while the queued item is
      // still future-dated; then explicitly fire its typed admission job below.
      await (await instance.fetch(new Request("https://conversation/health"))).text()
      state.storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ?, running = 0, execution_started_at = NULL WHERE id = ? AND capability = ?",
        Date.now(),
        "legacy:bootstrap",
        "conversation-jobs",
      )
      await instance.alarm()
      const draining = await startConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
      await entered
      const followup = await instance.fetch(
        new Request("https://conversation/message", {
          method: "POST",
          body: JSON.stringify({ text: "follow-up arriving during dispatch" }),
        }),
      )
      const followupStatus = followup.status
      const secondFollowup = await instance.fetch(new Request("https://conversation/message", {
        method: "POST",
        body: JSON.stringify({ text: "second follow-up arriving during dispatch" }),
      }))
      const secondFollowupStatus = secondFollowup.status
      finishPrompt()
      await draining.completion
      await waitForConversationJobs(state.storage)
      const current = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        phase?: string
        queue?: { text?: string }[]
        runStartedAt?: number
        turnBaseline?: string
        sessionID?: string
        budgetReservation?: { dispatched?: boolean }
      }
      // Simulate a restart after the marker and a queued follow-up have both
      // been persisted. Recovery must resume the owner before queue drain.
      const stored = await state.storage.get<Record<string, unknown>>("state")
      await state.storage.put("state", { ...stored, phase: "queued" })
      await driveConversationJobs(instance, state.storage, ["turn:observe", "admission:retry"], { queued: true })
      const recovered = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        phase?: string
        queue?: { text?: string }[]
        runStartedAt?: number
        turnBaseline?: string
        sessionID?: string
        budgetReservation?: { dispatched?: boolean }
      }
      return { followupStatus, secondFollowupStatus, prompts, current, recovered }
    })

    expect(result.followupStatus).toBe(202)
    expect(result.secondFollowupStatus).toBe(202)
    expect(result.prompts).toBe(1)
    expect(result.current.phase).toBe("running")
    expect(result.current.queue?.map(({ text }) => text)).toEqual([
      "follow-up arriving during dispatch",
      "second follow-up arriving during dispatch",
    ])
    expect(result.current.turnBaseline).toBe("prior-assistant")
    expect(result.current.budgetReservation).toMatchObject({ dispatched: true })
    expect(result.recovered.phase).toBe("running")
    expect(result.recovered.queue?.map(({ text }) => text)).toEqual([
      "follow-up arriving during dispatch",
      "second follow-up arriving during dispatch",
    ])
    expect(result.recovered.turnBaseline).toBe("prior-assistant")
    expect(result.recovered.runStartedAt).toBe(result.current.runStartedAt)
    expect(result.recovered.sessionID).toBe("ses_1")
    expect(result.recovered.budgetReservation).toMatchObject({ dispatched: true })
    expect(result.prompts).toBe(1)
  })

  it("keeps a queued message while container capacity is full", async () => {
    await setTestBudget(0)
    const stub = env.CONVERSATION.getByName("C1:capacity-queue")
    const result = await runInDurableObject(stub, async (instance, state) => {
      const prompts = { count: 0 }
      instance.transport = fakeContainer(prompts)

      // The transport seam bypasses the real lease path, so inject the same
      // error the Settings DO returns when the cap is full.
      const original = (instance as unknown as { ensureReady(): Promise<unknown> }).ensureReady.bind(
        instance,
      )
      let capacityFailures = 8
      ;(
        instance as unknown as { ensureReady(): Promise<unknown> }
      ).ensureReady = async () => {
        if (capacityFailures > 0) {
          capacityFailures--
          throw new Error("container capacity reached")
        }
        return original()
      }

      const response = await instance.fetch(
        new Request("https://conversation/message", {
          method: "POST",
          body: JSON.stringify({ text: "hello" }),
        }),
      )
      const status = response.status
      await response.text()

      // More alarms than the old bounded prompt-retry budget.
      for (let attempt = 0; attempt < 6; attempt++) {
        await driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
      }
      const queuedAfterPressure = (await (
        await instance.fetch(new Request("https://conversation/state"))
      ).json()) as { queue?: unknown[] }

      // Capacity frees: the same queued message runs, it was not dropped.
      capacityFailures = 0
      await driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
      const queuedAfterDrain = (await (
        await instance.fetch(new Request("https://conversation/state"))
      ).json()) as { queue?: unknown[] }

      return { status, prompts: prompts.count, queuedAfterPressure, queuedAfterDrain }
    })

    expect(result.status).toBe(202)
    expect(result.queuedAfterPressure.queue).toHaveLength(1)
    expect(result.prompts).toBe(1)
    expect(result.queuedAfterDrain.queue).toHaveLength(0)
  })
})

describe("conversation concurrency", () => {
  it("answers an exact-key race with one admission and one stable receipt", async () => {
    await setTestBudget(0)
    const stub = env.CONVERSATION.getByName("C1:http-idempotency-race")
    await runInDurableObject(stub, async (instance) => {
      const prompts = { count: 0 }
      const transport = fakeContainer(prompts)
      const preparing = deferred()
      const release = deferred()
      instance.transport = port => ({ async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        if (port === 4001 && url.pathname === "/start") {
          preparing.resolve()
          await release.promise
        }
        return transport(port).fetch(input)
      } })
      const submit = () => instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "one prompt", idempotencyKey: "race-key" }),
      }))
      const first = submit()
      await preparing.promise
      try {
        const racing = await submit()
        expect(racing.status).toBe(409)
        expect(await racing.json()).toEqual({ ok: false, error: "admission_in_progress" })
      } finally { release.resolve() }
      const original = await first
      expect(original.status).toBe(200)
      const { turn } = await original.json() as { turn: { id: string } }
      const replay = await submit()
      expect(await replay.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
      expect(prompts.count).toBe(1)
    })
  })

  it("admits a duplicate Slack event exactly once", async ({ onTestFinished }) => {
    await setTestBudget(0)
    const endpoint = "https://slack.com/api/conversations.history"
    const history = vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== endpoint || init?.method !== "POST") throw new Error("Unexpected Slack request")
      return Response.json({ ok: true, messages: [] })
    })
    vi.stubGlobal("fetch", history)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const stub = env.CONVERSATION.getByName("C1:dup")
    const result = await runInDurableObject(stub, async (instance) => {
      const prompts = { count: 0 }
      instance.transport = fakeContainer(prompts)

      const body = JSON.stringify({
        eventID: "evt_dup",
        replyTs: "1",
        event: { type: "app_mention", channel: "C1", ts: "1", text: "<@UBOT> hello" },
      })

      const [first, second] = await Promise.all([
        instance.fetch(new Request("https://conversation/slack", { method: "POST", body })),
        instance.fetch(new Request("https://conversation/slack", { method: "POST", body })),
      ])

      const bodies = await Promise.all([first.json(), second.json()])
      return { statuses: [first.status, second.status], bodies, prompts: prompts.count }
    })

    expect(result.statuses).toEqual([200, 200])
    expect(result.bodies).toEqual(expect.arrayContaining([{ ok: true, sessionID: "ses_1" }, { ok: true, duplicate: true }]))
    // Context failures are swallowed, so verify every attempted request after dispatch.
    expect(history.mock.calls.map(([url, init]) => ({
      url, method: init?.method, body: JSON.parse(String(init?.body ?? "null")),
    }))).toEqual([{ url: endpoint, method: "POST", body: { channel: "C1", latest: "1", inclusive: false, limit: 20 } }])
    expect(result.prompts).toBe(1)
  })
})
