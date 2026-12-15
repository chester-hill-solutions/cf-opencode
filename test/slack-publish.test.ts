import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import type { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
import { readPublication } from "../src/conversation/workspace-publish"
import worker from "../src/index"
import { slackWorkspacePublishRequestID } from "../src/slack-workspace-commands"
import { ConversationStore } from "../src/state"
import { DEFAULT_AGENT, GITHUB_TOKEN_KEY } from "../src/vault"
import { conversationKey } from "../src/tenancy"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { runtimeCache } from "./helpers/runtime-cache"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { mockWorkspacePublication } from "./helpers/workspace-publication"

const channel = "CPUBLISHFIXTURE"
const thread = "1700000000.000001"
const key = conversationKey(DEFAULT_AGENT, `${channel}:${thread}`)

beforeEach(async () => {
  await seedTenantBinding(env, { teamID: "T1", channelID: channel, agent: DEFAULT_AGENT })
})
const user = "UPUBLISHFIXTURE"
const token = `gho_${"a".repeat(36)}`
const revision = {
  bindingID: "11111111-1111-4111-8111-111111111111",
  base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40), remoteHead: null,
}
const selection = {
  repository: "https://github.com/example/publish-fixture", baseBranch: "main", workingBranch: "aboiteau/fixture",
}

async function prepare(instance: Conversation, state: DurableObjectState, remote: { head: string | null }) {
  const store = new ConversationStore(state.storage)
  const binding = await store.selectWorkspaceRepository(selection, revision.bindingID)
  expect(binding.binding).toBeDefined()
  if (!binding.binding) throw new Error("Fixture repository could not be selected.")
  const receipt = { ...binding.binding, status: "bound" as const, baseCommit: revision.base }
  expect(await store.acknowledgeWorkspaceRepository(receipt)).toBe(true)
  await store.patch({ phase: "idle" })
  Reflect.set(Reflect.get(instance, "env"), "CHECK_SLACK_CHANNEL_ID", channel)
  const replies: string[] = [], control: string[] = []
  const slack: ConversationSlackAdapter = Reflect.get(instance, "slackAdapter")
  slack.postChunked = async (target, text, timestamp) => {
    expect([target, timestamp]).toEqual([channel, thread])
    replies.push(text)
  }
  instance.transport = port => ({ async fetch(input, init) {
    const request = new Request(input, init)
    const operation = `${port} ${request.method} ${new URL(request.url).pathname}`
    if (operation === "4001 GET /status") return Response.json({ initialized: true })
    if (operation === "4001 POST /configure") {
      expect(await request.json()).toMatchObject({ workspaceRepository: receipt })
      return Response.json({ ok: true })
    }
    if (operation === "4001 POST /start") return Response.json({ ...accountingPolicyStart, workspaceRepository: receipt })
    if (operation === "4000 GET /api/config") return Response.json(accountingPolicyConfig)
    control.push(operation)
    expect(operation).toBe("4001 POST /workspace/publish-reviewed")
    expect(await request.json()).toEqual({ revision, token })
    remote.head = revision.commit
    return Response.json({ commit: revision.commit, pushed: true })
  } })
  await Reflect.get(instance, "controlPlane").token()
  runtimeCache(instance).markVerified(instance.transport(4000), "publish-fixture", true)
  return { replies, control }
}

async function dispatch(userID: string, eventID: string, retry = false) {
  const request = await signedSlackEvent({
    type: "app_mention", channel, channel_type: "channel", ts: thread, user: userID,
    text: `<@UBOT> !publish ${revision.bindingID} ${revision.base} ${revision.commit} ${revision.tree} none Check &amp; ship`,
  }, { eventID })
  if (retry) request.headers.set("x-slack-retry-num", "1")
  const ctx = createExecutionContext()
  const response = await worker.fetch(request, { ...env, SLACK_ALLOWED_USERS: user }, ctx)
  await waitOnExecutionContext(ctx)
  return response.status
}

afterEach(() => vi.restoreAllMocks())

it("publishes once from a signed authorized Slack command without admitting a turn", async () => {
  const conversation = env.CONVERSATION.getByName(key)
  const mailbox = env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`)
  const github = mockWorkspacePublication({ ...selection, token })
  const ports = await runInDurableObject(conversation, (instance, state) => prepare(instance, state, github.remote))
  const savedToken = await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/secrets/put", {
    method: "POST", body: JSON.stringify({ key: GITHUB_TOKEN_KEY, value: token }),
  })
  expect(savedToken.status).toBe(200)

  const eventID = "Ev-signed-publish"
  expect(await dispatch("UOTHER", "Ev-denied-publish")).toBe(200)
  expect(await dispatch(user, eventID)).toBe(200)
  await runInDurableObject(mailbox, instance => instance.alarm())
  await vi.waitFor(async () => {
    const response = await mailbox.fetch(`https://settings/slack/intake?key=${encodeURIComponent(key)}`)
    expect(await response.json()).toMatchObject({ deliveries: [{ eventID, state: "delivered" }] })
  }, { timeout: 5_000 })
  expect(await dispatch(user, eventID, true)).toBe(200)
  await runInDurableObject(mailbox, instance => instance.alarm())

  expect(ports.control, ports.replies.join("\n")).toEqual(["4001 POST /workspace/publish-reviewed", "4001 POST /workspace/checks/head"])
  expect(ports.replies).toEqual([expect.stringContaining(`${selection.repository}/pull/12`)])
  expect(github.calls.filter(call => call.operation !== "read branch")).toEqual([
    { operation: "find draft" },
    { operation: "create draft", body: expect.objectContaining({ head: selection.workingBranch, base: "main", title: "Check & ship", draft: true }) },
  ])
  await runInDurableObject(conversation, async (_instance, state) => {
    expect(await readPublication(state.storage)).toMatchObject({
      requestID: await slackWorkspacePublishRequestID(key, eventID), commit: revision.commit, pullRequest: { number: 12, draft: true },
    })
    const current = await new ConversationStore(state.storage).get()
    expect(current.turns ?? []).toEqual([])
    expect(current.queue ?? []).toEqual([])
    expect(current.budgetReservation).toBeUndefined()
  })
})
