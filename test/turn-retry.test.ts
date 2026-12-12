import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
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
  type: "user" | "assistant"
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
  if (url.pathname === "/api/session") return json({ data: { id: "ses_retry" } })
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
}) {
  let prompted = false
  const runtime = { ...options, prompt: () => { prompted = true } }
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
  const settings = env.SETTINGS.getByName("global")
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
