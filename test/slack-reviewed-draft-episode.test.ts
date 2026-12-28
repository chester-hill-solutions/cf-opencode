import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createExecutionContext, env, evictDurableObject, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test"
import { Conversation } from "../src/conversation"
import { ConversationSlackAdapter, type SlackEventRequest } from "../src/conversation/slack-adapter"
import worker from "../src/index"
import { readPublication } from "../src/conversation/workspace-publish"
import { ConversationStore } from "../src/state"
import { DEFAULT_AGENT } from "../src/vault"
import { conversationKey } from "../src/tenancy"
import { buildWorkspaceRevisionSnapshot } from "../src/workspace-revision-snapshot"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import type { WorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { workspaceCheckRequestID } from "../src/conversation/workspace-check-dispatcher"
import { slackWorkspacePublishRequestID } from "../src/slack-workspace-commands"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { runAlarmToRest } from "./helpers/alarms"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { completeReviewedCheck, reviewedCheckConfiguration } from "./helpers/slack-reviewed-checks"
import { mockWorkspacePublication } from "./helpers/workspace-publication"
import { enableGithubReviewEvidence, putGithubCodeCredential } from "./helpers/github-code-credential"
import { runtimeCache } from "./helpers/runtime-cache"
import { usageLogResponse } from "./helpers/usage-log"

const runID = crypto.randomUUID()
const channel = `C${runID.replaceAll("-", "").slice(0, 12).toUpperCase()}`
let thread: string
let key: string

let apiToken = ""
beforeEach(async () => {
  await seedTenantBinding(env, { teamID: "TREVIEWED", channelID: channel, agent: DEFAULT_AGENT })
  apiToken = await issueTestTenantKey(env, tenantKeyScope(DEFAULT_AGENT.tenantID, DEFAULT_AGENT.agentID), undefined, "reviewed draft fixture")
})
const user = "UOPERATOR"
const token = `gho_${"a".repeat(36)}`
const slackToken = `xoxb-${"1".repeat(40)}`
const firstContent = "# Reviewed workspace\n\nInitial local synthetic repository content.\n"
const secondContent = "# Reviewed workspace\n\nRevised local synthetic repository content with the requested follow-up.\n"
const event = { type: "app_mention", channel, channel_type: "channel", user, text: "Please review the workspace change" }
const revision = {
  bindingID: "11111111-1111-4111-8111-111111111111",
  base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40), remoteHead: null,
}
const workspaceCheck = reviewedCheckConfiguration(channel)
const selection = {
  repository: "https://github.com/example/slack-reviewed-episode",
  baseBranch: "main", workingBranch: "aboiteau/reviewed-episode",
}

interface IntakeDelivery { eventID: string; state: string; attempts: number; reason?: string }
interface PendingIntake { attempts: number; nextAt: number }

function adapter(instance: Conversation) { return Reflect.get(instance, "slackAdapter") as ConversationSlackAdapter & {
  onEvent(input: SlackEventRequest): Promise<Response>
  slack(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
} }

async function signed(eventID: string, message: Record<string, unknown>, retry = false) {
  const request = await signedSlackEvent(message, { eventID, teamID: "TREVIEWED" })
  if (retry) request.headers.set("x-slack-retry-num", "1")
  return request
}

async function sendOrdinary(eventID: string, retry = false) {
  return (await SELF.fetch(await signed(eventID, { ...event, ts: thread }, retry))).status
}

async function sendWorkspaceEvent(eventID: string, text: string, retry = false) {
  const request = await signed(eventID, { ...event, ts: thread, text }, retry)
  const ctx = createExecutionContext()
  const response = await worker.fetch(request, { ...env, SLACK_ALLOWED_USERS: user, ...workspaceCheck }, ctx)
  await waitOnExecutionContext(ctx)
  return response.status
}

async function sendPublish(eventID: string, snapshot: WorkspaceCheckSnapshot, remoteHead: string | null, retry = false) {
  const message = {
    type: "app_mention", channel, channel_type: "channel", ts: thread, user,
    text: `<@UBOT> !publish ${revision.bindingID} ${revision.base} ${snapshot.commit} ${snapshot.tree} ${remoteHead ?? "none"} Reviewed change`,
  }
  const ctx = createExecutionContext()
  const response = await worker.fetch(await signed(eventID, message, retry), { ...env, SLACK_ALLOWED_USERS: user }, ctx)
  await waitOnExecutionContext(ctx)
  return response.status
}

async function setup(timestamp: string) {
  // Each scenario owns a separate mailbox and conversation, including alarm claims.
  thread = timestamp
  key = conversationKey(DEFAULT_AGENT, `${channel}:${thread}`)
  const github = mockWorkspacePublication({ ...selection, token, retainDraft: true, slack: { channel, threadTs: thread, botToken: slackToken } })
  const conversation = env.CONVERSATION.getByName(key)
  const calls: string[] = [], replies: string[] = [], dispatchReceipts: string[] = [], pushedCommits: string[] = []
  let binding: WorkspaceRepositoryReceipt | undefined
  let workspaceBinding: WorkspaceRepositoryReceipt | undefined
  let currentSnapshot: WorkspaceCheckSnapshot | undefined
  let workingFiles = new Map<string, { path: string; mode: number; data: Uint8Array }>()
  let stagedContent = ""
  let activeUserText = event.text
  let prompts = 0
  const history: Array<Record<string, unknown>> = []
  const usageEvents: Record<string, unknown>[] = []
  let usageSequence = 0
  // A real observation may run while the mailbox is retrying. Keep the
  // synthetic turn open until the scenario explicitly supplies a completion.
  async function complete() {
    const assistant = { id: `a_reviewed_episode_${prompts}`, type: "assistant", content: [{ type: "text", text: `Synthetic completion ${prompts}` }],
      time: { created: Date.now() - 1, completed: Date.now() }, finish: "stop", cost: 0.2, tokens: { input: 20, output: 10 } }
    history.push(assistant)
    await appendUsageTurn(assistant)
  }
  async function appendUsageTurn(message: Record<string, unknown>) {
    const response = usageLogResponse("https://container/api/experimental/session/ses_existing/log?after=0", "ses_existing", [message])
    const lines = (await response.text()).split("\n")
    const offset = usageSequence
    let next = usageSequence
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue
      const entry = JSON.parse(line.slice(6)) as Record<string, unknown>
      if (entry.type === "log.synced") continue
      const durable = entry.durable as { seq: number }
      durable.seq += offset
      next = Math.max(next, durable.seq)
      usageEvents.push(entry)
    }
    usageSequence = next
  }
  async function publishReviewed(request: Request) {
    const input = await request.json<{ revision: { commit: string; tree: string; base: string; bindingID: string } }>()
    expect(input.revision).toMatchObject({ bindingID: revision.bindingID, base: revision.base, commit: currentSnapshot?.commit, tree: currentSnapshot?.tree })
    github.remote.head = input.revision.commit
    pushedCommits.push(input.revision.commit)
    return Response.json({ commit: input.revision.commit, pushed: true })
  }
  async function workspaceControlResponse(request: Request, path: string): Promise<Response | undefined> {
    if (path === "/workspace/checks/head") {
      if (!workspaceBinding || !currentSnapshot) return Response.json({ error: "synthetic workspace head unavailable" }, { status: 409 })
      return Response.json({ schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository: workspaceBinding,
        commit: currentSnapshot.commit, tree: currentSnapshot.tree })
    }
    if (path === "/workspace/checks/snapshot") {
      return currentSnapshot ? Response.json(currentSnapshot) : Response.json({ error: "synthetic workspace snapshot unavailable" }, { status: 409 })
    }
    if (path === "/workspace/publish-reviewed") return publishReviewed(request)
    return undefined
  }
  async function controlResponse(request: Request, path: string): Promise<Response | undefined> {
    if (path === "/status") return Response.json({ initialized: true })
    if (path === "/configure") return Response.json({ ok: true })
    if (path === "/start") return Response.json({ ...accountingPolicyStart, workspaceRepository: binding })
    if (path === "/checkpoint") return new Response(null, { status: 204 })
    return workspaceControlResponse(request, path)
  }
  async function sessionResponse(request: Request, path: string): Promise<Response | undefined> {
    if (path === "/api/session" && request.method === "POST") return Response.json({ data: { id: "ses_existing" } })
    if (path === "/api/session/ses_existing") return Response.json({ data: { id: "ses_existing" } })
    if (path === "/api/session/ses_existing/model") return new Response(null, { status: 204 })
    if (path === "/api/session/ses_existing/prompt") {
      prompts++
      workingFiles.set("README.md", { path: "README.md", mode: 0o644, data: new TextEncoder().encode(stagedContent) })
      history.push({ id: `u_reviewed_episode_${prompts}`, type: "user", content: [{ type: "text", text: activeUserText }] })
      return Response.json({ data: {} })
    }
    if (path === "/api/session/ses_existing/context") return Response.json({ data: history })
    if (path === "/api/experimental/session/ses_existing/log") return logResponse(request)
    if (path === "/api/session/ses_existing/permission") return Response.json({ data: [] })
    if (path === "/api/event") return new Response("")
    return undefined
  }
  function logResponse(request: Request) {
    const after = Number(new URL(request.url).searchParams.get("after") ?? 0)
    const data = [
      ...usageEvents.filter(entry => (entry.durable as { seq: number }).seq > after).map(entry => `data: ${JSON.stringify(entry)}\n\n`),
      `data: ${JSON.stringify({ type: "log.synced", aggregateID: "ses_existing", seq: usageSequence })}\n\n`,
    ].join("")
    return new Response(data, { headers: { "content-type": "text/event-stream" } })
  }
  async function runtimeResponse(request: Request, path: string): Promise<Response> {
    if (path === "/api/config") return Response.json(accountingPolicyConfig)
    return await sessionResponse(request, path) ?? Response.json({ error: `unexpected synthetic operation ${path}` }, { status: 404 })
  }
  const transport = (port: number) => ({ async fetch(input: Request | string | URL, init?: RequestInit) {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url), path = url.pathname
    calls.push(`${port} ${request.method} ${path}`)
    return port === 4001
      ? await controlResponse(request, path) ?? Response.json({ error: `unexpected synthetic control operation ${path}` }, { status: 404 })
      : runtimeResponse(request, path)
  } })
  let loseFirstAcknowledgement = true
  const attach = async (instance: Conversation) => {
    instance.transport = transport
    Object.assign(Reflect.get(instance, "env"), { ...workspaceCheck, SLACK_BOT_TOKEN: slackToken })
    const slack = adapter(instance), original = slack.onEvent.bind(slack)
    slack.onEvent = async dispatch => {
      if (!loseFirstAcknowledgement) return original(dispatch)
      loseFirstAcknowledgement = false
      const accepted = await original(dispatch)
      dispatchReceipts.push(await accepted.clone().text())
      expect(accepted.status).toBe(200)
      return Response.json({ error: "synthetic lost acknowledgement" }, { status: 503 })
    }
    slack.postChunked = async (target, text, replyTs) => {
      expect([target, replyTs]).toEqual([channel, thread])
      replies.push(text)
    }
    await Reflect.get(instance, "controlPlane").token()
    runtimeCache(instance).markVerified(instance.transport(4000), "reviewed-episode", true)
  }
  Object.defineProperty(Conversation.prototype, "transport", { configurable: true, writable: true, value: transport })
  const onEvent = ConversationSlackAdapter.prototype.onEvent
  vi.spyOn(ConversationSlackAdapter.prototype, "onEvent").mockImplementation(async function (this: ConversationSlackAdapter, dispatch: SlackEventRequest) {
    if (!loseFirstAcknowledgement) return onEvent.call(this, dispatch)
    loseFirstAcknowledgement = false
    const accepted = await onEvent.call(this, dispatch)
    dispatchReceipts.push(await accepted.clone().text())
    expect(accepted.status).toBe(200)
    return Response.json({ error: "synthetic lost acknowledgement" }, { status: 503 })
  })
  vi.spyOn(ConversationSlackAdapter.prototype, "postChunked").mockImplementation(async function (this: ConversationSlackAdapter, target: string, text: string, replyTs?: string) {
    expect([target, replyTs]).toEqual([channel, thread])
    replies.push(text)
  })
  const onRequest = Conversation.prototype.onRequest
  vi.spyOn(Conversation.prototype, "onRequest").mockImplementation(async function (this: Conversation, request: Request) {
    if (!runtimeCache(this).ready) {
      if (!this.transport) throw new Error("synthetic container transport is unavailable")
      runtimeCache(this).markVerified(this.transport(4000), "reviewed-episode", true)
    }
    return onRequest.call(this, request)
  })
  await runInDurableObject(conversation, async (instance, state) => {
    const store = new ConversationStore(state.storage)
    const selected = await store.selectWorkspaceRepository(selection, revision.bindingID)
    if (!selected.binding) throw new Error("Synthetic repository selection failed")
    const receipt: WorkspaceRepositoryReceipt = { ...selected.binding, status: "bound", baseCommit: revision.base }
    binding = receipt
    workspaceBinding = receipt
    expect(await store.acknowledgeWorkspaceRepository(receipt)).toBe(true)
    Object.assign(Reflect.get(instance, "env"), { ...workspaceCheck, SLACK_BOT_TOKEN: slackToken })

    await attach(instance)
  })
  await putGithubCodeCredential(env, DEFAULT_AGENT, selection.repository, token)
  await enableGithubReviewEvidence(env, DEFAULT_AGENT)
  async function snapshot(parentCommit: string): Promise<WorkspaceCheckSnapshot> {
    if (!workspaceBinding) throw new Error("Synthetic workspace repository is not bound")
    currentSnapshot = await buildWorkspaceRevisionSnapshot(workspaceBinding, parentCommit, crypto.randomUUID(), [...workingFiles.values()])
    return currentSnapshot
  }
  return { complete, conversation, github, calls, replies, promptCount: () => prompts, attach, dispatchReceipts, pushedCommits,
    setStagedContent(value: string, userText: string) { stagedContent = value; activeUserText = userText }, snapshot, workspaceBinding: () => workspaceBinding,
    snapshotValue: () => currentSnapshot }
}

async function loseAcknowledgement(eventID: string, attach: (instance: Conversation) => Promise<void>, diagnostics: () => unknown) {
  const mailbox = env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`)
  expect(await sendOrdinary(eventID)).toBe(200)
  const received = await mailbox.fetch(`https://settings/slack/intake?key=${encodeURIComponent(key)}`)
  const initial = await received.json<{ deliveries: IntakeDelivery[] }>()
  const mine = initial.deliveries.filter(delivery => delivery.eventID === eventID)
  expect(mine).toMatchObject([{ eventID, state: "pending" }])

  if (mine[0]?.attempts === 0) await runInDurableObject(mailbox, instance => instance.alarm())
  await vi.waitFor(() => {
    const received = diagnostics() as { dispatchReceipts?: string[] }
    expect(received.dispatchReceipts).toHaveLength(1)
  }, { timeout: 5_000 })
  await vi.waitFor(async () => {
    const response = await mailbox.fetch(`https://settings/slack/intake?key=${encodeURIComponent(key)}`)
    const deliveries = await response.json<{ deliveries: IntakeDelivery[] }>()
    const mine = deliveries.deliveries.find(delivery => delivery.eventID === eventID)
    expect(mine).toMatchObject({ eventID })
    expect(mine?.state === "unconfirmed" ||
      (mine?.state === "pending" && (mine?.attempts ?? 0) >= 1)).toBe(true)
  })

  const turnID = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    const current = await new ConversationStore(state.storage).get()
    expect(current.phase, JSON.stringify({ current, diagnostics: diagnostics() })).toBe("running")
    expect(current.queue).toEqual([])
    const id = current.turnID
    expect(typeof id).toBe("string")
    expect(current.turns).toContainEqual(expect.objectContaining({ id, state: "running" }))
    return id as string
  })
  const conversation = env.CONVERSATION.getByName(key)
  await runInDurableObject(conversation, async (instance, state) => driveConversationJobs(instance, state.storage, ["turn:observe"]))
  await expect(runInDurableObject(conversation, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    await attach(instance)
    const current = await new ConversationStore(state.storage).get()
    expect(current.turnID).toBe(turnID)
    expect(current.turns).toContainEqual(expect.objectContaining({ id: turnID, state: "running" }))
  })
  await runAlarmToRest(mailbox)
  await evictDurableObject(mailbox)
  expect(await sendOrdinary(eventID, true)).toBe(200)
  await runAlarmToRest(mailbox)
  const status = await mailbox.fetch(`https://settings/slack/intake?key=${encodeURIComponent(key)}`)
  const statusBody = await status.json() as { deliveries: IntakeDelivery[] }
  expect(statusBody.deliveries.filter(delivery => delivery.eventID === eventID)).toMatchObject([{ eventID, state: "unconfirmed", attempts: 2, reason: "dispatch-outcome-unknown" }])
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    const current = await new ConversationStore(state.storage).get()
    expect(current.phase).toBe("running")
    expect(current.queue).toEqual([])
    expect(current.turnID).toBe(turnID)
    expect(current.turns).toContainEqual(expect.objectContaining({ id: turnID, state: "running" }))
  })
  return { mailbox, turnID }
}

async function deliverMailbox(mailbox: ReturnType<typeof env.SETTINGS.getByName>, eventID: string) {
  await runInDurableObject(mailbox, async (instance, state) => {
    const pendingKey = `slack-intake:pending:${eventID}`
    const pending = await state.storage.get<PendingIntake>(pendingKey)
    if (pending) await state.storage.put(pendingKey, { ...pending, nextAt: 0 })
    await instance.alarm()
  })
}

async function settleActiveTurn(conversation: ReturnType<typeof env.CONVERSATION.getByName>) {
  const turnID = await runInDurableObject(conversation, async (_instance, state) => {
    const current = await new ConversationStore(state.storage).get()
    expect(current.phase).toBe("running")
    expect(current.queue ?? []).toEqual([])
    if (!current.turnID) throw new Error("running turn has no durable identity")
    return current.turnID
  })
  await runInDurableObject(conversation, async (instance, state) => driveConversationJobs(instance, state.storage, ["turn:observe"]))
  await vi.waitFor(async () => {
    const turns = await (await conversation.fetch("https://conversation/turns")).json<{ phase: string; turns: Array<{ id: string; state: string; finishedAt?: string; accounting?: { state: string } }> }>()
    expect(turns.phase).toBe("idle")
    expect(turns.turns).toContainEqual(expect.objectContaining({ id: turnID, state: "completed", finishedAt: expect.any(String) }))
    expect(turns.turns).toContainEqual(expect.objectContaining({ id: turnID, accounting: { state: "settled" } }))
  }, { timeout: 5_000 })
  return turnID
}

async function completeSlackCheck(eventID: string, snapshot: WorkspaceCheckSnapshot, expectedContent: string, replies: string[]) {
  const mailbox = env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`)
  expect(await sendWorkspaceEvent(eventID, `<@UBOT> !check ["bun","--no-env-file","--no-install","test"]`)).toBe(200)
  await deliverMailbox(mailbox, eventID)
  const requestID = await workspaceCheckRequestID(key, eventID)
  const conversation = env.CONVERSATION.getByName(key)
  await vi.waitFor(async () => {
    const execution = await runInDurableObject(conversation, instance => Reflect.get(instance, "checkDispatcher").get(requestID))
    expect(execution, JSON.stringify({ execution, replies })).toMatchObject({ requestID, status: "queued" })
  }, { timeout: 5_000 })
  const verifiedRequestID = await completeReviewedCheck({ env: { ...env, ...workspaceCheck }, conversation: key, channel,
    commit: snapshot.commit, tree: snapshot.tree,
    verify: checked => expect(atob(checked.files.find(file => file.path === "README.md")?.contentBase64 ?? "")).toBe(expectedContent) })
  expect(verifiedRequestID).toBe(requestID)
  return requestID
}

afterEach(() => { vi.restoreAllMocks(); Reflect.deleteProperty(Conversation.prototype, "transport") })

it("carries one signed Slack conversation through exact checks and a revised draft", async () => {
  const { complete, github, replies, promptCount, attach, calls, dispatchReceipts, pushedCommits, setStagedContent, snapshot, snapshotValue } = await setup("1710000000.000001")
  setStagedContent("# Reviewed workspace\n\nInitial local synthetic repository content.\n", event.text)
  const intakeEventID = `Ev-reviewed-ordinary-${runID}`
  const { turnID } = await loseAcknowledgement(intakeEventID, attach, () => ({ calls, replies, prompts: promptCount(), dispatchReceipts }))
  expect(promptCount()).toBe(1)
  const conversation = env.CONVERSATION.getByName(key)
  const mailbox = env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`)
  const refusedPublishEventID = `Ev-reviewed-publish-busy-${runID}`
  expect(await sendPublish(refusedPublishEventID, { commit: "b".repeat(40), tree: "c".repeat(40) } as WorkspaceCheckSnapshot, null)).toBe(200)
  await deliverMailbox(mailbox, refusedPublishEventID)
  expect(github.calls).toEqual([])
  expect(calls).not.toContain("4001 POST /workspace/publish-reviewed")
  expect(replies.join("\n")).toContain("Wait for work and settlement to finish")
  const status = await conversation.fetch("https://conversation/turns")
  expect(status.status).toBe(200)
  const accepted = await status.json<{ phase: string; turns: Array<{ id: string; state: string }> }>()
  expect(accepted.phase).toBe("running")
  expect(accepted.turns).toHaveLength(1)
  expect(accepted.turns[0]?.id).toBe(turnID)
  await complete()
  expect(await settleActiveTurn(conversation)).toBe(turnID)

  const firstSnapshot = await snapshot(revision.base)
  expect(firstSnapshot.objects.some(object => object.type === "blob")).toBe(true)
  const firstCheckID = await completeSlackCheck(`Ev-reviewed-check-first-${runID}`, firstSnapshot, firstContent, replies)
  expect(github.calls).toEqual([])

  const firstPublishEventID = `Ev-reviewed-publish-first-${runID}`
  expect(await sendPublish(firstPublishEventID, firstSnapshot, null)).toBe(200)
  await deliverMailbox(mailbox, firstPublishEventID)
  await vi.waitFor(async () => {
    const publication = await runInDurableObject(conversation, (_instance, state) => readPublication(state.storage))
    expect(publication).toMatchObject({ commit: firstSnapshot.commit, pullRequest: { number: 12, draft: true } })
  }, { timeout: 5_000 })

  setStagedContent(secondContent, "Revise the README with the approved follow-up.")
  const revisionResponse = await SELF.fetch(`https://harness.test/api/conversations/${key}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Revise the README with the approved follow-up.", idempotencyKey: `reviewed-revision-${runID}`,
      revision: { bindingID: revision.bindingID, base: revision.base, commit: firstSnapshot.commit, tree: firstSnapshot.tree, remoteHead: firstSnapshot.commit } }),
  })
  expect([200, 202]).toContain(revisionResponse.status)
  const sessionBeforeRevision = await runInDurableObject(conversation, async (_instance, state) => (await new ConversationStore(state.storage).get()).sessionID)
  await runInDurableObject(conversation, async (instance, state) => driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true }))
  const revisionTurnID = await runInDurableObject(conversation, async (_instance, state) => {
    const current = await new ConversationStore(state.storage).get()
    expect(current.phase).toBe("running")
    expect(current.sessionID).toBe(sessionBeforeRevision)
    if (!current.turnID) throw new Error("revision admission has no durable turn identity")
    expect(current.turns).toContainEqual(expect.objectContaining({ id: current.turnID,
      revision: expect.objectContaining({ bindingID: revision.bindingID, base: revision.base, commit: firstSnapshot.commit,
        tree: firstSnapshot.tree, remoteHead: firstSnapshot.commit }) }))
    return current.turnID
  })
  await complete()
  expect(await settleActiveTurn(conversation)).toBe(revisionTurnID)
  expect(promptCount()).toBe(2)
  const secondSnapshot = await snapshot(firstSnapshot.commit)
  expect(secondSnapshot.commit).not.toBe(firstSnapshot.commit)
  expect(secondSnapshot.tree).not.toBe(firstSnapshot.tree)

  const secondCheckID = await completeSlackCheck(`Ev-reviewed-check-revised-${runID}`, secondSnapshot, secondContent, replies)
  expect(secondCheckID).not.toBe(firstCheckID)
  const reviewed = await SELF.fetch(`https://harness.test/api/conversations/${key}/workspace/review`, { headers: { authorization: `Bearer ${apiToken}` } })
  expect(reviewed.status).toBe(200)
  expect(await reviewed.json()).toMatchObject({
    head: { commit: secondSnapshot.commit, tree: secondSnapshot.tree },
    checks: expect.arrayContaining([
      expect.objectContaining({ requestID: firstCheckID, commit: firstSnapshot.commit, tree: firstSnapshot.tree, comparison: "different" }),
      expect.objectContaining({ requestID: secondCheckID, commit: secondSnapshot.commit, tree: secondSnapshot.tree, comparison: "matches" }),
    ]),
  })
  expect(await sendWorkspaceEvent(`Ev-reviewed-check-history-${runID}`, "<@UBOT> !checks")).toBe(200)
  await deliverMailbox(mailbox, `Ev-reviewed-check-history-${runID}`)
  expect(replies.join("\n")).toContain(firstCheckID)
  expect(replies.join("\n")).toContain(secondCheckID)
  expect(replies.join("\n")).toContain("passed")

  const secondPublishEventID = `Ev-reviewed-publish-revised-${runID}`
  expect(await sendPublish(secondPublishEventID, secondSnapshot, firstSnapshot.commit)).toBe(200)
  await deliverMailbox(mailbox, secondPublishEventID)
  await vi.waitFor(async () => {
    const publication = await runInDurableObject(conversation, (_instance, state) => readPublication(state.storage))
    expect(publication).toMatchObject({ commit: secondSnapshot.commit, pullRequest: { number: 12, draft: true } })
  }, { timeout: 5_000 })
  expect(await sendPublish(secondPublishEventID, secondSnapshot, firstSnapshot.commit, true)).toBe(200)
  await deliverMailbox(mailbox, secondPublishEventID)
  const publicationRequestID = await slackWorkspacePublishRequestID(key, secondPublishEventID)
  const retryPublishEventID = `Ev-reviewed-publish-retry-${runID}`
  expect(await sendWorkspaceEvent(retryPublishEventID, `<@UBOT> !publish retry ${publicationRequestID}`)).toBe(200)
  await deliverMailbox(mailbox, retryPublishEventID)

  expect(promptCount()).toBe(2)
  expect(github.draft()).toMatchObject({ number: 12, draft: true, head: { sha: secondSnapshot.commit } })
  expect(github.calls.filter(call => call.operation === "create draft")).toHaveLength(1)
  expect(pushedCommits).toEqual([firstSnapshot.commit, secondSnapshot.commit])
  const draftReplies = replies.filter(text => text.includes(`${selection.repository}/pull/12`))
  expect(draftReplies).toHaveLength(3)
  expect(draftReplies.slice(1)).toEqual([draftReplies[1], draftReplies[1]])
  const publication = await runInDurableObject(conversation, (_instance, state) => readPublication(state.storage))
  expect(publication).toMatchObject({ commit: secondSnapshot.commit, pullRequest: { number: 12, draft: true } })
  expect(calls.filter(call => call === "4001 POST /workspace/publish-reviewed")).toHaveLength(2)
  expect(github.slackMessages).toEqual(expect.arrayContaining([expect.stringContaining(firstCheckID), expect.stringContaining(secondCheckID)]))
  expect(dispatchReceipts).toHaveLength(1)
  expect(snapshotValue()?.commit).toBe(secondSnapshot.commit)
  expect(github.comments).toHaveLength(2)
  expect(github.evidenceCalls.filter(operation => operation === "update evidence")).toHaveLength(0)
  expect(github.evidenceCalls.filter(operation => operation === "write evidence")).toHaveLength(2)
  const firstEvidence = github.comments[0]?.body ?? ""
  const secondEvidence = github.comments[1]?.body ?? ""
  expect(firstEvidence).toContain(firstSnapshot.commit)
  expect(firstEvidence).toContain(firstSnapshot.tree)
  expect(firstEvidence).toContain(firstCheckID.slice(0, 8))
  expect(firstEvidence).toContain("passed")
  expect(secondEvidence).toContain(secondSnapshot.commit)
  expect(secondEvidence).toContain(secondSnapshot.tree)
  expect(secondEvidence).toContain(secondCheckID.slice(0, 8))
  expect(secondEvidence).not.toContain(firstSnapshot.commit)
  expect(firstEvidence).not.toContain(secondCheckID.slice(0, 8))
  expect(replies.join("\n")).toContain(`${selection.repository}/issues/12#issuecomment-42`)
}, 45_000)

/**
 * PE-3 (R2-9.8c local grade): one signed Slack conversation composed through
 * intake, an exact check, !publish preview, server-resolved !publish now,
 * and a connected-client recovery read of the same turn. Scoped approvals
 * and competing answers are covered by the P-A/PE-2 tests; the hosted
 * grade remains publication-HOLD blocked.
 */
it("composes intake, preview, server-resolved publish and client recovery (PE-3)", async () => {
  const { complete, github, replies, promptCount, attach, calls, dispatchReceipts, pushedCommits, setStagedContent, snapshot } = await setup("1710000000.000002")
  const content = "# Reviewed workspace\n\nPE-3 composed episode content.\n"
  setStagedContent(content, event.text)
  const conversation = env.CONVERSATION.getByName(key)
  const mailbox = env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`)
  const intakeID = `Ev-pe3-intake-${runID}`
  const { turnID } = await loseAcknowledgement(intakeID, attach, () => ({ calls, replies, prompts: promptCount(), dispatchReceipts }))
  await complete()
  expect(await settleActiveTurn(conversation)).toBe(turnID)
  expect(promptCount()).toBe(1)
  const snap = await snapshot(revision.base)
  const checkID = await completeSlackCheck(`Ev-pe3-check-${runID}`, snap, content, replies)
  const promptsBefore = promptCount()
  const previewID = `Ev-pe3-preview-${runID}`
  expect(await sendWorkspaceEvent(previewID, "<@UBOT> !publish")).toBe(200)
  await deliverMailbox(mailbox, previewID)
  const threadText = () => replies.join("\n")
  expect(promptCount()).toBe(promptsBefore)
  await vi.waitFor(() => expect(threadText()).toContain("Candidate commit " + "`" + snap.commit + "`"), { timeout: 2_000 })
  expect(threadText()).toContain("tree " + "`" + snap.tree + "`")
  expect(threadText()).toContain(checkID.slice(0, 8))
  expect(threadText()).toContain("passed")
  expect(threadText()).toContain("Verification gaps:")
  expect(threadText()).toContain("!publish confirm")
  expect(threadText()).toContain("exact reviewed revision")
  expect(pushedCommits).toEqual([])
  const confirmationID = /!publish confirm ([0-9a-f-]{36})/.exec(threadText())?.[1]
  expect(confirmationID).toBeTruthy()
  const nowID = `Ev-pe3-now-${runID}`
  expect(await sendWorkspaceEvent(nowID, `<@UBOT> !publish confirm ${confirmationID}`)).toBe(200)
  await deliverMailbox(mailbox, nowID)
  await vi.waitFor(async () => {
    const publication = await runInDurableObject(conversation, (_instance, state) => readPublication(state.storage))
    expect(publication).toMatchObject({ commit: snap.commit, pullRequest: { number: 12, draft: true } })
  }, { timeout: 5_000 })
  expect(pushedCommits).toEqual([snap.commit])
  expect(github.draft()).toMatchObject({ number: 12, draft: true, head: { sha: snap.commit } })
  expect(promptCount()).toBe(promptsBefore)
  await vi.waitFor(() => expect(threadText()).toContain(`${selection.repository}/pull/12`), { timeout: 5_000 })
  const read = await SELF.fetch(`https://harness.test/api/conversations/${key}/turns/${turnID}`, {
    headers: { authorization: `Bearer ${apiToken}` },
  })
  expect(read.status).toBe(200)
  const body = await read.json() as { turn: { id: string; state: string; accounting: { state: string }; cancellation: { requested: boolean; observedStop: boolean; settled: boolean }; recovery: { available: boolean } } }
  expect(body.turn).toMatchObject({ id: turnID, state: "completed", accounting: { state: "settled" } })
  expect(body.turn.cancellation).toEqual({ requested: false, observedStop: false, settled: false })
  expect(typeof body.turn.recovery.available).toBe("boolean")
}, 45_000)
