import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test"
import { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
import { EVIDENCE_KEY, PUBLICATION_KEY } from "../src/conversation/workspace-publish"
import worker from "../src/index"
import { ConversationStore } from "../src/state"
import type { WorkspaceCheckIntent, WorkspaceCheckLocalReceipt, WorkspaceCheckRequest } from "../src/workspace-check"
import type { WorkspaceCheckExecution } from "../src/workspace-check-dispatch"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { runtimeCache } from "./helpers/runtime-cache"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { conversationKey } from "../src/tenancy"

const channel = "CREVIEWFIXTURE"
const otherChannels = ["CREVIEWOTHER", "CREVIEWALLOWLISTED"]
const thread = "1720000000.000001"
const AGENT = { tenantID: "tenant-a", agentID: "agent-a" }
const key = conversationKey(AGENT, `${channel}:${thread}`)
const user = "UREVIEWOPERATOR"
const repository = "https://github.com/example/slack-review-fixture"
const commit = "b".repeat(40)
const tree = "c".repeat(40)
const workingBranch = "aboiteau/review"
const baseBranch = "main"
beforeEach(async () => {
  for (const channelID of [channel, ...otherChannels]) {
    await seedTenantBinding(env, { teamID: "T1", channelID, agent: AGENT })
  }
})

const binding: WorkspaceRepositoryReceipt = {
  repository, workingBranch, baseBranch, schemaVersion: 1, status: "bound", baseCommit: "a".repeat(40),
  bindingID: "11111111-1111-4111-8111-111111111111",
}

type PostedReview = { channel: string; thread: string | undefined; text: string }
type SlackTarget = { channel: string; ts: string; user: string }

async function send(eventID: string, target: Partial<SlackTarget> = {}, retry = false, text = "<@UBOT> !review") {
  const request = await signedSlackEvent({
    type: "app_mention", channel_type: "channel", channel, ts: thread, user, ...target, text,
  }, { eventID })
  if (retry) request.headers.set("x-slack-retry-num", "1")
  const context = createExecutionContext()
  const response = await worker.fetch(request, { ...env, SLACK_ALLOWED_USERS: user, SLACK_BOT_TOKEN: "" }, context)
  await waitOnExecutionContext(context)
  expect(response.status).toBe(200)
  await response.body?.cancel()
}

function mailbox(channelID = channel, threadTS = thread) {
  return env.SETTINGS.getByName(`slack-intake:${channelID}:${threadTS}`)
}

async function deliver(eventID: string, inbox = mailbox()) {
  await runInDurableObject(inbox, async (instance, state) => {
    const pendingKey = `slack-intake:pending:${eventID}`
    await state.storage.transaction(async txn => {
      const pending = await txn.get<{ attempts: number; nextAt: number }>(pendingKey)
      if (pending?.attempts === 0) await txn.put(pendingKey, { ...pending, nextAt: 0 })
    })
    await instance.alarm()
  })
}

async function observedReply(replies: PostedReview[], channelID: string, threadTS: string) {
  await vi.waitFor(() => expect(replies.filter(reply => reply.channel === channelID && reply.thread === threadTS)).toHaveLength(1), { timeout: 2_000 })
  const reply = replies.find(value => value.channel === channelID && value.thread === threadTS)
  if (!reply) throw new Error("Expected the signed command to post in its own thread")
  return reply.text
}

async function seedCheck(storage: DurableObjectStorage, requestID: string, commitOID: string, treeOID: string) {
  const request: WorkspaceCheckRequest = { requestID, commitOID, expectedBindingID: binding.bindingID,
    argv: ["bun", "test"], imageID: `sha256:${"1".repeat(64)}`, timeoutMs: 1_000 }
  const sha256 = "f".repeat(64)
  const source = { treeOID, sourceSHA256: sha256 }
  const intent: WorkspaceCheckIntent = { ...request, binding, schemaVersion: 1, mode: "committed_only", status: "exported",
    checksNotRun: true, worktreeChanges: "unverified", createdAt: 1, source }
  const log = { sha256, bytes: 0, capturedBytes: 0, truncated: false }
  const receipt: WorkspaceCheckLocalReceipt = { ...source, request, binding, schemaVersion: 1, mode: "committed_only",
    provenance: "local_operator", platform: "linux/amd64", startedAt: 2, finishedAt: 3, outcome: "passed", exitCode: 0,
    cleanupConfirmed: true, freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified",
    baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: log, stderr: log } }
  const execution: WorkspaceCheckExecution = {
    schemaVersion: 1, requestID, status: "completed", queuedAt: 1, target: null, receipt,
    attempt: { attemptID: crypto.randomUUID(), collectorID: crypto.randomUUID(), claimRequestID: crypto.randomUUID(), claimedAt: 2 },
    completedAt: 3, completionSHA256: sha256, cleanupReconciledAt: null, logs: { key: "unused-fixture-log", sha256 },
    notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 }, machineIdentitySHA256: null, machinePlatform: null,
  }
  await storage.put({ [`workspaceCheck:${requestID}`]: intent, [`workspaceCheckExecution:${requestID}`]: execution })
}

function captureReplies() {
  const replies: PostedReview[] = []
  vi.spyOn(ConversationSlackAdapter.prototype, "postChunked").mockImplementation(async (target, text, replyTs) => {
    replies.push({ channel: target, thread: replyTs, text })
  })
  return replies
}

async function bindThread() {
  const conversation = env.CONVERSATION.getByName(key)
  const headReads: string[] = []
  await runInDurableObject(conversation, async (instance, state) => {
    const store = new ConversationStore(state.storage)
    expect((await store.selectWorkspaceRepository({ repository, baseBranch, workingBranch }, binding.bindingID)).binding).toBeDefined()
    expect(await store.acknowledgeWorkspaceRepository(binding)).toBe(true)
    Reflect.set(Reflect.get(instance, "env"), "CHECK_SLACK_CHANNEL_ID", channel)
    await Reflect.get(instance, "controlPlane").token()
    instance.transport = port => ({ async fetch(input) {
      const url = new URL(input instanceof Request ? input.url : input)
      expect({ port, path: url.pathname }).toEqual({ port: 4001, path: "/workspace/checks/head" })
      headReads.push(url.pathname)
      return Response.json({ commit, tree, workspaceRepository: binding, mode: "committed_only", worktreeChanges: "unverified" })
    } })
    runtimeCache(instance).markVerified(instance.transport(4000), "slack-review-fixture", true)
    await seedCheck(state.storage, "22222222-2222-4222-8222-222222222222", commit, tree)
    await seedCheck(state.storage, "33333333-3333-4333-8333-333333333333", "d".repeat(40), "e".repeat(40))
    const publicationRequestID = crypto.randomUUID()
    await state.storage.put(PUBLICATION_KEY, { schemaVersion: 1, requestID: publicationRequestID, repository,
      branch: workingBranch, baseBranch, commit: "d".repeat(40), publishedAt: 3,
      pullRequest: { draft: true, number: 12, url: `${repository}/pull/12` } })
    await state.storage.put(EVIDENCE_KEY, [{ schemaVersion: 1, requestID: publicationRequestID, repository,
      branch: workingBranch, baseBranch, base: binding.baseCommit, commit: "d".repeat(40), tree: "e".repeat(40),
      pullRequest: { number: 12, url: `${repository}/pull/12`, draft: true }, publishedAt: 3,
      checksState: "available", checks: [], delivery: "delivered", commentID: 99,
      commentURL: `${repository}/issues/12#issuecomment-99`, attempts: 1, updatedAt: 4 }])
  })
  return { conversation, headReads }
}

async function checkWorkSideEffects(stub: DurableObjectStub) {
  return runInDurableObject(stub, async (_instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    const checks = await runtime.storage.list({ prefix: "workspaceCheck" })
    return { checks: [...checks.keys()].sort(), queue: state.queue ?? [], turns: state.turns ?? [], reservation: state.budgetReservation }
  })
}

afterEach(() => { vi.restoreAllMocks() })

it("summarizes the exact current and historical evidence and deduplicates signed intake across mailbox eviction", async () => {
  const replies = captureReplies()
  const { conversation, headReads } = await bindThread()
  const eventID = "Ev-signed-workspace-review"
  await send(eventID)
  await deliver(eventID)
  const reply = await observedReply(replies, channel, thread)
  for (const value of [repository, binding.baseCommit, commit, tree, "1 current, 1 historical, 0 unverified", "passed; local checker", "Draft PR #12",
    `Review evidence for this commit: <${repository}/issues/12#issuecomment-99|GitHub evidence>.`,
    "no evidence is attached to the observed head yet"]) {
    expect(reply).toContain(value)
  }
  expect(headReads).toEqual(["/workspace/checks/head"])

  const inbox = mailbox()
  const path = `https://settings/slack/intake?key=${encodeURIComponent(key)}`
  await vi.waitFor(async () => {
    expect(await (await inbox.fetch(path)).json()).toMatchObject({ deliveries: [{ eventID, state: "delivered", attempts: 1 }] })
  }, { timeout: 2_000 })
  await evictDurableObject(inbox)
  await send(eventID, {}, true)
  await deliver(eventID)
  expect(await (await mailbox().fetch(path)).json()).toMatchObject({ deliveries: [{ eventID, state: "delivered", attempts: 1 }] })
  expect(replies).toHaveLength(1)
  expect(headReads).toHaveLength(1)

  await runInDurableObject(conversation, async (instance, state) => {
    runtimeCache(instance).invalidate()
    const current = await new ConversationStore(state.storage).get()
    expect(current.turns ?? []).toEqual([])
    expect(current.queue ?? []).toEqual([])
    expect(current.budgetReservation).toBeUndefined()
  })
  const coldEvent = "Ev-signed-workspace-review-cold"
  await send(coldEvent)
  await deliver(coldEvent)
  await vi.waitFor(() => expect(replies).toHaveLength(2), { timeout: 2_000 })
  expect(replies[1]?.text).toContain("0 current, 0 historical, 2 unverified")
  expect(replies[1]?.text).toContain("Retained publication")
  expect(replies[1]?.text).not.toContain(tree)
  expect(headReads).toHaveLength(1)
})

it("keeps the bound review private to the authorized channel and thread", async () => {
  const replies = captureReplies()
  const { headReads } = await bindThread()
  await send("Ev-review-denied", { user: "UUNAUTHORIZED" })
  const otherChannel = "CREVIEWOTHER"
  const otherThread = "1720000001.000001"
  const otherConversation = env.CONVERSATION.getByName(conversationKey(AGENT, `${channel}:${otherThread}`))
  await runInDurableObject(otherConversation, instance => {
    Reflect.set(Reflect.get(instance, "env"), "CHECK_SLACK_CHANNEL_ID", channel)
  })
  await send("Ev-review-wrong-channel", { channel: otherChannel })
  await send("Ev-review-wrong-thread", { ts: otherThread })
  await deliver("Ev-review-wrong-channel", mailbox(otherChannel))
  await deliver("Ev-review-wrong-thread", mailbox(channel, otherThread))
  expect(await observedReply(replies, otherChannel, thread)).toContain("Workspace review is unavailable here")
  expect(await observedReply(replies, channel, otherThread)).toContain("No repository is bound")
  expect(replies).toHaveLength(2)
  expect(replies.every(reply => !reply.text.includes(repository) && !reply.text.includes(commit))).toBe(true)
  expect(headReads).toEqual([])
})

it("activates read-only review on an allowlisted channel without the check channel, while publish stays unavailable", async () => {
  const replies = captureReplies()
  const { conversation, headReads } = await bindThread()
  await runInDurableObject(conversation, instance => {
    const bindings = Reflect.get(instance, "env")
    Reflect.set(bindings, "CHECK_SLACK_CHANNEL_ID", undefined)
    Reflect.set(bindings, "SLACK_ALLOWED_CHANNELS", channel)
  })
  await send("Ev-review-allowlisted")
  await deliver("Ev-review-allowlisted")
  const review = await observedReply(replies, channel, thread)
  expect(review).toContain(repository)
  expect(review).toContain(commit)
  await send("Ev-publish-allowlisted", {}, false, "<@UBOT> !publish status")
  await deliver("Ev-publish-allowlisted")
  await vi.waitFor(() => expect(replies).toHaveLength(2), { timeout: 2_000 })
  expect(replies[1]?.text).toContain("Publishing is unavailable here")
  expect(headReads).toEqual(["/workspace/checks/head"])
  await runInDurableObject(conversation, instance => {
    Reflect.set(Reflect.get(instance, "env"), "SLACK_ALLOWED_CHANNELS", undefined)
  })
  await send("Ev-review-not-allowlisted")
  await deliver("Ev-review-not-allowlisted")
  await vi.waitFor(() => expect(replies).toHaveLength(3), { timeout: 2_000 })
  expect(replies[2]?.text).toContain("Workspace review is unavailable here")
  expect(replies[2]?.text).not.toContain(repository)
})

it("does not export or run a bound-base check for an unallowed actor or a non-check channel", async () => {
  const replies = captureReplies()
  const { conversation } = await bindThread()
  const before = await checkWorkSideEffects(conversation)

  await send("Ev-base-check-denied-actor", { user: "UUNAUTHORIZED" }, false, "<@UBOT> !check --base")
  await deliver("Ev-base-check-denied-actor")
  expect(await checkWorkSideEffects(conversation)).toEqual(before)

  const otherChannel = "CREVIEWALLOWLISTED"
  const otherConversation = env.CONVERSATION.getByName(conversationKey(AGENT, `${otherChannel}:${thread}`))
  await runInDurableObject(otherConversation, instance => {
    const bindings = Reflect.get(instance, "env")
    Reflect.set(bindings, "CHECK_SLACK_CHANNEL_ID", channel)
    Reflect.set(bindings, "SLACK_ALLOWED_CHANNELS", otherChannel)
  })
  await send("Ev-base-check-wrong-channel", { channel: otherChannel }, false, "<@UBOT> !check --base")
  await deliver("Ev-base-check-wrong-channel", mailbox(otherChannel, thread))
  expect(await observedReply(replies, otherChannel, thread)).toContain("configured check channel")
  expect(await checkWorkSideEffects(otherConversation)).toEqual({ checks: [], queue: [], turns: [], reservation: undefined })
  expect(replies).toHaveLength(1)
})
