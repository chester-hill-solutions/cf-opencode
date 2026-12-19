import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationStore, type ConversationState } from "../src/state"
import { newTurn } from "../src/turns"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { usageLogResponse } from "./helpers/usage-log"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"

/**
 * A turn that ends with a transient runtime or provider failure resumes in the
 * same session instead of failing. The failed step is fenced off so it cannot
 * settle the resumed turn, and the bound retries are visible.
 */

interface Message {
  id: string
  type: "user" | "assistant" | "model-switched"
  content?: Array<{ type: string; text: string }>
  time?: { created?: number; completed?: number }
  finish?: string
  cost?: number
  tokens?: { input?: number; output?: number }
  error?: { message: string }
}

const user = (id: string, text: string): Message => ({ id, type: "user", content: [{ type: "text", text }] })
const assistant = (id: string, text: string, finish = "stop"): Message => ({
  id, type: "assistant", content: [{ type: "text", text }], time: { created: 1, completed: 2 }, finish,
})
const failed = (id: string, error: string): Message => ({
  id, type: "assistant", content: [], error: { message: error },
  time: { created: Date.now() + 1, completed: Date.now() + 2 }, finish: "error",
  cost: 0.01, tokens: { input: 1, output: 0 },
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function controlResponse(url: URL): Response | undefined {
  if (url.pathname === "/status") return json({ initialized: true })
  if (url.pathname === "/configure") return json({ ok: true })
  if (url.pathname === "/start") return json(accountingPolicyStart)
  if (url.pathname === "/checkpoint") return new Response(null, { status: 204 })
  return undefined
}

function contextResponse(
  url: URL,
  prompted: boolean,
  options: { beforePrompt: Message[]; afterPrompt: () => Message[] },
  input: Request | string | URL,
): Response | undefined {
  if (url.pathname === "/api/session/ses_retry/context") {
    return json({ data: prompted ? options.afterPrompt() : options.beforePrompt })
  }
  if (url.pathname === "/api/experimental/session/ses_retry/log") {
    return usageLogResponse(input, "ses_retry", prompted ? options.afterPrompt() : options.beforePrompt)
  }
  return undefined
}

function runtimeResponse(
  url: URL,
  prompted: boolean,
  options: { beforePrompt: Message[]; afterPrompt: () => Message[]; counters: { prompts: number }; prompt: () => void },
  input: Request | string | URL,
): Response | undefined {
  if (url.pathname === "/api/config") return json(accountingPolicyConfig)
  if (url.pathname === "/api/session" || url.pathname === "/api/session/ses_retry") return json({ data: { id: "ses_retry" } })
  if (url.pathname === "/api/session/ses_retry/model") return new Response(null, { status: 204 })
  if (url.pathname === "/api/session/ses_retry/prompt") {
    options.counters.prompts++
    options.prompt()
    return json({ data: {} })
  }
  if (url.pathname === "/api/session/ses_retry/permission") return json({ data: [] })
  if (url.pathname === "/api/event") return new Response("", { status: 200 })
  return contextResponse(url, prompted, options, input)
}

function fakeContainer(options: {
  beforePrompt: Message[]
  afterPrompt: () => Message[]
  counters: { prompts: number; sent?: unknown[] }
  onPrompt?: () => void
}) {
  let prompted = false
  const runtime = { ...options, prompt: () => { prompted = true; options.onPrompt?.() } }
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
      if (input instanceof Request && url.pathname.endsWith("/prompt")) options.counters.sent?.push(await input.json())
      const response = port === 4001 ? controlResponse(url) : runtimeResponse(url, prompted, runtime, input)
      return response ?? json({ error: "not found" }, 404)
    },
  })
}

async function state(instance: { fetch(request: Request): Promise<Response> }) {
  const response = await instance.fetch(new Request("https://conversation/state"))
  return (await response.json()) as {
    phase?: string
    lastReply?: string
    settlementError?: string
    budgetReservation?: unknown
    turnRetry?: { attempts: number; afterMessageID: string; reason: string }
    turns?: Array<{ id: string; state: string }>
  }
}

async function prepare(name: string) {
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  await runInDurableObject(settings, async (_instance, storage) => { await storage.storage.deleteAll() })
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: false }) })
  return env.CONVERSATION.getByName(name)
}

async function admit(instance: { fetch(request: Request): Promise<Response> }) {
  const response = await instance.fetch(new Request("https://conversation/message", {
    method: "POST", body: JSON.stringify({ text: "do the work" }),
  }))
  await response.text()
  expect(response.status).toBe(200)
}

async function readOutput(instance: { fetch(request: Request): Promise<Response> }, id: string) {
  const url = "https://conversation/turns/" + id
  const [status, reply] = await Promise.all([instance.fetch(new Request(url)), instance.fetch(new Request(url + "/reply"))])
  expect(status.status).toBe(200)
  expect(reply.status).toBe(200)
  expect(reply.headers.get("cache-control")).toBe("no-store")
  expect(reply.headers.get("x-aboiteau-reply-cursor")).toMatch(/^\d+$/)
  const body = await status.json<{ turn: { id: string; state: string; output: unknown } }>()
  expect(body.turn.id).toBe(id)
  const result = await reply.json<{ reply: string; available: boolean; replay: string }>()
  expect(JSON.stringify([body, result])).not.toContain("private-provider-detail")
  return { turn: body.turn, result }
}

function expectFailure(original: Awaited<ReturnType<typeof readOutput>>, text: string, failureReason = "execution_failed") {
  const output = text ? { available: true, replay: "retained" } : { available: false, replay: "none" }
  expect(original.turn).toMatchObject({ state: "failed", failureReason })
  expect({ output: original.turn.output, reply: original.result }).toEqual({ output, reply: { ...output, reply: text } })
}

it.each([
  { kind: "absent", text: "" },
  { kind: "partial", text: "partial answer" },
])("keeps a failed turn's $kind answer distinct from its queued successor's reply", async ({ kind, text }) => {
  const name = "C1:failed-before-successor-" + kind
  const stub = await prepare(name)
  const firstID = await runInDurableObject(stub, async (instance, runtime) => {
    const counters = { prompts: 0 }
    const messages = [user("u0", "start")]
    instance.transport = fakeContainer({ beforePrompt: messages.slice(), afterPrompt: () => messages, counters })
    await admit(instance)
    const first = (await state(instance)).turns?.[0]
    if (!first) throw new Error("missing original turn")
    const queued = await instance.fetch(new Request("https://conversation/message", {
      method: "POST", body: JSON.stringify({ text: "successor" }),
    }))
    expect(queued.status).toBe(202)
    const { turn: second } = await queued.json<{ turn: { id: string } }>()
    expect(second.id).not.toBe(first.id)
    const failure = failed("a1", "Insufficient balance. private-provider-detail")
    failure.content = [{ type: "tool", text: "private-provider-detail" }, { type: "text", text }]
    messages.push(user("u1", "do the work"), failure)
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    expectFailure(await readOutput(instance, first.id), text)
    await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
    expect(counters.prompts).toBe(2)
    messages.push(user("u2", "successor"), assistant("a2", "successor answer", "tool-calls"))
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    const successor = await readOutput(instance, second.id)
    expect(successor.turn).toMatchObject({ state: "running", output: { available: true, replay: "retained" } })
    expect(successor.turn).not.toHaveProperty("failureReason")
    expect(successor.result).toEqual({ available: true, replay: "retained", reply: "successor answer" })
    expectFailure(await readOutput(instance, first.id), text)
    const store = new ConversationStore(runtime.storage)
    for (let i = 0; i < 200; i++) await store.appendEvent({ type: "settled", turnID: "turn_other" })
    expect((await store.eventsAfter(0)).some(({ event }) => event.turnID === first.id)).toBe(false)
    return first.id
  })
  await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(env.CONVERSATION.getByName(name), async instance => {
    expectFailure(await readOutput(instance, firstID), text)
  })
})

it("reports a terminal timeout when the observer closes an overdue turn without a hold", async () => {
  const stub = await prepare("C1:failed-timeout")
  await runInDurableObject(stub, async (instance, runtime) => {
    instance.transport = fakeContainer({ beforePrompt: [], afterPrompt: () => [], counters: { prompts: 0 } })
    const store = new ConversationStore(runtime.storage)
    const runStartedAt = Date.now() - TURN_TIMEOUT_MS - 1000
    const sessionID = "ses_retry"
    const turn = newTurn({ delivery: "queue", digest: "timeout", state: "running", acceptedAt: runStartedAt })
    await store.beginTurn({ ...turn, startedAt: runStartedAt, sessionID }, { active: true })
    await store.patch({ phase: "running", sessionID, runStartedAt })
    const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
    await scheduler.schedule("turn:observe", Date.now(), { sessionID, reason: "timeout-regression" })
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    expect(await runtime.storage.get("turnTimeout")).toMatchObject({ sessionID, runStartedAt })
    expectFailure(await readOutput(instance, turn.id), "", "turn_timed_out")
  })
})

it.each(["failed", "completed"])("waits for settlement of an overdue held turn that later %s", async outcome => {
  const stub = await prepare("C1:held-timeout-" + outcome)
  await runInDurableObject(stub, async (instance, runtime) => {
    const messages = [user("u0", "start")]
    instance.transport = fakeContainer({ beforePrompt: messages.slice(), afterPrompt: () => messages, counters: { prompts: 0 } })
    await admit(instance)
    messages.push(user("u1", "do the work"))
    const store = new ConversationStore(runtime.storage)
    const runStartedAt = Date.now() - TURN_TIMEOUT_MS - 1000
    const { turnID, budgetReservation, sessionID } = await store.patch({ runStartedAt })
    if (!turnID || !budgetReservation?.dispatched) throw new Error("expected a dispatched turn")
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    expect(await runtime.storage.get("turnTimeout")).toMatchObject({ sessionID, runStartedAt })
    expect(await store.get()).toMatchObject({ budgetReservation, settlementProgress: { attempts: 1 } })
    const paused = await readOutput(instance, turnID)
    expect(paused.turn.state).toBe("running")
    expect(paused.turn).not.toHaveProperty("failureReason")

    messages.push(outcome === "failed"
      ? failed("a1", "Insufficient balance. private-provider-detail")
      : { ...assistant("a1", "late answer"), time: { created: Date.now() + 1, completed: Date.now() + 2 }, cost: 0.01 })
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    expect((await store.get()).budgetReservation).toBeUndefined()
    const settled = await readOutput(instance, turnID)
    if (outcome === "failed") expectFailure(settled, "")
    else {
      expect(settled.turn.state).toBe("completed")
      expect(settled.turn).not.toHaveProperty("failureReason")
      expect(settled.result).toEqual({ available: true, replay: "retained", reply: "late answer" })
    }
  })
})

describe("turn retries", () => {
  it("resumes the same turn after a retryable failure and settles once", async () => {
    const stub = await prepare("C1:retry-resume")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const counters = { prompts: 0, sent: [] as unknown[] }
      let messages: Message[] = [user("u0", "start")]
      instance.transport = fakeContainer({ beforePrompt: [user("u0", "start")], afterPrompt: () => messages, counters })
      await admit(instance)

      messages = [user("u0", "start"), user("u1", "do the work"), failed("a1", "Service unavailable")]
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const first = await state(instance)
      const firstPrompts = counters.prompts

      // Skip the backoff without waiting.
      const saved = await runtime.storage.get<Record<string, unknown>>("state")
      const retry = saved?.turnRetry as { nextAttemptAt: number } | undefined
      expect(retry).toBeTruthy()
      await runtime.storage.put("state", {
        ...saved,
        turnRetry: { ...retry, nextAttemptAt: Date.now() - 1 },
      })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const resumed = await state(instance)
      const resumedPrompts = counters.prompts

      messages = [
        ...messages,
        user("u2", "continue"),
        { ...assistant("a2", "finished"), time: { created: Date.now() + 2, completed: Date.now() + 3 }, cost: 0.1 },
      ]
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const settled = await state(instance)
      return { first, firstPrompts, resumed, resumedPrompts, settled, counters }
    })

    expect(result.first.phase).toBe("running")
    expect(result.first.turnRetry).toMatchObject({ attempts: 1, afterMessageID: "a1" })
    expect(result.first.budgetReservation).toBeDefined()
    expect(result.firstPrompts).toBe(1)

    expect(result.resumed.phase).toBe("running")
    expect(result.resumedPrompts).toBe(2)
    expect(result.counters.sent[0]).toMatchObject({ metadata: { aboiteau: { source: "http", previous: false } } })
    expect(result.counters.sent[1]).toMatchObject({ metadata: { aboiteau: { source: "retry", timeoutMinutes: 30 } } })

    expect(result.settled.phase).toBe("idle")
    expect(result.settled.budgetReservation).toBeUndefined()
    expect(result.settled.turnRetry).toBeUndefined()
    expect(result.settled.turns?.[0]).toMatchObject({ state: "completed" })
    expect(result.counters.prompts).toBe(2)
  })

  it.each(["continue", "stop"])("honours %s during backoff after a steered step is interrupted", async action => {
    const stub = await prepare("C1:interrupted-" + action)
    await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const counters = { prompts: 0, sent: [] as unknown[] }
      const messages = [user("u0", "start")]
      const transport = fakeContainer({ beforePrompt: messages.slice(), afterPrompt: () => messages, counters })
      const workspaceRepository = {
        schemaVersion: 1, bindingID: crypto.randomUUID(), repository: "https://github.com/example/fixture",
        baseBranch: "main", workingBranch: "task/review", status: "bound", baseCommit: "a".repeat(40),
      } as const
      await runtime.storage.put("state", { ...await store.get(), workspaceRepository })
      let stopRequested = false
      const decisions: string[] = []
      instance.transport = port => ({ async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init)
        const path = new URL(request.url).pathname
        if (path === "/start") return json({ ...accountingPolicyStart, workspaceRepository })
        if (path.includes("/permission") && request.method !== "GET") decisions.push(path)
        if (stopRequested && path.endsWith("/log")) {
          return usageLogResponse(request, "ses_retry", messages, { execution: "interrupted" })
        }
        return transport(port).fetch(request)
      } })
      const send = (body: unknown) => instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify(body),
      }))
      const goal = "Review the supplied summary"
      const acceptanceCriteria = "Report any missing evidence to the supervisor"
      const guidance = "Use the supplied figures only"
      expect((await send({ text: goal, workOrder: { acceptanceCriteria } })).status).toBe(202)
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const { turnID, sessionID, budgetReservation } = await store.get()
      if (!turnID || !budgetReservation?.dispatched) throw new Error("expected original dispatch")
      expect(await (await send({ text: guidance, delivery: "steer" })).json()).toMatchObject({ outcome: "acknowledged" })
      const original = goal + "\n\nAcceptance criteria:\n" + acceptanceCriteria
      expect(counters.sent).toMatchObject([{ text: original }, { text: guidance, delivery: "steer" }])
      expect(counters.sent[1]).toMatchObject({ id: expect.any(String) })
      const steerID = (counters.sent[1] as { id: string }).id
      messages.push(user("u1", original), user(steerID, guidance), failed("a1", "Step interrupted"))
      const observe = () => driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await observe()
      const { turnRetry } = await store.get()
      expect(turnRetry).toMatchObject({ turnID, afterMessageID: "a1", attempts: 1 })
      if (!turnRetry) throw new Error("missing retry")
      if (action === "stop") {
        stopRequested = await store.markTurnStopRequested(turnID)
        expect(stopRequested).toBe(true)
      }
      await store.patch({ turnRetry: { ...turnRetry, nextAttemptAt: 0 } })
      await observe()
      if (action === "continue") {
        expect(await store.get()).toMatchObject({ turnID, sessionID, workspaceRepository, budgetReservation })
        expect(counters.sent[2]).toMatchObject({ delivery: "queue", metadata: { aboiteau: { source: "retry" } } })
        messages.push(user("u3", "continue"), {
          ...assistant("a2", "Missing evidence: receipts"), time: { created: Date.now() + 3, completed: Date.now() + 4 }, cost: 0.01,
        })
        await observe()
      }
      expect(counters.prompts).toBe(action === "stop" ? 2 : 3)
      expect(decisions).toEqual([])
      const { turn, result } = await readOutput(instance, turnID)
      expect(turn).toMatchObject({ state: action === "stop" ? "cancelled" : "completed", workOrder: { goal, acceptanceCriteria } })
      if (action === "continue") expect(result.reply).toBe("Missing evidence: receipts")
      const settled = await store.get()
      expect(settled.workspaceRepository).toEqual(workspaceRepository)
      expect(settled.budgetReservation).toBeUndefined()
      expect(settled.turnRetry).toBeUndefined()
    })
  })

  it("steers during retry backoff without an automatic duplicate prompt", async () => {
    const stub = await prepare("C1:steered-backoff")
    await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const counters = { prompts: 0, sent: [] as unknown[] }
      const messages: Message[] = [user("u0", "start")]
      const transport = fakeContainer({ beforePrompt: messages.slice(), afterPrompt: () => messages, counters })
      const workspaceRepository = {
        schemaVersion: 1, bindingID: crypto.randomUUID(), repository: "https://github.com/example/steered-backoff",
        baseBranch: "main", workingBranch: "task/steer-backoff", status: "bound", baseCommit: "c".repeat(40),
      } as const
      await runtime.storage.put("state", { ...await store.get(), workspaceRepository })
      instance.transport = port => ({ async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init)
        if (new URL(request.url).pathname === "/start") return json({ ...accountingPolicyStart, workspaceRepository })
        return transport(port).fetch(request)
      } })
      expect((await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "Review the supplied summary", workOrder: { acceptanceCriteria: "Report missing evidence" } }),
      }))).status).toBe(202)
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const { turnID, sessionID, budgetReservation } = await store.get()
      if (!turnID || !budgetReservation?.dispatched) throw new Error("expected original dispatch")
      const failedStep: Message = {
        ...failed("a1", "Step interrupted"),
        content: [{ type: "text", text: "Initial intention to inspect the checkout" }],
      }
      messages.push(
        user("u1", "Review the supplied summary\n\nAcceptance criteria:\nReport missing evidence"),
        assistant("a0", "Initial intention to inspect the checkout", "tool-calls"),
        failedStep,
      )
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const pending = await store.get()
      expect(pending.turnRetry).toMatchObject({ turnID, afterMessageID: "a1", attempts: 1 })
      const guidance = "Use the supplied figures only"
      const steering = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: guidance, delivery: "steer" }),
      }))
      expect(steering.status).toBe(200)
      expect(await steering.json()).toMatchObject({ outcome: "acknowledged" })
      const steered = await store.get()
      expect(steered.turnRetry?.supersededAt).toBeTypeOf("number")
      expect(steered.turnRetry?.promptedAt).toBeUndefined()
      expect(steered.turnSteering).toMatchObject({
        turnID, sessionID, acceptedAt: expect.any(Number), messageID: expect.any(String),
      })
      expect(steered).toMatchObject({ turnID, sessionID, workspaceRepository, budgetReservation })
      if (!steered.turnRetry) throw new Error("missing superseded retry")
      // Accepted steering re-armed the real observation job earlier than the
      // pending retry backoff; drive that scheduled wake without rewriting state.
      const scheduled = runtime.storage.sql.exec<{ time: number; payload: string }>(
        "SELECT time, payload FROM cf_agents_jobs WHERE id = ? AND capability = ?",
        "turn:observe", "conversation-jobs",
      ).toArray()[0]
      if (!scheduled) throw new Error("missing turn:observe wake")
      expect(JSON.parse(scheduled.payload)).toMatchObject({ reason: "manual-interrupt" })
      expect(scheduled.time).toBeLessThan(steered.turnRetry.nextAttemptAt)
      expect(scheduled.time).toBeLessThanOrEqual(Date.now() + 3_000)
      expect(counters.sent[1]).toMatchObject({ text: guidance, delivery: "steer", id: steered.turnSteering?.messageID })
      messages.push(user(String(steered.turnSteering?.messageID), guidance))
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(counters.prompts).toBe(2)
      expect(counters.sent[1]).toMatchObject({ text: guidance, delivery: "steer" })
      messages.push({ ...assistant("a2", "Missing evidence: receipts"), time: { created: Date.now() + 4, completed: Date.now() + 5 }, cost: 0.01 })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(counters.prompts).toBe(2)
      const { turn, result } = await readOutput(instance, turnID)
      expect(turn).toMatchObject({
        state: "completed",
        workOrder: { goal: "Review the supplied summary", acceptanceCriteria: "Report missing evidence" },
      })
      expect(result.reply).toBe("Missing evidence: receipts")
      expect(result.reply).not.toContain("Initial intention")
      const settled = await store.get()
      expect(settled.workspaceRepository).toEqual(workspaceRepository)
      expect(settled.budgetReservation).toBeUndefined()
      expect(settled.turnRetry).toBeUndefined()
    })
  })

  it("fences scheduling when steering is accepted before a retry exists", async () => {
    const stub = await prepare("C1:steer-before-retry")
    await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const counters = { prompts: 0, sent: [] as unknown[] }
      const messages: Message[] = [user("u0", "start")]
      const transport = fakeContainer({ beforePrompt: messages.slice(), afterPrompt: () => messages, counters })
      const workspaceRepository = {
        schemaVersion: 1, bindingID: crypto.randomUUID(), repository: "https://github.com/example/steer-before-retry",
        baseBranch: "main", workingBranch: "task/steer-before-retry", status: "bound", baseCommit: "d".repeat(40),
      } as const
      await runtime.storage.put("state", { ...await store.get(), workspaceRepository })
      instance.transport = port => ({ async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init)
        if (new URL(request.url).pathname === "/start") return json({ ...accountingPolicyStart, workspaceRepository })
        return transport(port).fetch(request)
      } })
      const send = (body: unknown) => instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify(body),
      }))
      expect((await send({
        text: "Review the supplied summary", workOrder: { acceptanceCriteria: "Report missing evidence" },
      })).status).toBe(202)
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const { turnID, sessionID, budgetReservation } = await store.get()
      if (!turnID || !budgetReservation?.dispatched) throw new Error("expected original dispatch")
      const failureAt = Date.now()
      const failedStep: Message = {
        ...failed("a1", "Step interrupted"),
        time: { created: failureAt, completed: failureAt + 1 },
        content: [{ type: "text", text: "Initial intention to inspect the checkout" }],
      }
      messages.push(
        user("u1", "Review the supplied summary\n\nAcceptance criteria:\nReport missing evidence"),
        assistant("a0", "Initial intention to inspect the checkout", "tool-calls"),
        failedStep,
      )
      await new Promise(resolve => setTimeout(resolve, 5))
      const guidance = "Use the supplied figures only"
      const steering = await send({ text: guidance, delivery: "steer" })
      expect(steering.status).toBe(200)
      expect(await steering.json()).toMatchObject({ outcome: "acknowledged" })
      const steered = await store.get()
      expect(steered.turnRetry).toBeUndefined()
      expect(steered.turnSteering).toMatchObject({
        turnID, sessionID, acceptedAt: expect.any(Number), messageID: expect.any(String),
      })
      expect(counters.prompts).toBe(2)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const fenced = await store.get()
      expect(fenced.turnRetry).toMatchObject({
        turnID, attempts: 0, afterMessageID: "a1", nextAttemptAt: expect.any(Number), supersededAt: expect.any(Number),
      })
      expect(fenced.turnRetry?.supersededAt).toBe(fenced.turnRetry?.nextAttemptAt)
      expect(counters.prompts).toBe(2)
      messages.push(user(String(steered.turnSteering?.messageID), guidance))
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(counters.prompts).toBe(2)
      messages.push({ ...assistant("a2", "Missing evidence: receipts"), time: { created: Date.now() + 4, completed: Date.now() + 5 }, cost: 0.01 })
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(counters.prompts).toBe(2)
      const { turn, result } = await readOutput(instance, turnID)
      expect(turn).toMatchObject({
        state: "completed",
        workOrder: { goal: "Review the supplied summary", acceptanceCriteria: "Report missing evidence" },
      })
      expect(result.reply).toBe("Missing evidence: receipts")
      expect(result.reply).not.toContain("Initial intention")
      const settled = await store.get()
      expect(settled.workspaceRepository).toEqual(workspaceRepository)
      expect(settled.budgetReservation).toBeUndefined()
      expect(settled.turnRetry).toBeUndefined()
    })
  })

  it("does not resend a retry prompt after post-send persistence fails", async () => {
    const stub = await prepare("C1:retry-post-send-fault")
    await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const counters = { prompts: 0, sent: [] as unknown[] }
      let armed = false
      let prompted = false
      let faulted = false
      const messages: Message[] = [user("u0", "start")]
      instance.transport = fakeContainer({
        beforePrompt: messages.slice(), afterPrompt: () => messages, counters,
        onPrompt: () => { if (armed) prompted = true },
      })
      await admit(instance)
      const { turnID, sessionID, budgetReservation } = await store.get()
      if (!turnID || !budgetReservation?.dispatched) throw new Error("expected original dispatch")
      messages.push(user("u1", "do the work"), failed("a1", "Service unavailable"))
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const retry = (await store.get()).turnRetry
      expect(retry).toMatchObject({ turnID, afterMessageID: "a1", attempts: 1 })
      if (!retry) throw new Error("missing retry")
      await store.patch({ turnRetry: { ...retry, nextAttemptAt: 0 } })
      const storage = runtime.storage as unknown as { put(key: string, value: unknown, options?: unknown): Promise<void> }
      const originalPut = storage.put.bind(storage)
      storage.put = async (key, value, options) => {
        if (!faulted && key === "state" && prompted) {
          faulted = true
          throw new Error("synthetic post-send state write failure")
        }
        return originalPut(key, value, options)
      }
      armed = true
      try {
        await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
        const after = await store.get()
        expect(counters.prompts).toBe(2)
        expect(after.turnRetry?.promptedAt).toBeUndefined()
        expect(after.turnRetry?.delivery).toMatchObject({ state: "unknown" })
        expect(after).toMatchObject({ turnID, sessionID, budgetReservation })
        expect((await store.eventsAfter(0)).some(({ event }) =>
          event.type === "error" && event.message.includes("outcome is unknown"))).toBe(true)
        await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
        expect(counters.prompts).toBe(2)
        expect((await store.get()).budgetReservation).toBeDefined()
      } finally {
        storage.put = originalPut
      }
    })
  })

  it("settles a terminal failure without retrying", async () => {
    const stub = await prepare("C1:retry-terminal")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const counters = { prompts: 0 }
      let messages: Message[] = [user("u0", "start")]
      instance.transport = fakeContainer({ beforePrompt: [user("u0", "start")], afterPrompt: () => messages, counters })
      await admit(instance)
      messages = [user("u0", "start"), user("u1", "do the work"), failed("a1", "Insufficient balance. Top up at https://opencode.ai")]
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      return { current: await state(instance), counters }
    })
    expect(result.current.phase).toBe("idle")
    expect(result.current.turnRetry).toBeUndefined()
    expect(result.current.turns?.[0]).toMatchObject({ state: "failed" })
    expect(result.counters.prompts).toBe(1)
  })

  it("settles visibly once the retry limit is exhausted", async () => {
    const stub = await prepare("C1:retry-exhausted")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const counters = { prompts: 0 }
      let messages: Message[] = [user("u0", "start")]
      instance.transport = fakeContainer({ beforePrompt: [user("u0", "start")], afterPrompt: () => messages, counters })
      await admit(instance)
      const saved = await runtime.storage.get<Record<string, unknown>>("state")
      await runtime.storage.put("state", {
        ...saved,
        turnRetry: {
          turnID: String(saved?.turnID), attempts: 3, afterMessageID: "a0",
          nextAttemptAt: Date.now() - 1, promptedAt: Date.now() - 1, reason: "Service unavailable",
        },
      })
      messages = [user("u0", "start"), user("u1", "do the work"), failed("a1", "Service unavailable")]
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      return { current: await state(instance), counters }
    })
    expect(result.current.phase).toBe("idle")
    expect(result.current.turnRetry).toBeUndefined()
    expect(result.current.turns?.[0]).toMatchObject({ state: "failed" })
  })
})

// Pair with scripts/smoke-turn-loss.sh. A cold image can recover the exact
// baseline without retaining any proof of a later in-flight request.
it.each(["acknowledged", "ambiguous"])("retains the %s dispatch across a lost turn and cold replay", async disposition => {
  const stub = await prepare("C1:lost-turn-" + disposition)
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  const messages: Message[] = [{ id: "before", type: "model-switched" }]
  const counters = { prompts: 0 }
  const request = () => new Request("https://conversation/message", {
    method: "POST", body: JSON.stringify({ text: "stage-one-loss", idempotencyKey: "lost" }),
  })
  const before = await runInDurableObject(stub, async (instance, runtime) => {
    const transport = fakeContainer({ beforePrompt: messages, afterPrompt: () => messages, counters })
    instance.transport = port => ({
      async fetch(input) {
        const response = await transport(port).fetch(input)
        if (disposition === "ambiguous" && input instanceof Request && input.url.endsWith("/prompt")) {
          throw new Error("lost reply after native acceptance")
        }
        return response
      },
    })
    const first = await instance.fetch(request())
    const { turn } = await first.json() as { turn: { id: string; state: string } }
    const saved = await runtime.storage.get<ConversationState>("state")
    return { status: first.status, turn, hold: saved?.budgetReservation, owner: runtime.id.toString() }
  })
  expect(before.status).toBe(disposition === "ambiguous" ? 502 : 200)
  expect(before.turn.state).toBe(disposition === "ambiguous" ? "unknown" : "running")
  expect(before.hold).toMatchObject({ dispatched: true })
  expect(counters.prompts).toBe(1)

  await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await expect(runInDurableObject(settings, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  const cold = env.CONVERSATION.getByName("C1:lost-turn-" + disposition)
  const observed = await runInDurableObject(cold, async (instance, runtime) => {
    let reads = 0
    const transport = fakeContainer({ beforePrompt: messages, afterPrompt: () => messages, counters })
    instance.transport = port => ({
      async fetch(input) {
        if (input instanceof Request && input.url.endsWith("/context")) reads++
        return transport(port).fetch(input)
      },
    })
    const replay = await instance.fetch(request())
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    const saved = await runtime.storage.get<ConversationState>("state")
    return { reads, replay: await replay.json(), hold: saved?.budgetReservation, retry: saved?.turnRetry, queue: saved?.queue }
  })
  expect(observed.replay).toMatchObject({
    replayed: true, turn: { id: before.turn.id, state: before.turn.state, accounting: { state: "held" } },
  })
  expect(observed.reads).toBeGreaterThan(0)
  expect(observed.hold).toEqual(before.hold)
  expect(observed.retry).toBeUndefined()
  expect(observed.queue ?? []).toEqual([])
  expect(counters.prompts).toBe(1)
  const query = new URLSearchParams({ conversationID: before.owner, reservationID: before.hold?.reservationID ?? "" })
  const ledger = await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/usage/cutover?" + query)
  expect(await ledger.json()).toMatchObject({ rows: [], holds: [{ reservationID: before.hold?.reservationID }] })
})
