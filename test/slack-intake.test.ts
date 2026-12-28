import { beforeEach, describe, expect, it, vi } from "vitest"
import { createExecutionContext, env as bindings, evictDurableObject, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test"
import worker from "../src/index"
import type { Conversation, SlackEventRequest } from "../src/conversation"
import type { Env } from "../src/env"
import { ConversationStore } from "../src/state"
import { drainSlackIntake, handleSlackIntake, slackIntakeStub } from "../src/slack-intake"
import { clearAlarm } from "./helpers/alarms"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

import { conversationKey } from "../src/tenancy"

const SECRET = "slack-intake-test-secret"
const CHANNEL = "CINTAKE"
const EVENT_TS = "1710000000.000001"
const mention = { type: "app_mention", channel: CHANNEL, ts: EVENT_TS, user: "UOPERATOR", text: "Synthetic intake request" }
const API = { authorization: "Bearer test-token" }

const INTAKE_AGENT = { tenantID: "slackintake", agentID: "slackintake" }
beforeEach(async () => {
  await seedTenantBinding(bindings, { teamID: "TINTAKE", channelID: CHANNEL, agent: INTAKE_AGENT })
  const token = await issueTestTenantKey(bindings, tenantKeyScope(INTAKE_AGENT.tenantID, INTAKE_AGENT.agentID), undefined, "slack intake fixture")
  API.authorization = "Bearer " + token
})

function signedEvent(event: Record<string, unknown> = mention, secret = SECRET, eventID = "Ev-synthetic-intake") {
  return signedSlackEvent(event, { secret, eventID, teamID: "TINTAKE", origin: "https://intake.test" })
}

function workerContext() {
  const pending: Promise<unknown>[] = []
  return {
    context: { waitUntil: (job: Promise<unknown>) => { pending.push(job) } } as ExecutionContext,
    drain: () => Promise.allSettled(pending),
  }
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

function offlineFixture() {
  const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }))
  const namespace = { getByName: () => ({ fetch }) }
  const env = { SLACK_SIGNING_SECRET: SECRET, CONVERSATION: namespace, SETTINGS: namespace,
    TENANCY: { prepare: () => ({ bind: () => ({ first: async () => ({ tenant_id: "default", agent_id: "default" }) }) }) } } as unknown as Env
  return { env, fetch, ...workerContext() }
}

interface IntakeDelivery {
  eventID: string
  state: "pending" | "delivered" | "failed" | "unconfirmed"
  attempts: number
  reason?: string
}

interface PendingIntake {
  attempts: number
  nextAt: number
}

function mailbox(key: string) {
  return slackIntakeStub(bindings as unknown as Env, key)
}

function statusRequest(key: string) {
  return `https://harness.test/api/conversations/${encodeURIComponent(key)}/slack-intake`
}

async function status(key: string, headers: Record<string, string> = API): Promise<IntakeDelivery[]> {
  const response = await SELF.fetch(statusRequest(key), { headers })
  expect(response.status).toBe(200)
  return (await response.json<{ deliveries: IntakeDelivery[] }>()).deliveries
}

async function runMailboxAlarm(key: string, eventID: string) {
  await runInDurableObject(mailbox(key), async (instance, runtime) => {
    const pendingKey = "slack-intake:pending:" + eventID
    const row = await runtime.storage.get<PendingIntake>(pendingKey)
    if (row) await runtime.storage.put(pendingKey, { ...row, nextAt: 0 })
    await instance.alarm()
  })
}

interface IntakeTarget {
  onEvent(input: SlackEventRequest): Promise<Response>
  slack(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
}

function targetAdapter(instance: Conversation): IntakeTarget {
  return Reflect.get(instance, "slackAdapter")
}

async function readyBusyConversation(key: string, rejectFirst: number, acceptBeforeRefusal = false, onDispatch?: () => void) {
  return runInDurableObject(bindings.CONVERSATION.getByName(key), async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await store.patch({ phase: "running", sessionID: "ses_existing", runStartedAt: Date.now() })
    const adapter = targetAdapter(instance)
    const original = adapter.onEvent.bind(adapter)
    let first = true
    adapter.onEvent = async (dispatch) => {
      onDispatch?.()
      if (!first) return original(dispatch)
      first = false
      if (acceptBeforeRefusal) await original(dispatch)
      return Response.json({ error: "synthetic private diagnostic" }, { status: rejectFirst })
    }
    adapter.slack = async () => ({ ok: true, messages: [] })
  })
}

async function expectOneQueuedTurn(key: string) {
  await runInDurableObject(bindings.CONVERSATION.getByName(key), async (_instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    expect(state.queue).toHaveLength(1)
    expect(state.queue?.[0]).toMatchObject({ source: "slack", text: expect.stringContaining(mention.text) })
    expect(state.turns).toMatchObject([{ id: state.queue?.[0]?.turnID, state: "queued" }])
  })
}

async function attemptFirstDelivery(key: string, eventID: string) {
  const initial = await status(key)
  expect(initial).toMatchObject([{ eventID, state: "pending" }])
  if (initial[0]?.attempts === 0) await runMailboxAlarm(key, eventID)
  await vi.waitFor(() => runInDurableObject(mailbox(key), async (_instance, runtime) => {
    const pendingKey = "slack-intake:pending:" + eventID
    await runtime.storage.transaction(async txn => {
      const pending = await txn.get<PendingIntake>(pendingKey)
      expect(pending).toMatchObject({ attempts: 1 })
      // The claimed attempt carries a longer watchdog until the failed dispatch has settled.
      expect(pending?.nextAt).toBeLessThan(Date.now() + 5_000)
      // Keep the automatic retry out of the eviction and replay window.
      // runMailboxAlarm advances this same row when the test is ready.
      const nextAt = Date.now() + 60_000
      await txn.put(pendingKey, { ...pending, nextAt })
      await txn.setAlarm(nextAt)
    })
  }))
}

/** Answer the receipt reaction locally; the acknowledgement is a waitUntil task, not the request. */
function stubSlackReceipts() {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname !== "slack.com") throw new Error(`unexpected external request ${url.href}`)
    return Response.json({ ok: true })
  })
}

async function sendToWorker(event: Record<string, unknown>, eventID: string, retry = false) {
  const request = await signedSlackEvent(event, { eventID, teamID: "TINTAKE" })
  if (retry) request.headers.set("x-slack-retry-num", "1")
  stubSlackReceipts()
  try {
    // Own the context so the background receipt acknowledgement is drained before returning.
    const context = createExecutionContext()
    const response = await worker.fetch(request, bindings as unknown as Env, context)
    await response.text()
    await waitOnExecutionContext(context)
    return response.status
  } finally {
    vi.unstubAllGlobals()
  }
}

/** Drop the synthetic busy conversation's queued admission retry so no job runs after the test. */
function settleConversation(key: string) {
  return clearAlarm(bindings.CONVERSATION.getByName(key), {
    beforeClear: instance => (Reflect.get(instance, "scheduler") as { reset(): Promise<void> }).reset(),
  })
}

describe("signed Slack intake", () => {
  it("checks bytes before parsing and deduplicates normalized events across field order changes", async () => {
    const key = "CNORMAL:1"
    await runInDurableObject(mailbox(key), async (_, { storage }) => {
      const post = (body: string) => handleSlackIntake(new Request("https://settings/slack/intake", {
        method: "POST", body,
      }), storage)
      expect((await post("😀".repeat(24 * 1024) + "{")).status).toBe(413)
      const event = { ts: "1", channel: "CNORMAL", type: "message", text: "hello" }
      const dispatch = { eventID: "E1", event }
      expect((await post(JSON.stringify({ key, dispatch }).padEnd(96 * 1024))).status).toBe(202)
      const replay = { ...dispatch, event: { text: "hello", type: "message", channel: "CNORMAL", ts: "1", extra: true } }
      expect((await post(JSON.stringify({ key, dispatch: replay }))).status).toBe(202)
      expect(await storage.get("slack-intake:sequence")).toBe(1)
      await storage.deleteAlarm()
    })
  })

  it("preserves escaped UTF-16 units in the receipt and ignores deeply nested extra fields", async () => {
    const key = "CUTF:1"
    await runInDurableObject(mailbox(key), async (_, { storage }) => {
      const text = "\ud800\\ud800\u{f0000}"
      const event = { type: "message", channel: "CUTF", ts: "1", text }
      const dispatch = { eventID: "E2", event }
      const extra = "[".repeat(500) + "0" + "]".repeat(500)
      const body = `{"key":"${key}","dispatch":${JSON.stringify(dispatch)},"extra":${extra}}`
      const response = await handleSlackIntake(new Request("https://settings/slack/intake", {
        method: "POST", body,
      }), storage)
      expect(response.status).toBe(202)
      expect(await storage.get("slack-intake:pending:E2")).toMatchObject({ input: { key, dispatch } })
      await storage.deleteAlarm()
    })
  })

  it("reacts after durable acceptance without waiting for Slack or the runtime", async () => {
    const thread = `${CHANNEL}:${EVENT_TS}`
    const persisted = deferredResponse()
    const reaction = deferredResponse()
    const namespace = { getByName: () => ({ fetch: (url: string) => url === "https://settings/slack/intake"
      ? persisted.promise
      : url.includes("/agent-access/team/slack-check")
        ? Promise.resolve(Response.json({ policy: null }))
        : Promise.resolve(new Response(null, { status: 204 })) }) }
    const env = { SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: "synthetic", SETTINGS: namespace,
      TENANCY: { prepare: () => ({ bind: () => ({ first: async () => ({ tenant_id: "default", agent_id: "default" }) }) }) } } as unknown as Env
    const f = workerContext()
    const request = await signedEvent()
    const react = vi.fn((_url: string, _init: RequestInit) => reaction.promise)
    vi.stubGlobal("fetch", react)
    try {
      const ingress = worker.fetch(request, env, f.context)
      expect(react).not.toHaveBeenCalled()
      persisted.resolve(Response.json({ key: thread }, { status: 202 }))
      expect((await ingress).status).toBe(200)
      expect(react).toHaveBeenCalledOnce()
      expect(react.mock.calls[0]?.[0]).toBe("https://slack.com/api/reactions.add")
      expect(JSON.parse(String(react.mock.calls[0]?.[1].body))).toEqual({ channel: CHANNEL, timestamp: EVENT_TS, name: "eyes" })
    } finally {
      reaction.resolve(Response.json({ ok: false, error: "already_reacted" }))
      await f.drain()
      vi.unstubAllGlobals()
    }
  })

  it("returns a retryable failure when the durable receipt cannot be written", async () => {
    const f = offlineFixture()
    const response = await worker.fetch(await signedEvent(), f.env, f.context)
    await f.drain()
    expect(response.status).toBe(503)
    expect(f.fetch).toHaveBeenCalled()
  })

  it("checks the signature and filters ignored events before contacting durable intake", async () => {
    const f = offlineFixture()
    const invalid = await worker.fetch(await signedEvent(mention, "wrong-secret"), f.env, f.context)
    const ignored = await worker.fetch(await signedEvent({ ...mention, bot_id: "BBOT" }), f.env, f.context)
    await f.drain()
    expect(invalid.status).toBe(401)
    expect(ignored.status).toBe(200)
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it("rehydrates a transient dispatch failure and admits one turn despite Slack redelivery", async () => {
    const key = conversationKey(INTAKE_AGENT, CHANNEL + ":" + EVENT_TS)
    const eventID = "Ev-retry"
    await readyBusyConversation(key, 503)
    expect(await sendToWorker(mention, eventID)).toBe(200)
    expect(await sendToWorker(mention, eventID, true)).toBe(200)
    expect(await sendToWorker({ ...mention, text: "Different content under the same event ID" }, eventID)).toBe(409)
    expect(await SELF.fetch(statusRequest(key))).toHaveProperty("status", 401)
    await attemptFirstDelivery(key, eventID)

    await evictDurableObject(mailbox(key))
    expect(await status(key)).toMatchObject([{ eventID, state: "pending", attempts: 1 }])
    await runMailboxAlarm(key, eventID)
    const delivered = await status(key)
    expect(delivered).toMatchObject([{ eventID, state: "delivered", attempts: 2 }])
    expect(await sendToWorker(mention, eventID, true)).toBe(200)
    await runMailboxAlarm(key, eventID)
    expect(await status(key)).toEqual(delivered)

    await expectOneQueuedTurn(key)
    await settleConversation(key)
  })

  it("preserves one turn and records uncertainty when the dispatch acknowledgement is lost", async () => {
    const event = { ...mention, ts: "1710000000.000003" }
    const key = conversationKey(INTAKE_AGENT, CHANNEL + ":" + event.ts)
    const eventID = "Ev-ack-lost"
    await readyBusyConversation(key, 503, true)
    expect(await sendToWorker(event, eventID)).toBe(200)
    await attemptFirstDelivery(key, eventID)
    await expectOneQueuedTurn(key)
    await evictDurableObject(mailbox(key))
    expect(await sendToWorker(event, eventID, true)).toBe(200)
    await runMailboxAlarm(key, eventID)
    expect(await status(key)).toMatchObject([{
      eventID, state: "unconfirmed", attempts: 2, reason: "dispatch-outcome-unknown",
    }])
    await expectOneQueuedTurn(key)
    await settleConversation(key)
  })

  it("keeps a terminal dispatch failure visible after eviction and redelivery", async () => {
    const event = { ...mention, ts: "1710000000.000002" }
    const key = conversationKey(INTAKE_AGENT, CHANNEL + ":" + event.ts)
    const eventID = "Ev-terminal"
    const dispatched = vi.fn()
    await readyBusyConversation(key, 422, false, dispatched)
    expect(await sendToWorker(event, eventID)).toBe(200)
    const terminal = { eventID, state: "failed", attempts: 1, reason: "dispatch-http-422" }
    const received = () => runInDurableObject(mailbox(key), async (_, { storage }) => {
      const row = await storage.get("slack-intake:receipt:" + eventID)
      if (row === undefined) return false
      expect(row).toMatchObject({ key, ...terminal })
      expect(JSON.stringify(row)).not.toContain("synthetic private diagnostic")
      expect(await storage.get("slack-intake:pending:" + eventID)).toBeUndefined()
      return true
    })
    // Only a missing receipt may retry. The first authenticated read must agree within the same deadline.
    async function visible() {
      if (!await received()) return false
      const first = await status(key)
      expect(first).toMatchObject([terminal])
      expect(JSON.stringify(first)).not.toContain("synthetic private diagnostic")
      return true
    }
    let observing: Promise<boolean> | undefined
    try {
      await vi.waitUntil(() => (observing = visible()))
    } catch (error) {
      // A timeout can leave a storage or HTTP read in flight. Drain it without accepting a late result.
      await Promise.allSettled([observing])
      throw error
    }
    expect(dispatched).toHaveBeenCalledTimes(1)
    const failed = await status(key)
    expect(failed).toMatchObject([terminal])
    expect(JSON.stringify(failed)).not.toContain("synthetic private diagnostic")

    await evictDurableObject(mailbox(key))
    expect(await sendToWorker(event, eventID, true)).toBe(200)
    await runMailboxAlarm(key, eventID)
    expect(await status(key)).toEqual(failed)
    expect(await received()).toBe(true)
    expect(dispatched).toHaveBeenCalledTimes(1)
    await settleConversation(key)
  })

  it("keeps the frozen receipt and blocks dispatch when the Slack channel moves to another tenant", async () => {
    const event = { ...mention, ts: "1710000000.000004" }
    const eventID = "Ev-tenant-moved"
    const thread = CHANNEL + ":" + event.ts
    const originalKey = "tenant:original:agent:agent-a:" + thread
    const newKey = "tenant:replacement:agent:agent-b:" + thread
    const originalAuth = { authorization: "Bearer " + await issueTestTenantKey(bindings, tenantKeyScope("original", "agent-a"), undefined, "slack intake moved") }
    const replacementAuth = { authorization: "Bearer " + await issueTestTenantKey(bindings, tenantKeyScope("replacement", "agent-b"), undefined, "slack intake replacement") }
    let binding = { tenant_id: "original", agent_id: "agent-a" }
    const conversation = vi.fn(() => ({ fetch: async () => Response.json({ ok: true }) }))
    const env = {
      SLACK_SIGNING_SECRET: SECRET,
      SETTINGS: bindings.SETTINGS,
      CONVERSATION: { getByName: conversation },
      TENANCY: { prepare: () => ({ bind: () => ({ first: async () => binding }) }) },
    } as unknown as Env

    // Drive the production alarm handler only after changing the binding.
    await runInDurableObject(mailbox(thread), (instance) => { instance.alarm = async () => {} })
    const { context, drain } = workerContext()
    const request = await signedEvent(event, SECRET, eventID)
    const replay = request.clone()
    replay.headers.set("x-slack-retry-num", "1")
    expect((await worker.fetch(request, env, context)).status).toBe(200)
    await drain()
    expect(await status(originalKey, originalAuth)).toMatchObject([{ eventID, state: "pending", attempts: 0 }])

    binding = { tenant_id: "replacement", agent_id: "agent-b" }
    await runInDurableObject(mailbox(thread), async (_instance, runtime) => {
      await drainSlackIntake(runtime.storage, env)
    })
    const failure = await status(originalKey, originalAuth)
    expect(failure).toMatchObject([{ eventID, attempts: 1, state: "failed", reason: "authorization-changed" }])
    expect((await worker.fetch(replay, env, context)).status).toBe(200)
    await drain()
    expect(await status(originalKey, originalAuth)).toEqual(failure)
    expect(await status(newKey, replacementAuth)).toEqual([])
    expect(conversation).not.toHaveBeenCalled()
  })
})
