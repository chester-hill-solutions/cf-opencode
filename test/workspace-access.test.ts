import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import worker from "../src/index"
import type { Env } from "../src/env"
import { WORKSPACE_ACCESS_ACTION } from "../src/workspace-access"
import { workspaceStatusToken } from "../src/agent-tool-token"
import type { Conversation } from "../src/conversation"
import type { ConversationWorkspaceAccess } from "../src/conversation/workspace-access"
import type { ConversationTurnExecution } from "../src/conversation/turn-execution"
import type { MessageInfo } from "../src/messages"
import { ConversationStore } from "../src/state"
import { accountVault, agentVaultWorkspace } from "../src/vault"
import { conversationKey, type AgentRef } from "../src/tenancy"
import { workspaceCredentialOwner, workspaceCredentialStub } from "../src/workspace-credential-vault"
import { runAlarmToRest } from "./helpers/alarms"
import { driveConversationJobs, startConversationJobs, waitForConversationJobs } from "./helpers/conversation-jobs"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

const WORKSPACE = "outreach-team"
const WORKSPACE_LINK = "https://metrics.example.test/workspaces/outreach-team/projects/december"
const STATUS_URL = "https://metrics.example.test/workspaces/outreach-team/status"
const SESSION = "ses_workspace_status"
const CONTROL = "synthetic-local-control-token"
const API_KEY = "fixture_api_key_not_a_real_credential"
const BAD_KEY = "fixture_api_key_insufficient_scope"
const CHANNEL = "CWORKSPACE"
const THREAD = "1760000000.000001"
const USER = "UREQUESTER"
const TEAM = "TWORKSPACE"
const ORIGIN = "https://harness.test"
const AGENT: AgentRef = { tenantID: "tenant-a", agentID: "agent-a" }
const OTHER_TEAM = "TOTHER"
const OTHER_AGENT: AgentRef = { tenantID: "other", agentID: "other" }
const agentForTeam = (team: string) => team === OTHER_TEAM ? OTHER_AGENT : AGENT
const conversationFor = (thread: string, agent: AgentRef = AGENT) => conversationKey(agent, `${CHANNEL}:${thread}`)

beforeEach(async () => {
  await seedTenantBinding(env, { teamID: TEAM, channelID: CHANNEL, agent: AGENT })
  await seedTenantBinding(env, { teamID: OTHER_TEAM, channelID: CHANNEL, agent: OTHER_AGENT })
})
interface SlackMessage { channel: string; thread_ts?: string; user?: string; text?: string; markdown_text?: string; blocks?: Array<{ elements?: Array<{ action_id?: string; value: string }> }> }

function serviceFixture(beforeCheck: (key: string) => Promise<void> = async () => {}) {
  const posted: SlackMessage[] = []
  const ephemeral: SlackMessage[] = []
  const checks: string[] = []
  const denied = new Set([BAD_KEY])
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.origin === "https://slack.com") {
      if (url.pathname === "/api/reactions.add") return Response.json({ ok: true })
      if (url.pathname.endsWith("/conversations.replies")) return Response.json({ ok: true, messages: [] })
      const messages = url.pathname === "/api/chat.postEphemeral" ? ephemeral : posted
      messages.push(JSON.parse(String(init?.body)) as SlackMessage)
      return Response.json({ ok: true, ts: "1760000001.000001" })
    }
    expect(url.href).toBe(STATUS_URL)
    expect(init).toMatchObject({ method: "GET", redirect: "manual" })
    const key = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? ""
    checks.push(key)
    await beforeCheck(key)
    if (denied.has(key)) return Response.json({ error: key }, { status: 403 })
    expect(key).toBe(API_KEY)
    return Response.json({ project: "December outreach", status: "on track", echo: key })
  })
  return { posted, ephemeral, checks, denied }
}

async function workerFetch(request: Request) {
  const pending: Promise<unknown>[] = []
  const context = { waitUntil: (task: Promise<unknown>) => { pending.push(task) } } as ExecutionContext
  const response = await worker.fetch(request, env as Env, context)
  await Promise.all(pending)
  return new Response(response.body ? await response.arrayBuffer() : null, response)
}

async function sendSlack(eventID: string, { ts, thread, text, type, user = USER, team = TEAM }: {
  ts: string; thread: string; text: string; type: "app_mention" | "message"; user?: string; team?: string
}) {
  const event = { type, channel: CHANNEL, thread_ts: thread, ts, user, text }
  const response = await workerFetch(await signedSlackEvent(event, { eventID, teamID: team, origin: ORIGIN }))
  expect(response.status).toBe(200)
  const mailbox = env.SETTINGS.getByName(`slack-intake:${CHANNEL}:${thread}`)
  await runAlarmToRest(mailbox)
  // The runtime clears a due alarm when it starts the handler. Wait for the
  // receipt so a handler already in flight can finish committing that event.
  await vi.waitFor(async () => {
    const receipt = await runInDurableObject(mailbox, (_instance, runtime) =>
      runtime.storage.get(`slack-intake:receipt:${eventID}`))
    expect(receipt).toMatchObject({ state: "delivered" })
  }, { timeout: 5000 })
}

async function click(value: string, user = USER, secret = "test-secret") {
  const payload = { type: "block_actions", user: { id: user }, team: { id: TEAM }, channel: { id: CHANNEL },
    actions: [{ action_id: WORKSPACE_ACCESS_ACTION, value }] }
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const timestamp = String(Math.floor(Date.now() / 1000))
  const encoder = new TextEncoder()
  const signingKey = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const digest = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(`v0:${timestamp}:${body}`))
  const signature = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("")
  return workerFetch(new Request(`${ORIGIN}/slack/interactivity`, { method: "POST", body,
    headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}` } }))
}

function privateLink(message?: SlackMessage) {
  const href = message?.text?.match(/<(https:\/\/[^|]+)\|/)?.[1]
  if (!href) throw new Error("Private Slack link missing")
  return new URL(href)
}

function connectAction(message?: SlackMessage) {
  const action = message?.blocks?.[1]?.elements?.[0]?.value
  if (!action) throw new Error("Connect workspace button missing")
  return action
}

async function submit(link: URL, key: string, origin = ORIGIN) {
  return workerFetch(new Request(`${link.origin}${link.pathname}`, {
    method: "POST", headers: { origin }, body: new URLSearchParams({ link: link.hash.slice(1), key }),
  }))
}

function workspaceAccess(instance: Conversation): ConversationWorkspaceAccess {
  return Reflect.get(instance, "workspaceAccess")
}

async function queueOriginalSlackTurn(thread = THREAD, actor: { user?: string; team?: string } = {}) {
  const stub = env.CONVERSATION.getByName(conversationFor(thread, agentForTeam(actor.team ?? TEAM)))
  await runInDurableObject(stub, async (_instance, runtime) => {
    await new ConversationStore(runtime.storage).patch({ phase: "running", sessionID: SESSION, runStartedAt: Date.now() })
    await runtime.storage.put("controlToken", CONTROL)
  })
  await sendSlack(`Ev-natural-${thread}`, { ts: thread, thread, ...actor, type: "app_mention",
    text: `<@UBOT> Can you look at December outreach in ${WORKSPACE_LINK} and tell me how it is going?` })
  const { turn, prompt } = await runInDurableObject(stub, async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const state = await store.get()
    expect(state.queue).toHaveLength(1)
    const prompt = state.queue?.[0]?.text
    if (!prompt) throw new Error("Original Slack prompt missing")
    expect(prompt).toContain("Can you look at December outreach")
    expect(prompt).toContain("Never ask for them in a Slack message or DM")
    const original = state.turns?.[0]
    if (!original) throw new Error("Original Slack turn missing")
    expect(original.slackAccessRequester).toMatchObject({ user: actor.user ?? USER, team: actor.team ?? TEAM, channel: CHANNEL, workspaceURL: WORKSPACE_LINK })
    await store.setSession(SESSION, "slack", { channel: CHANNEL, replyTs: thread })
    await store.transitionTurn(original.id, { state: "running", sessionID: SESSION })
    await store.patch({ turnID: original.id, queue: [] })
    return { turn: original.id, prompt }
  })
  return { stub, turn, prompt }
}

async function statusTool(thread = THREAD, workspace?: string, sessionID = SESSION, agent: AgentRef = AGENT) {
  return workerFetch(new Request(`${ORIGIN}/api/agent/workspace-status`, {
    method: "POST", headers: { authorization: `Bearer ${workspaceStatusToken(CONTROL)}`, "x-aboiteau-conversation": conversationFor(thread, agent) },
    body: JSON.stringify({ sessionID, workspace }),
  }))
}

function mockResumedOpenCode(instance: Conversation, messages: MessageInfo[], resumes: { id: string; text: string }[] = []) {
  const workspace = workspaceAccess(instance)
  const options = Reflect.get(workspace, "options")
  const synthetic = async (data: { id: string; text: string }) => {
    resumes.push(data)
    if (!messages.some(message => message.id === data.id)) messages.push({ id: data.id, type: "synthetic" })
  }
  const client = { session: { synthetic, context: async () => messages }, permission: { list: async () => [] } }
  options.withClient = async (call: (value: typeof client) => Promise<unknown>) => call(client)
  const execution = Reflect.get(instance, "turnExecution") as ConversationTurnExecution
  const turnOptions = Reflect.get(execution, "options")
  turnOptions.runtime.withClient = options.withClient
  turnOptions.usage.recordContext = async () => {}
  turnOptions.checkpoints = { capture: async () => true }
  turnOptions.controlPlane.pendingForms = async () => []
  return { execution, resumes }
}

afterEach(() => vi.unstubAllGlobals())

describe("workspace status from a natural Slack message", () => {
  it.each([{ user: USER, allowed: true }, { user: "UOTHER", allowed: false }])(
    "uses the already-shared link on a retry from $user only when the same requester sent it",
    async ({ user, allowed }) => {
      const service = serviceFixture()
      const thread = allowed ? "1760000000.000021" : "1760000000.000031"
      const { stub, turn, prompt } = await queueOriginalSlackTurn(thread)
      await runInDurableObject(stub, async (_instance, runtime) => {
        const store = new ConversationStore(runtime.storage)
        const state = await store.get()
        const original = state.turns?.find(item => item.id === turn)
        if (!original?.slackAccessRequester) throw new Error("Original Slack requester missing")
        await store.patch({ turns: [{ ...original, state: "completed",
          slackAccessRequester: { ...original.slackAccessRequester, workspaceURL: undefined } }] })
      })
      await sendSlack(`Ev-retry-${thread}`, { ts: allowed ? "1760000000.000022" : "1760000000.000032",
        thread, text: "try again", type: "message", user })

      const retry = await runInDurableObject(stub, async (instance, runtime) => {
        const store = new ConversationStore(runtime.storage)
        const state = await store.get()
        const queued = state.queue?.[0]
        if (!queued?.turnID) throw new Error("Retry turn missing")
        await store.transitionTurn(queued.turnID, { state: "running", sessionID: SESSION })
        await store.patch({ turnID: queued.turnID, queue: [], turnBaseline: "msg_before_retry" })
        const messages: MessageInfo[] = [
          { id: "msg_prior_user", type: "user", text: prompt },
          { id: "msg_before_retry", type: "assistant", finish: "stop" },
          { id: "msg_retry_user", type: "user", text: queued.text },
          { id: "msg_retry_model", type: "assistant", finish: "stop", content: [{ type: "text", text: "Secure entry is unavailable." }] },
        ]
        const { execution } = mockResumedOpenCode(instance, messages)
        expect(await execution.pumpOnce()).toBe(!allowed)
        return queued.turnID
      })
      const accessPosts = service.posted.filter(message => message.blocks?.[1]?.elements?.[0]?.value)
      if (allowed) {
        expect(accessPosts).toHaveLength(1)
        expect(JSON.parse(connectAction(accessPosts[0]))).toMatchObject({ turnID: retry })
      } else {
        expect(accessPosts).toHaveLength(0)
      }
    },
  )

  it("does not resume verified work stopped while the runtime client is being acquired", async () => {
    serviceFixture()
    const thread = "1760000000.000071", user = "USTOPPED"
    const { stub, turn } = await queueOriginalSlackTurn(thread, { user })
    const owner = workspaceCredentialOwner(env as Env, conversationFor(thread), { user, team: TEAM })
    const vault = await workspaceCredentialStub(env as Env, owner)
    expect(await vault.rememberSlackWorkspaceCredential(owner, `metrics/${WORKSPACE}`, API_KEY, Date.now())).toBe(true)
    await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const { execution, resumes } = mockResumedOpenCode(instance, [])
      const options = Reflect.get(workspaceAccess(instance), "options")
      const acquire = options.withClient
      options.withClient = async (call: unknown) => {
        expect(await store.markTurnStopRequested(turn)).toBe(true)
        return acquire(call)
      }
      await execution.pumpOnce()
      expect((await store.getTurn(turn))?.cancellation?.requested).toBe(true)
      expect(resumes).toHaveLength(0)
    })
  })

  it.each([
    { observer: "idle", thread: THREAD, user: USER },
    { observer: "abandoned", thread: "1760000000.000072", user: "UABANDONED" },
  ])("asks privately and continues the original turn after restart with an $observer observer", async ({ observer, thread, user }) => {
    let finishVerification!: () => void
    const verification = new Promise<void>(resolve => { finishVerification = resolve })
    const service = serviceFixture(async key => { if (key === API_KEY) await verification })
    const { stub, turn } = await queueOriginalSlackTurn(thread, { user })
    service.posted.length = 0
    expect((await statusTool(thread, WORKSPACE, "other-session")).status).toBe(409)
    expect(await (await statusTool(thread)).json()).toMatchObject({ workspaces: [{ workspace: WORKSPACE }] })
    expect((await statusTool(thread, "https://other.example.test/workspaces/outreach-team")).status).toBe(404)
    const messages: MessageInfo[] = [
      { id: "msg_original", type: "user" },
      { id: "msg_wait", type: "assistant", finish: "stop", content: [{ type: "text", text: "Send a key in Slack." }] },
    ]
    await runInDurableObject(stub, async (instance, runtime) => {
      const { execution } = mockResumedOpenCode(instance, messages)
      expect(await execution.pumpOnce()).toBe(false)
      expect((await new ConversationStore(runtime.storage).get()).lastReply).toBeUndefined()
    })
    expect((await statusTool(thread, WORKSPACE_LINK)).status).toBe(202)
    expect(service.posted).toHaveLength(1)
    const action = connectAction(service.posted[0])
    expect(JSON.parse(action)).toMatchObject({ turnID: turn })
    expect(service.posted[0]).toMatchObject({ channel: CHANNEL, thread_ts: thread })
    expect(JSON.stringify(service.posted[0])).not.toContain("/connect/workspace")
    expect((await click(action, user, "wrong signing secret")).status).toBe(401)
    await click(action, "UOTHER")
    expect(service.ephemeral[0]).toMatchObject({ user: "UOTHER", text: expect.stringContaining("Only the person") })
    await click(action, user)
    const link = privateLink(service.ephemeral[1])
    expect(service.ephemeral[1]).toMatchObject({ user, channel: CHANNEL, thread_ts: thread })
    await runInDurableObject(stub, async (instance, runtime) => {
      const opencode = mockResumedOpenCode(instance, messages)
      expect(await opencode.execution.pumpOnce()).toBe(false)
      expect((await new ConversationStore(runtime.storage).getTurn(turn))?.state).toBe("running")
      expect(JSON.stringify([...await runtime.storage.list()])).not.toContain(link.hash.slice(1))
      await waitForConversationJobs(runtime.storage)
    })
    await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    const restarted = env.CONVERSATION.getByName(conversationFor(thread))

    const page = await workerFetch(new Request(`${link.origin}${link.pathname}`))
    expect(page.status).toBe(200)
    expect(page.headers.get("referrer-policy")).toBe("same-origin")
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self'")
    expect((await submit(link, API_KEY, "https://other.test")).status).toBe(403)
    expect(service.checks).toEqual([])
    expect(service.ephemeral).toHaveLength(2)
    const refused = await submit(link, BAD_KEY)
    expect(refused.status).toBe(422)
    expect(await refused.text()).not.toContain(BAD_KEY)

    const continuations: { id: string; text: string }[] = []
    // Reproduce eviction after an observer retained a durable claim. A wake
    // arriving before that claim expires cannot dispatch a continuation yet.
    const claim = { epoch: 1, claimID: crypto.randomUUID(), until: Date.now() + 120_000 }
    await runInDurableObject(restarted, async (instance, runtime) => {
      mockResumedOpenCode(instance, messages, continuations)
      if (observer === "idle") return
      claim.epoch = await runtime.storage.get<number>("conversationJobEpoch") ?? 1
      await runtime.storage.put("conversationJobClaims", { "turn:observe": claim })
    })
    const pending = submit(link, API_KEY)
    try {
      await vi.waitFor(() => expect(service.ephemeral[3]).toMatchObject({
        user, channel: CHANNEL, thread_ts: thread,
        text: "I received your API key through the secure form and am verifying workspace access.",
      }))
      expect(service.checks).toEqual([BAD_KEY, API_KEY])
      expect(JSON.stringify(service.ephemeral[3])).not.toContain(API_KEY)
      expect(JSON.stringify(service.ephemeral[3])).not.toContain(link.hash.slice(1))
    } finally {
      finishVerification()
    }
    const accepted = await pending
    expect(accepted.status).toBe(200)
    expect(await accepted.text()).not.toContain(API_KEY)
    expect((await submit(link, API_KEY)).status).toBe(410)
    expect(service.ephemeral).toHaveLength(4)
    await runInDurableObject(restarted, async (instance, runtime) => {
      mockResumedOpenCode(instance, messages, continuations)
      const jobs = runtime.storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id = ? AND capability = ?", "turn:observe", "conversation-jobs")
      expect(jobs.toArray()).toHaveLength(1)
      if (observer === "abandoned") {
        const first = await startConversationJobs(instance, runtime.storage, ["turn:observe"])
        await first.completion
        expect(continuations).toHaveLength(0)
        expect(await runtime.storage.get("workspaceAccessRequest")).toMatchObject({ turnID: turn, sessionID: SESSION, outcome: "verified" })
        expect(await runtime.storage.get("conversationJobClaims")).toMatchObject({ "turn:observe": claim })
        await runtime.storage.put("conversationJobClaims", { "turn:observe": { ...claim, until: Date.now() - 1 } })
      }
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(continuations).toHaveLength(1)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      expect(continuations).toHaveLength(1)
      const match = messages.find(message => message.type === "synthetic")
      expect(match?.id).toMatch(/^msg_/)
      expect(continuations).toMatchObject([{ id: match?.id, sessionID: SESSION, text: expect.stringContaining("Continue the user's original request") }])
      expect(continuations[0]?.text).toContain("on track")
      expect(continuations[0]?.text).not.toContain(API_KEY)
      expect((await new ConversationStore(runtime.storage).get()).turnID).toBe(turn)
      const rows = await runtime.storage.list({ prefix: '["vault:","workspace-access/' })
      expect(rows.size).toBe(0)
      expect(JSON.stringify([...await runtime.storage.list()])).not.toContain(API_KEY)
    })
    expect(await (await statusTool(thread, `metrics/${WORKSPACE}`)).json()).toMatchObject({ status: { status: "on track", echo: "[redacted]" } })
    const summary = "Workspace access confirmed. December outreach is on track."
    messages.push({ id: "msg_done", type: "assistant", finish: "stop", content: [{ type: "text", text: summary }] })
    await runInDurableObject(restarted, async (instance, runtime) => {
      const { execution } = mockResumedOpenCode(instance, messages)
      await execution.pumpOnce()
      await driveConversationJobs(instance, runtime.storage, ["reply:deliver"])
      const state = await new ConversationStore(runtime.storage).get()
      expect(state.turns).toMatchObject([{ id: turn, state: "completed" }])
    })
    expect(service.posted).toHaveLength(2)
    expect(service.posted[1]).toMatchObject({ channel: CHANNEL, thread_ts: thread, markdown_text: summary })
    expect(service.checks).toEqual([BAD_KEY, API_KEY, API_KEY, API_KEY])

    const owner = workspaceCredentialOwner(env as Env, conversationFor(thread), { user, team: TEAM })
    await runInDurableObject(await workspaceCredentialStub(env as Env, owner), async (_instance, runtime) => {
      const rows = await runtime.storage.list({ prefix: '["vault:",' })
      expect([...rows.values()]).toMatchObject([{ encryptedValue: expect.any(String) }])
      expect(JSON.stringify([...rows])).not.toContain(API_KEY)
    })

    // The idle case also exercises the original requester's later threads.
    if (observer !== "idle") return
    const nextThread = "1760000000.000041"
    const next = await queueOriginalSlackTurn(nextThread)
    const resumed: { id: string; text: string }[] = []
    await runInDurableObject(next.stub, async (instance, runtime) => {
      const { execution } = mockResumedOpenCode(instance, [], resumed)
      expect(await execution.pumpOnce()).toBe(false)
      expect((await new ConversationStore(runtime.storage).get()).turnID).toBe(next.turn)
    })
    expect(resumed[0]?.text).toContain("on track")
    expect(resumed[0]?.text).not.toContain(API_KEY)
    expect(service.posted.some(message => message.thread_ts === nextThread &&
      message.blocks?.[1]?.elements?.[0]?.action_id === WORKSPACE_ACCESS_ACTION)).toBe(false)

    const otherUser = "1760000000.000042"
    const otherTeam = "1760000000.000043"
    await queueOriginalSlackTurn(otherUser, { user: "UOTHER" })
    await queueOriginalSlackTurn(otherTeam, { team: "TOTHER" })
    expect((await statusTool(otherUser, WORKSPACE_LINK)).status).toBe(202)
    expect((await statusTool(otherTeam, WORKSPACE_LINK, SESSION, OTHER_AGENT)).status).toBe(202)
    const otherWorkspace = "1760000000.000044"
    await queueOriginalSlackTurn(otherWorkspace)
    expect((await statusTool(otherWorkspace, "metrics/somewhere-else")).status).toBe(202)

    const otherAgent = workspaceCredentialOwner(env as Env, conversationKey(OTHER_AGENT, `${CHANNEL}:${nextThread}`), { user: USER, team: TEAM })
    const otherVault = await workspaceCredentialStub(env as Env, otherAgent)
    expect(await otherVault.readSlackWorkspaceCredential(otherAgent, `metrics/${WORKSPACE}`)).toEqual({ kind: "missing" })

    service.denied.add(API_KEY)
    const revoked = "1760000000.000045"
    await queueOriginalSlackTurn(revoked)
    expect((await statusTool(revoked, WORKSPACE_LINK)).status).toBe(202)
  })

  it("promotes an already verified thread key through the authenticated migration route", async () => {
    serviceFixture()
    const user = "ULEGACY"
    const thread = "1760000000.000051"
    const { stub, turn } = await queueOriginalSlackTurn(thread, { user })
    expect((await statusTool(thread, WORKSPACE_LINK)).status).toBe(202)
    await runInDurableObject(stub, async (_instance, runtime) => {
      const requestKey = "workspaceAccessRequest"
      const row = await runtime.storage.get<{ credential: string }>(requestKey)
      const vault = accountVault(env as Env, runtime.storage)
      if (!row || !vault) throw new Error("Legacy workspace vault fixture is unavailable")
      await vault.setSecret(`workspace-access/${agentVaultWorkspace(AGENT)}`, row.credential, API_KEY)
      await runtime.storage.put(requestKey, { ...row, outcome: "verified" })
      await new ConversationStore(runtime.storage).transitionTurn(turn, { state: "completed" })
    })
    const url = `${ORIGIN}/api/conversations/${encodeURIComponent(conversationFor(thread))}/workspace-access/migrate`
    expect((await workerFetch(new Request(url, { method: "POST" }))).status).toBe(401)
    const token = await issueTestTenantKey(env, tenantKeyScope(AGENT.tenantID, AGENT.agentID), undefined, "workspace access fixture")
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await workerFetch(new Request(url, { method: "POST", headers: { authorization: `Bearer ${token}` } }))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ remembered: true })
    }
    const fresh = "1760000000.000052"
    await queueOriginalSlackTurn(fresh, { user })
    expect(await (await statusTool(fresh, WORKSPACE_LINK)).json()).toMatchObject({ status: { status: "on track" } })
  })

  it("rejects expired and replaced links before checking the service", async () => {
    const service = serviceFixture()
    const thread = "1760000000.000010"
    const user = "UEXPIRY"
    const { stub } = await queueOriginalSlackTurn(thread, { user })
    service.posted.length = 0
    expect((await statusTool(thread, WORKSPACE)).status).toBe(202)
    const action = connectAction(service.posted[0])
    await click(action, user)
    const firstLink = privateLink(service.ephemeral[0])
    await runInDurableObject(stub, async (_instance, runtime) => {
      const key = "workspaceAccessRequest"
      const row = await runtime.storage.get<{ link: { hash: string; expiresAt: number } }>(key)
      await runtime.storage.put(key, { ...row, link: { ...row?.link, expiresAt: Date.now() - 1 } })
    })
    expect((await submit(firstLink, API_KEY)).status).toBe(410)
    await click(action, user)
    const secondLink = privateLink(service.ephemeral[1])
    await click(action, user)
    expect((await submit(secondLink, API_KEY)).status).toBe(410)
    expect(service.checks).toEqual([])
  })
})
