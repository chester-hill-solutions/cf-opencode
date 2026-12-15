import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
import type { AutomationRun, AutomationStatus } from "../src/workspace-automation"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const origin = "https://harness.test"
let apiToken = ""
const botToken = env.SLACK_BOT_TOKEN
const thread = {
  teamID: "TDESTINATIONTEST", workspaceHost: "destination-fixture.slack.com",
  channelID: "CDESTINATIONTEST", rootTs: "1764800000.000100",
}
const rootLink = "https://" + thread.workspaceHost + "/archives/" + thread.channelID + "/p" + thread.rootTs.replace(".", "")

type Posted = { channel: string; text: string; replyTs: string | undefined }
type Automations = {
  noteTurnSettled(turnID: string | undefined, text: string): Promise<void>
  deliverPending(): Promise<void>
  nextDeliveryAt(): Promise<number | undefined>
  markBlockedOwned(runID: string, reason: string): Promise<void>
}

function api(key: string, path: string, options: { method?: string; body?: unknown; authenticated?: boolean } = {}) {
  return SELF.fetch(origin + "/api/conversations/" + encodeURIComponent(key) + "/workspace/" + path, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", ...(options.authenticated === false ? {} : { authorization: "Bearer " + apiToken }) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
}

async function configure(key: string) {
  const current = await api(key, "profile")
  expect(current.status).toBe(200)
  const { workspace } = await current.json() as { workspace: { profileID: string } }
  await installRegistry(key, workspace.profileID)
  return workspace.profileID
}

function installRegistry(key: string, profileID: string, rootTs = thread.rootTs) {
  const registry = { conversationKey: key, profileID, bindingID: null, ...thread, rootTs }
  return runInDurableObject(env.CONVERSATION.getByName(key), (instance) => {
    Reflect.set(Reflect.get(instance, "env"), "SLACK_AUTOMATION_DESTINATION", JSON.stringify(registry))
  })
}

function mockSlack(valid: boolean) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    expect(url.origin).toBe("https://slack.com")
    expect(request.headers.get("authorization")).toBe("Bearer " + botToken)
    if (url.pathname === "/api/auth.test") {
      return Response.json({ ok: true, team_id: thread.teamID, url: "https://" + thread.workspaceHost + "/",
        bot_id: "BDESTINATIONBOT", user_id: "UBOT" })
    }
    expect(url.pathname).toBe("/api/chat.getPermalink")
    return Response.json({ ok: true, channel: valid ? thread.channelID : "COTHERCHANNEL", permalink: rootLink })
  })
}

function capturePosts() {
  const posts: Posted[] = []
  vi.spyOn(ConversationSlackAdapter.prototype, "postChunked").mockImplementation(async (channel, text, replyTs) => {
    posts.push({ channel, text, replyTs })
  })
  return posts
}

function withAutomations(key: string, task: (automations: Automations) => Promise<void>) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance) => {
    await task(Reflect.get(instance, "automations") as Automations)
  })
}

async function saveOptIn(key: string, profileID: string, url: string | null = rootLink, expectedRevision: number | null = null) {
  return api(key, "automation", { method: "PUT", body: {
    expectedRevision, expectedProfileID: profileID, expectedBindingID: null,
    task: "Summarize the workspace status", localTime: "09:00", timeZone: "UTC", enabled: false,
    slackDelivery: !!url, expectedSlackDestinationURL: url,
  } })
}

async function runNow(key: string) {
  const response = await api(key, "automation/run", { method: "POST", body: { requestID: crypto.randomUUID() } })
  expect(response.status).toBe(200)
  return (await response.json() as { run: { runID: string; turnID?: string; status: string; slackDelivery?: string } }).run
}

async function statusOf(key: string) {
  const response = await api(key, "automation")
  return response.json() as Promise<{ slackDelivery: boolean; runs: Array<{ runID: string; slackDelivery?: string; slackDeliveryReason?: string }> }>
}

async function clearSettings() {
  apiToken = await defaultTenantKey(env)
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  await runInDurableObject(settings, async (_instance, state) => state.storage.deleteAll())
  await settings.fetch("https://settings/put", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }) })
}

beforeEach(clearSettings)
afterEach(() => vi.restoreAllMocks())

it("persists Slack opt-in at save and posts one notice across redelivery and restart", async () => {
  const key = defaultConversationKey("automation:slack-delivery-complete")
  const profileID = await configure(key)
  mockSlack(true)
  const posts = capturePosts()
  expect((await saveOptIn(key, profileID, rootLink.replace("000100", "000200"))).status).toBe(409)
  const saved = await saveOptIn(key, profileID)
  expect(saved.status).toBe(200)
  expect(await saved.clone().json()).toMatchObject({ slackDelivery: true })
  const run = await runNow(key)
  expect(run).toMatchObject({ status: "queued", slackDelivery: "pending" })
  await withAutomations(key, async (automations) => {
    await automations.noteTurnSettled(run.turnID, "Health report body")
    await automations.deliverPending()
  })
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ channel: thread.channelID, replyTs: thread.rootTs })
  expect(posts[0]?.text).toContain("*Manual run complete*")
  expect(posts[0]?.text).toContain("Health report body")
  expect(posts[0]?.text).toContain("rule revision 1")
  expect((await statusOf(key)).runs[0]?.slackDelivery).toBe("delivered")
  await withAutomations(key, async (automations) => automations.deliverPending())
  expect(posts).toHaveLength(1)
  await expect(runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => { await runtime.abort() })).rejects.toThrow(/called abort/)
  await installRegistry(key, profileID)
  await withAutomations(key, async (automations) => automations.deliverPending())
  expect(posts).toHaveLength(1)
  expect((await statusOf(key)).runs[0]?.slackDelivery).toBe("delivered")
})

it("posts the blocked reason and next step without a turn result", async () => {
  const key = defaultConversationKey("automation:slack-delivery-blocked")
  const profileID = await configure(key)
  mockSlack(true)
  const posts = capturePosts()
  expect((await saveOptIn(key, profileID)).status).toBe(200)
  const run = await runNow(key)
  await withAutomations(key, async (automations) => {
    await automations.markBlockedOwned(run.runID, "budget_denied")
    await automations.deliverPending()
  })
  expect(posts).toHaveLength(1)
  expect(posts[0]?.text).toContain("*Manual run blocked*")
  expect(posts[0]?.text).toContain("daily budget")
  expect(posts[0]?.text).toContain("Next:")
  const status = await statusOf(key)
  expect(status.runs[0]).toMatchObject({ slackDelivery: "delivered", reason: "budget_denied" })
})

it("blocks delivery without posting when Slack re-verification fails", async () => {
  const key = defaultConversationKey("automation:slack-delivery-unverified")
  const profileID = await configure(key)
  mockSlack(false)
  const posts = capturePosts()
  expect((await saveOptIn(key, profileID)).status).toBe(200)
  const run = await runNow(key)
  await withAutomations(key, async (automations) => {
    await automations.noteTurnSettled(run.turnID, "Report body")
    await automations.deliverPending()
  })
  expect(posts).toHaveLength(0)
  expect((await statusOf(key)).runs[0]).toMatchObject({ slackDelivery: "blocked", slackDeliveryReason: "slack_unverified" })
})

it("refuses Slack opt-in when no destination is configured for the workspace", async () => {
  const key = defaultConversationKey("automation:slack-delivery-unconfigured")
  const profileID = await configure(key)
  await runInDurableObject(env.CONVERSATION.getByName(key), (instance) => {
    Reflect.set(Reflect.get(instance, "env"), "SLACK_AUTOMATION_DESTINATION", undefined)
  })
  expect((await saveOptIn(key, profileID)).status).toBe(404)
  expect((await statusOf(key)).slackDelivery).toBe(false)
})

async function seedPending(key: string, options: { stranded?: boolean; history?: number } = {}) {
  const profileID = await configure(key)
  const { rule } = await (await saveOptIn(key, profileID)).json<AutomationStatus>()
  if (!rule) throw new Error("Missing rule")
  const receipt: AutomationRun = { runID: crypto.randomUUID(), trigger: "manual", ruleID: rule.ruleID, ruleRevision: rule.revision,
    status: "blocked", reason: "budget_denied", slackDelivery: "pending", localDate: null, dueAt: null, at: 1 }
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    const stored = await state.storage.get<{ runs: AutomationRun[]; slackDestination?: unknown }>("conversationAutomation")
    if (!stored) throw new Error("Missing schedule")
    if (options.stranded) delete stored.slackDestination
    stored.runs = [receipt, ...Array.from({ length: options.history ?? 0 }, (_, i) => ({
      ...receipt, runID: crypto.randomUUID(), at: i + 2, slackDelivery: "delivered" as const,
    }))]
    await state.storage.put("conversationAutomation", stored)
  })
  return { profileID, receipt, fence: { expectedRuleID: rule.ruleID, expectedRevision: rule.revision } }
}

it.each(["disable", "replace"])("blocks old Slack notices on destination %s and permits removal", async change => {
  const key = defaultConversationKey("automation:slack-transition-" + change)
  const { profileID, fence } = await seedPending(key)
  const posts = capturePosts()
  const outbound = mockSlack(true)
  const url = change === "disable" ? null : rootLink.replace("000100", "000200")
  if (url) await installRegistry(key, profileID, thread.rootTs.replace("000100", "000200"))
  expect((await saveOptIn(key, profileID, url, 1)).status).toBe(200)
  await withAutomations(key, async automation => {
    await automation.deliverPending()
    expect(await automation.nextDeliveryAt()).toBeUndefined()
  })
  expect(outbound).not.toHaveBeenCalled()
  expect(posts).toHaveLength(0)
  expect((await statusOf(key)).runs[0]).toMatchObject({ slackDelivery: "blocked", slackDeliveryReason: "scope_changed" })
  expect((await api(key, "automation", { method: "DELETE", body: { ...fence, expectedRevision: 2 } })).status).toBe(200)
})

it.each(["wake", "delete"])("recovers a legacy notice missing its destination on %s", async action => {
  const key = defaultConversationKey("automation:slack-stranded-" + action)
  const { fence } = await seedPending(key, { stranded: true })
  if (action === "wake") {
    await withAutomations(key, async automation => {
      await automation.deliverPending()
      expect(await automation.nextDeliveryAt()).toBeUndefined()
    })
    expect((await statusOf(key)).runs[0]).toMatchObject({ slackDelivery: "blocked", slackDeliveryReason: "scope_changed" })
  }
  expect((await api(key, "automation", { method: "DELETE", body: fence })).status).toBe(200)
})

it("keeps pending receipts beyond the history limit and refuses deletion until delivery", async () => {
  const key = defaultConversationKey("automation:slack-retained")
  const { profileID, fence, receipt } = await seedPending(key, { history: 201 })
  expect((await saveOptIn(key, profileID, rootLink, 1)).status).toBe(200)
  const { runs } = await statusOf(key)
  expect(runs).toHaveLength(201)
  expect(runs.at(-1)).toMatchObject({ runID: receipt.runID, slackDelivery: "pending" })
  expect((await api(key, "automation", { method: "DELETE", body: fence })).status).toBe(409)
  mockSlack(true)
  const posts = capturePosts()
  await withAutomations(key, async automation => automation.deliverPending())
  expect(posts).toHaveLength(1)
  expect((await api(key, "automation", { method: "DELETE", body: fence })).status).toBe(200)
})

