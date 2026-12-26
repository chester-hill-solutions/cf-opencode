import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test"
import { Conversation } from "../src/conversation"
import { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
import worker from "../src/index"
import { ConversationStore, type ConversationState } from "../src/state"
import { runtimeCache } from "./helpers/runtime-cache"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { DEFAULT_AGENT } from "../src/vault"
import { conversationKey } from "../src/tenancy"
import { usageLogResponse } from "./helpers/usage-log"

const secret = "long-turn-synthetic-signing-secret"
const user = "ULONGTURN"
const teamID = "TLONGTURN"
const otherUser = "UOTHER"
const channel = `CLONG${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`
const thread = "1710000000.000148"
const key = conversationKey(DEFAULT_AGENT, `${channel}:${thread}`)

beforeEach(async () => {
  await seedTenantBinding(env, { teamID, channelID: channel, agent: DEFAULT_AGENT })
  const token = await issueTestTenantKey(env, tenantKeyScope(DEFAULT_AGENT.tenantID, DEFAULT_AGENT.agentID), undefined, "long turn fixture")
  api.authorization = "Bearer " + token
})
const operator = { authorization: "Bearer test-token" }
const api = { ...operator }
const slackToken = "xoxb-synthetic-long-turn"
const finalReply = "**Tool finished after approval**"

type RuntimeMessage = Record<string, unknown>

function signSlackInteraction(payload: Record<string, unknown>) {
  return (async () => {
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    const timestamp = String(Math.floor(Date.now() / 1000))
    const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    const mac = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(`v0:${timestamp}:${body}`))
    const signature = `v0=${Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, "0")).join("")}`
    return new Request("https://harness.test/slack/interactivity", { method: "POST", body,
      headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature } })
  })()
}

async function sendMention(eventID: string, text: string, ts = thread, actor = user) {
  const request = await signedSlackEvent({ type: "app_mention", channel, channel_type: "channel", ts,
    ...(ts === thread ? {} : { thread_ts: thread }), user: actor, text }, { secret, eventID, teamID })
  const ctx = createExecutionContext()
  const response = await worker.fetch(request,
    { ...env, OPERATOR_TOKEN: "test-token", SLACK_SIGNING_SECRET: secret, SLACK_ALLOWED_USERS: user + "," + otherUser }, ctx)
  await waitOnExecutionContext(ctx)
  expect(response.status).toBe(200)
}

async function deliverSlackEvent(eventID: string) {
  const mailbox = env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`)
  await runInDurableObject(mailbox, async (instance, state) => {
    const pendingKey = `slack-intake:pending:${eventID}`
    const firstDue = await state.storage.transaction(async txn => {
      const pending = await txn.get<{ nextAt: number; attempts: number }>(pendingKey)
      if (!pending || pending.attempts !== 0) return false
      await txn.put(pendingKey, { ...pending, nextAt: 0 })
      return true
    })
    if (firstDue) await instance.alarm()
  })
}

function readTurns() {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/turns`, { headers: api })
}

/** Redelivery from another author must leave exactly two distinct waiting turns. */
async function queueAnotherReply() {
  const thirdEventID = `Ev-long-other-${crypto.randomUUID()}`
  const thirdTs = "1710000000.000150"
  await sendMention(thirdEventID, "Another follow-up", thirdTs, otherUser)
  await deliverSlackEvent(thirdEventID)
  await vi.waitFor(async () => {
    expect(await (await readTurns()).json()).toMatchObject({ queueDepth: 2, settlementBlocked: true })
  })
  await sendMention(thirdEventID, "Another follow-up", thirdTs, otherUser)
  const queued = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) =>
    (await new ConversationStore(state.storage).get()).queue?.map(item => item.turnID))
  const [secondID, thirdID] = queued ?? []
  if (!secondID || !thirdID || secondID === thirdID) throw new Error("Expected two distinct queued turns")
  return { secondID, thirdID, thirdEventID, thirdTs }
}

function expectRetainedSources(state: ConversationState, queue: string[], expected: { id: string; source: object }[]) {
  expect(state.queue?.map(item => item.turnID)).toEqual(queue)
  for (const { id, source } of expected) {
    expect(state.turns?.find(turn => turn.id === id)).toHaveProperty("slackHistorySource", source)
  }
}

async function expectPrivateSources(turnID: string, eventTs: string) {
  const base = `https://harness.test/api/conversations/${encodeURIComponent(key)}`
  const denied = await SELF.fetch(base + "/debug", { headers: api })
  expect(denied.status).toBe(403)
  expect(await denied.json()).toMatchObject({ code: "operator_required" })
  for (const path of ["", "/debug", "/turns", "/turns/" + turnID]) {
    const response = await SELF.fetch(base + path, { headers: path === "/debug" ? operator : api })
    expect(response.status, path).toBe(200)
    const body = await response.text()
    if (path === "/debug") expect(JSON.parse(body)).toHaveProperty("turnObservation")
    expect(body, path).not.toContain("slackHistorySource")
    expect(body, path).not.toContain(eventTs)
  }
}

function loseFirstCommittedUsageAck(instance: object, evidence: { reports: number; committedReceipt?: unknown }) {
  type SettingsStub = { fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> }
  type SettingsNamespace = { getByName(name: string): SettingsStub }
  const holder = instance as { env: { SETTINGS: SettingsNamespace } }
  const originalEnv = holder.env
  const original = originalEnv.SETTINGS
  const wrapped: SettingsNamespace = {
    getByName(name) {
      const stub = original.getByName(name)
      if (name !== "tenant:default:agent:default") return stub
      return { async fetch(input, init) {
        const url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.toString() : input)
        if (url.pathname !== "/usage" || (input instanceof Request ? input.method : init?.method ?? "GET") !== "POST") {
          return stub.fetch(input, init)
        }
        evidence.reports++
        const response = await stub.fetch(input, init)
        if (evidence.reports === 1) {
          evidence.committedReceipt = await response.clone().json()
          return Response.json({ error: "synthetic lost usage acknowledgement" }, { status: 503 })
        }
        return response
      } }
    },
  }
  holder.env = Object.assign(Object.create(originalEnv), { SETTINGS: wrapped })
}

it("keeps long-turn activity, approval, queue and settlement distinct across reconnect", async () => {
  const originalNow = Date.now
  const globalSettings = env.SETTINGS.getByName("tenant:default:agent:default")
  const originalSettings = await (await globalSettings.fetch("https://settings/get")).json() as { streaming?: boolean }
  await globalSettings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: false }) })
  let conversation = env.CONVERSATION.getByName(key)
  let prompts = 0
  let toolActivityAt = Date.now()
  let nextToolActivityAt: number | undefined
  let permissionGranted = false
  let terminal = false
  let runtimeUnavailable = false
  let usageAcknowledged = false
  const slackPosts: Record<string, unknown>[] = []
  const slackUpdates: Record<string, unknown>[] = []
  const slackReactions: Record<string, unknown>[] = []
  const permissionReplies: Record<string, unknown>[] = []
  const replies: string[] = []
  const history: RuntimeMessage[] = []
  const transportCalls: string[] = []
  const usageReceipt: { reports: number; committedReceipt?: unknown } = { reports: 0 }
  async function observeTurn() {
    await runInDurableObject(conversation, async (instance, state) => {
      const current = await new ConversationStore(state.storage).get()
      const reservation = current.budgetReservation
      if (!reservation?.dispatched || !current.sessionID) throw new Error("expected active dispatched turn")
      const scheduler = Reflect.get(instance, "scheduler") as { schedule(kind: "turn:observe", at: number, payload: Record<string, unknown>): Promise<void> }
      await scheduler.schedule("turn:observe", Date.now(), { reservationID: reservation.reservationID,
        reservationDate: reservation.date, sessionID: current.sessionID, reason: "synthetic-turn-observation" })
      await driveConversationJobs(instance, state.storage, ["turn:observe"])
    })
  }

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const url = new URL(request.url)
    if (url.hostname === "slack.com") {
      if (url.pathname === "/api/conversations.history" || url.pathname === "/api/conversations.replies") {
        return Response.json({ ok: true, messages: [] })
      }
      if (url.pathname.endsWith("/conversations.members")) return Response.json({ ok: true, members: [user] })
      if (url.pathname.endsWith("/chat.postMessage")) {
        const body = await request.json<Record<string, unknown>>()
        const ts = `1710000000.${String(slackPosts.length + 1).padStart(6, "0")}`
        body.ts = ts
        slackPosts.push(body)
        return Response.json({ ok: true, ts })
      }
      if (url.pathname.endsWith("/chat.update")) {
        slackUpdates.push(await request.json<Record<string, unknown>>())
        return Response.json({ ok: true })
      }
      if (url.pathname.endsWith("/reactions.add")) {
        slackReactions.push(await request.json<Record<string, unknown>>())
        return Response.json({ ok: true })
      }
      if (url.pathname.endsWith("/chat.postEphemeral")) {
        return Response.json({ ok: true })
      }
      throw new Error(`unexpected Slack request ${url.pathname}`)
    }
    throw new Error(`unexpected external request ${url.href}`)
  })

  const json = (body: unknown, status = 200) => Response.json(body, { status })
  const longSession = "/api/session/ses_long_turn"
  const promptTurn = async () => {
      prompts++
      if (prompts === 1) {
        toolActivityAt = Date.now()
        history.push({ id: "u_long_turn", type: "user", content: [{ type: "text", text: "Run the long tool operation" }] })
        history.push({ id: "a_tool_wait", type: "assistant", finish: "tool-calls", content: [{ type: "tool", time: {
          created: toolActivityAt - 2, ran: toolActivityAt - 1,
        } }] })
      } else {
        history.push({ id: `u_long_turn_${prompts}`, type: "user", content: [{ type: "text", text: "Queued successor" }] })
        history.push({ id: `a_long_turn_${prompts}`, type: "assistant", content: [{ type: "text", text: `Completed turn ${prompts}` }],
          time: { created: Date.now() - 1, completed: Date.now() }, finish: "stop", cost: 0.2,
          tokens: { input: 20, output: 10 } })
        terminal = true
      }
      return json({ data: {} })
  }
  const readContext = () => {
      if (permissionGranted && !terminal) {
        history.push({ id: "a_long_turn_done", type: "assistant", content: [{ type: "text", text: finalReply }],
          time: { created: Date.now() - 1, completed: Date.now() }, finish: "stop", cost: 0.2,
          tokens: { input: 20, output: 10 } })
        terminal = true
      }
      if (prompts > 0 && !permissionGranted && !terminal) {
        toolActivityAt = nextToolActivityAt ?? Date.now()
        nextToolActivityAt = undefined
        history[1] = { id: "a_tool_wait", type: "assistant", finish: "tool-calls", content: [{ type: "tool", time: {
          created: toolActivityAt - 2, ran: toolActivityAt,
        } }] }
      }
      return json({ data: history })
  }
  const permissionList = () => json({ data: permissionGranted ? [] : [
    { id: "req_long_tool", action: "shell", resources: ["synthetic long operation"], sessionID: "ses_long_turn" },
  ] })
  const permissionReply = async (request: Request) => {
      permissionReplies.push(await request.json<Record<string, unknown>>())
      permissionGranted = true
      return new Response(null, { status: 204 })
  }
  const usageLog = (request: Request) => {
      const usage = history.filter(message => message.type === "assistant" && typeof message.cost === "number")
      const requestURL = new URL(request.url)
      return usageLogResponse(requestURL, "ses_long_turn", usage as never,
        { execution: terminal && usageAcknowledged ? "succeeded" : "running" })
  }
  const controlRoutes = new Map<string, () => Response>([
    ["/status", () => json({ initialized: true })],
    ["/configure", () => json({ ok: true })],
    ["/start", () => json(accountingPolicyStart)],
    ["/checkpoint", () => new Response(null, { status: 204 })],
  ])
  const runtimeRoutes = new Map<string, (request: Request) => Response | Promise<Response>>([
    ["/api/config", () => json(accountingPolicyConfig)],
    ["/api/session", () => json({ data: { id: "ses_long_turn" } })],
    [longSession, () => json({ data: { id: "ses_long_turn" } })],
    [`${longSession}/model`, () => new Response(null, { status: 204 })],
    [`${longSession}/prompt`, promptTurn],
    [`${longSession}/context`, readContext],
    [`${longSession}/permission`, permissionList],
    [`${longSession}/permission/req_long_tool`, () => json({ data: { id: "req_long_tool", sessionID: "ses_long_turn", action: "shell" } })],
    [`${longSession}/permission/req_long_tool/reply`, permissionReply],
    [`${longSession}/form`, () => json({ data: [] })],
    ["/api/experimental/session/ses_long_turn/log", usageLog],
    ["/api/event", () => new Response("")],
  ])
  const container = (port: number) => ({ async fetch(input: Request | string | URL, init?: RequestInit) {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    transportCalls.push(`${port} ${request.method} ${url.pathname}`)
    if (port === 4001) return controlRoutes.get(url.pathname)?.() ?? json({ error: `unexpected control request ${url.pathname}` }, 404)
    if (runtimeUnavailable) return json({ error: "synthetic runtime outage" }, 503)
    const route = runtimeRoutes.get(url.pathname)
    return route ? route(request) : json({ error: `unexpected runtime request ${url.pathname}` }, 404)
  } })

  Object.defineProperty(Conversation.prototype, "transport", { configurable: true, writable: true, value: container })
  const connectRuntime = () => runInDurableObject(conversation, async (instance) => {
    instance.transport = container
    Object.assign(Reflect.get(instance, "env"), { SLACK_SIGNING_SECRET: secret, SLACK_ALLOWED_USERS: user + "," + otherUser,
      SLACK_BOT_TOKEN: slackToken, SLACK_BOT_USER_ID: "UBOT" })
    const adapter = Reflect.get(instance, "slackAdapter") as ConversationSlackAdapter
    adapter.postChunked = async (_target, text) => { replies.push(text) }
    runtimeCache(instance).markVerified(container(4000), "long-turn-recovery", true)
    loseFirstCommittedUsageAck(instance, usageReceipt)
  })
  async function interrupt() {
    await expect(runInDurableObject(conversation, (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
    conversation = env.CONVERSATION.getByName(key)
    await connectRuntime()
  }
  try {
    await connectRuntime()
    const firstEventID = `Ev-long-first-${crypto.randomUUID()}`
    await sendMention(firstEventID, "Run the long tool operation")
    await deliverSlackEvent(firstEventID)
    await vi.waitFor(async () => {
      expect(prompts).toBe(1)
      const turnsResponse = await readTurns()
      const current = await turnsResponse.json<{
        phase: string; queueDepth: number; turns: Array<{ id: string; state: string; attention?: string; lastProgress?: { kind: string } }>
      }>()
      expect(current.phase, JSON.stringify({ status: turnsResponse.status, current })).toBe("running")
      expect(current.queueDepth).toBe(0)
    }, { timeout: 10_000 })

    const firstStatus = await readTurns()
    const running = await firstStatus.json<{ activeTurnID: string; turns: Array<{ id: string; state: string; accounting: { state: string } }> }>()
    const turnID = running.activeTurnID
    expect(turnID).toBeTruthy()
    expect(running.turns).toContainEqual(expect.objectContaining({ id: turnID, state: "running", accounting: { state: "held" } }))

    await observeTurn()
    const activityBeforeTimeout = await runInDurableObject(conversation, async (_instance, state) => {
      const current = await new ConversationStore(state.storage).get()
      const active = current.turns?.find(turn => turn.id === turnID)
      expect(active?.lastToolActivityAt, JSON.stringify({ active, phase: current.phase, turnID, turnBaseline: current.turnBaseline, toolActivityAt, history, transportCalls })).toBe(toolActivityAt)
      return active?.lastToolActivityAt
    })
    expect(activityBeforeTimeout).toBe(toolActivityAt)

    // Move beyond TURN_TIMEOUT_MS while the already-running tool reports new activity.
    vi.setSystemTime(new Date(originalNow() + 29 * 60_000))
    await observeTurn()
    const refreshedActivity = await runInDurableObject(conversation, async (_instance, state) => {
      const current = await new ConversationStore(state.storage).get()
      return current.turns?.find(turn => turn.id === turnID)?.lastToolActivityAt
    })
    expect(refreshedActivity).toBe(toolActivityAt)

    vi.setSystemTime(new Date(originalNow() + 31 * 60_000))
    nextToolActivityAt = Date.now() - 1_000
    toolActivityAt = nextToolActivityAt
    history[1] = { id: "a_tool_wait", type: "assistant", finish: "tool-calls", content: [{ type: "tool", time: {
      created: toolActivityAt - 2, ran: toolActivityAt,
    } }] }
    await observeTurn()
    await vi.waitFor(async () => {
      const status = await (await readTurns()).json<{
        phase: string; activeTurnID: string; settlementBlocked: boolean; attention: string | null; lastProgress: { kind: string; observedAt: number | null }
      }>()
      expect(status.activeTurnID).toBe(turnID)
      expect(status.phase).toBe("running")
      expect(status.settlementBlocked).toBe(false)
      expect(status.attention).toBe("approval")
      expect(status.lastProgress).toMatchObject({ kind: "tool_observed", observedAt: toolActivityAt })
    }, { timeout: 5_000 })
    const observationRead = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}`, { headers: api })
    expect(await observationRead.json()).toMatchObject({
      phase: "running",
      turnObservation: { policy: "observe_and_alert", overdue: true, executionDeadlineEnforced: false, settlement: "active" },
    })

    const secondEventID = `Ev-long-successor-${crypto.randomUUID()}`
    const secondTs = "1710000000.000149"
    await sendMention(secondEventID, "Queue a successor behind the tool", secondTs)
    await deliverSlackEvent(secondEventID)
    await vi.waitFor(async () => {
      const turns = await (await readTurns()).json<{
        queueDepth: number; turns: Array<{ id: string; state: string; queuePosition: number | null }>
      }>()
      expect(turns.queueDepth).toBe(1)
      expect(turns.turns).toContainEqual(expect.objectContaining({ state: "queued", queuePosition: 1 }))
    }, { timeout: 5_000 })

    const approvalBeforeOutage = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/questions`, { headers: api })
    expect(approvalBeforeOutage.status).toBe(200)
    expect(await approvalBeforeOutage.json()).toMatchObject({ questions: [expect.objectContaining({ id: "req_long_tool", turnID })] })

    runtimeUnavailable = true
    const unavailableQuestions = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/questions`, { headers: api })
    expect(unavailableQuestions.status).toBe(503)
    expect(await (await readTurns()).json()).toMatchObject({ queueDepth: 1, attention: "approval" })
    runtimeUnavailable = false

    const card = slackPosts.find(post => Array.isArray(post.blocks) && JSON.stringify(post.blocks).includes("oc_perm_once"))
    expect(card).toBeDefined()
    const action = ((card?.blocks as Array<{ elements?: Array<Record<string, unknown>> }>).flatMap(block => block.elements ?? [])
      .find(element => element.action_id === "oc_perm_once"))
    expect(action).toBeDefined()
    const button = JSON.parse(String(action?.value)) as { key: string; requestID: string; channel: string }

    // Kill the owner while a tool is blocked and a second turn waits behind it.
    const originalHold = await runInDurableObject(conversation, async (_instance, state) =>
      (await new ConversationStore(state.storage).get()).budgetReservation)
    expect(originalHold?.dispatched).toBe(true)
    await interrupt()
    const restored = await runInDurableObject(conversation, (_instance, state) => new ConversationStore(state.storage).get())
    expect(restored.budgetReservation).toEqual(originalHold)
    expect(restored.queue).toHaveLength(1)
    expect(prompts).toBe(1)
    expect(permissionReplies).toHaveLength(0)
    // A new authenticated client request after the outage recovers the same pending approval.
    const questions = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/questions`, { headers: api })
    expect(questions.status).toBe(200)
    expect(await questions.json()).toMatchObject({ questions: [expect.objectContaining({ id: "req_long_tool", turnID })] })

    const cardBlocks = card?.blocks as Array<Record<string, unknown>>
    const callbackContext = createExecutionContext()
    const callback = await worker.fetch(await signSlackInteraction({ type: "block_actions", team: { id: teamID },
      user: { id: user }, channel: { id: channel }, message: { ts: card?.ts, text: String(card?.text ?? "Approval needed"), blocks: cardBlocks },
      actions: [{ action_id: "oc_perm_once", text: { type: "plain_text", text: "Approve once" }, value: JSON.stringify(button) }] }),
      { ...env, OPERATOR_TOKEN: "test-token", SLACK_SIGNING_SECRET: secret, SLACK_BOT_TOKEN: slackToken }, callbackContext)
    expect(callback.status).toBe(200)
    await waitOnExecutionContext(callbackContext)
    expect(slackUpdates).toHaveLength(1)
    expect(JSON.stringify(slackUpdates[0])).not.toContain("oc_perm_once")
    expect(permissionReplies).toEqual([{ decision: "once" }])

    // The model returns a terminal answer but the durable usage log omits execution success.
    await observeTurn()
    await vi.waitFor(async () => {
      const status = await (await readTurns()).json<{
        phase: string; queueDepth: number; settlementBlocked: boolean; turns: Array<{ id: string; state: string; accounting: { state: string } }>
      }>()
      expect(status.phase).toBe("settling")
      expect(status.queueDepth).toBe(1)
      expect(status.settlementBlocked).toBe(true)
      expect(status.turns).toContainEqual(expect.objectContaining({ id: turnID, state: "completed", accounting: { state: "held" } }))
    }, { timeout: 5_000 })
    expect(usageReceipt.reports).toBe(1)
    expect(usageReceipt.committedReceipt).toMatchObject({ ok: true })
    const settings = env.SETTINGS.getByName("tenant:default:agent:default")
    const conversationID = await runInDurableObject(conversation, async (_instance, state) => state.id.toString())
    const reservationID = await runInDurableObject(conversation, async (_instance, state) =>
      (await new ConversationStore(state.storage).get()).budgetReservation?.reservationID)
    expect(reservationID).toBeTruthy()
    const firstTurnLedger = await runInDurableObject(settings, async (_instance, runtime) => {
      const sources = await runtime.storage.list<Record<string, unknown>>({ prefix: "usage-source:" })
      const retirementKey = `reservation-retired:${JSON.stringify([conversationID, reservationID])}`
      return { sources: [...sources].filter(([sourceKey]) => {
        const identity = JSON.parse(sourceKey.slice("usage-source:".length)) as string[]
        return identity[0] === conversationID
      }),
        retirement: await runtime.storage.get<Record<string, unknown>>(retirementKey) }
    })
    expect(firstTurnLedger.sources).toHaveLength(1)
    expect(firstTurnLedger.retirement).toBeUndefined()

    const { secondID, thirdID, thirdEventID, thirdTs } = await queueAnotherReply()
    const rootSource = { key, teamID, user, channel, eventID: firstEventID, ts: thread, isDm: false }
    const secondSource = { ...rootSource, eventID: secondEventID, ts: secondTs, threadTs: thread }
    const thirdSource = { ...secondSource, user: otherUser, eventID: thirdEventID, ts: thirdTs }
    const successors = [{ id: secondID, source: secondSource }, { id: thirdID, source: thirdSource }]

    // Interrupt again after the ledger committed but before its acknowledgement.
    await interrupt()
    const restarted = await runInDurableObject(conversation, (_instance, state) => new ConversationStore(state.storage).get())
    expectRetainedSources(restarted, [secondID, thirdID], [{ id: turnID, source: rootSource }, ...successors])
    await expectPrivateSources(thirdID, thirdTs)
    expect(prompts).toBe(1)
    expect(permissionReplies).toHaveLength(1)
    runtimeUnavailable = true
    const outageQuestions = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/questions`, { headers: api })
    expect(outageQuestions.status).toBe(503)
    const outageTurns = await readTurns()
    expect(await outageTurns.json()).toMatchObject({ queueDepth: 2, settlementBlocked: true, attention: "settlement" })
    runtimeUnavailable = false
    usageAcknowledged = true
    await observeTurn()
    const settledFirst = await (await readTurns()).json<{
      phase: string; queueDepth: number; settlementBlocked: boolean; turns: Array<{ id: string; state: string; accounting: { state: string } }>
    }>()
    expect(settledFirst).toMatchObject({ phase: "idle", queueDepth: 2, settlementBlocked: false })
    expect(settledFirst.turns).toContainEqual(expect.objectContaining({ id: turnID,
      state: "completed", accounting: { state: "settled" } }))
    const retiredLedger = await runInDurableObject(settings, async (_instance, runtime) => {
      const sources = await runtime.storage.list<Record<string, unknown>>({ prefix: "usage-source:" })
      const retirementKey = `reservation-retired:${JSON.stringify([conversationID, reservationID])}`
      return { sources: [...sources].filter(([sourceKey]) => {
        const identity = JSON.parse(sourceKey.slice("usage-source:".length)) as string[]
        return identity[0] === conversationID
      }),
        retirement: await runtime.storage.get<Record<string, unknown>>(retirementKey) }
    })
    expect(retiredLedger.sources).toHaveLength(1)
    expect(retiredLedger.retirement).toMatchObject({ reason: "released", released: true })
    await runInDurableObject(conversation, async (instance, state) => driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true }))
    await vi.waitFor(async () => {
      const status = await (await readTurns()).json<{
        phase: string; queueDepth: number; turns: Array<{ id: string; state: string }>
      }>()
      expect(status.phase).toBe("running")
      expect(status.queueDepth).toBe(1)
      expect(status.turns.filter(turn => turn.state === "completed")).toHaveLength(1)
    }, { timeout: 5_000 })
    const promoted = await runInDurableObject(conversation, (_instance, state) => new ConversationStore(state.storage).get())
    expect(promoted.turnID).toBe(secondID)
    expectRetainedSources(promoted, [thirdID], successors)
    expect(prompts).toBe(2)
    expect(permissionReplies).toHaveLength(1)
    const finalPosts = slackPosts.filter(post => post.markdown_text === finalReply)
    expect(finalPosts).toHaveLength(1)
    expect(finalPosts[0]).toMatchObject({ channel, thread_ts: thread, link_names: false, unfurl_links: false, unfurl_media: false })
    expect(finalPosts[0]).not.toHaveProperty("text")
    expect(finalPosts[0]).not.toHaveProperty("blocks")
    expect(usageReceipt.reports).toBe(2)
  } finally {
    vi.setSystemTime(originalNow())
    await globalSettings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: originalSettings.streaming }) })
  }
}, 45_000)

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
