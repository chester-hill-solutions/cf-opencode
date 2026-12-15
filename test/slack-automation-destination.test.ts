import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const origin = "https://harness.test"
let apiToken = ""
beforeEach(async () => { apiToken = await defaultTenantKey(env) })
const botToken = env.SLACK_BOT_TOKEN
const botUserID = "UBOT"
const configuredThread = {
  teamID: "TDESTINATIONTEST",
  workspaceHost: "destination-fixture.slack.com",
  channelID: "CDESTINATIONTEST",
  rootTs: "1764800000.000100",
}
const slackOrigin = `https://${configuredThread.workspaceHost}`
const rootLink = `${slackOrigin}/archives/${configuredThread.channelID}/p1764800000000100`
const route = "automation/slack-destination/verify"
const providerFailures: Array<{
  label: string; identity?: Record<string, unknown>; permalink?: Record<string, unknown>; redirect?: boolean; calls: number
}> = [
  { label: "provider redirect", redirect: true, calls: 1 },
  { label: "wrong Slack team", identity: { team_id: "TOTHERTEAM" }, calls: 1 },
  { label: "wrong Slack host", identity: { url: "https://other.slack.com/" }, calls: 1 },
  { label: "same-team user token", identity: { bot_id: undefined }, calls: 1 },
  { label: "missing Slack bot user", identity: { user_id: undefined }, calls: 1 },
  { label: "unexpected Slack bot user", identity: { user_id: "UOTHERBOT" }, calls: 1 },
  { label: "wrong Slack channel", permalink: { channel: "COTHERCHANNEL" }, calls: 2 },
  { label: "neighboring thread", permalink: { permalink: rootLink.replace("000100", "000200") }, calls: 2 },
  { label: "copied reply", permalink: { permalink: `${rootLink.replace("000100", "000200")}?thread_ts=${configuredThread.rootTs}` }, calls: 2 },
  { label: "provider error", permalink: { ok: false, error: "private-slack-error" }, calls: 2 },
]

function api(key: string, path: string, options: { method?: string; body?: unknown; authenticated?: boolean } = {}) {
  return SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/workspace/${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: {
      "content-type": "application/json",
      ...(options.authenticated === false ? {} : { authorization: `Bearer ${apiToken}` }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
}

async function configure(key: string, changes: Partial<typeof configuredThread> = {}) {
  const current = await api(key, "profile")
  expect(current.status).toBe(200)
  const { workspace } = await current.json<{ workspace: { profileID: string } }>()
  const thread = { ...configuredThread, ...changes }
  const registry = { conversationKey: key, profileID: workspace.profileID, bindingID: null, ...thread }
  await installRegistry(key, registry)
  return {
    registry,
    input: {
      expectedProfileID: workspace.profileID,
      expectedBindingID: null,
      expectedRuleID: null,
      expectedRevision: null,
      expectedDestinationURL: `https://${thread.workspaceHost}/archives/${thread.channelID}/p${thread.rootTs.replace(".", "")}`,
    },
  }
}

function installRegistry(key: string, registry: unknown) {
  return runInDurableObject(env.CONVERSATION.getByName(key), (instance) => {
    Reflect.set(Reflect.get(instance, "env"), "SLACK_AUTOMATION_DESTINATION", JSON.stringify(registry))
  })
}

function restrictSlack(key: string, team: string | undefined, channels: string | undefined) {
  return runInDurableObject(env.CONVERSATION.getByName(key), (instance) => {
    const bindings = Reflect.get(instance, "env")
    const previous = { team: Reflect.get(bindings, "SLACK_TEAM_ID"), channels: Reflect.get(bindings, "SLACK_ALLOWED_CHANNELS") }
    Reflect.set(bindings, "SLACK_TEAM_ID", team)
    Reflect.set(bindings, "SLACK_ALLOWED_CHANNELS", channels)
    return previous as { team?: string; channels?: string }
  })
}

function observableState(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => ({
    alarm: await state.storage.getAlarm(),
    records: Object.fromEntries(await state.storage.list()),
  }))
}

function mockSlack(options: {
  identity?: Record<string, unknown>
  permalink?: Record<string, unknown>
  redirect?: boolean
  beforePermalink?: () => Promise<void>
} = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    expect(url.origin).toBe("https://slack.com")
    expect(request.headers.get("authorization")).toBe(`Bearer ${botToken}`)
    expect(request.redirect).toBe("manual")
    if (url.pathname === "/api/auth.test") {
      expect(request.method).toBe("POST")
      if (options.redirect) return new Response(null, { status: 302, headers: { location: "https://wrong.example.test/data" } })
      return Response.json({
        ok: true, team_id: configuredThread.teamID, url: `${slackOrigin}/`, bot_id: "BDESTINATIONBOT", user_id: botUserID,
        team: "private-fixture-team-name", ...options.identity,
      })
    }
    expect(url.pathname).toBe("/api/chat.getPermalink")
    expect(request.method).toBe("GET")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      channel: configuredThread.channelID, message_ts: configuredThread.rootTs,
    })
    await options.beforePermalink?.()
    return Response.json({
      ok: true, channel: configuredThread.channelID, permalink: rootLink, text: "private-fixture-message-text",
      ...options.permalink,
    })
  })
}

async function savePausedRule(key: string, profileID: string) {
  const response = await api(key, "automation", {
    method: "PUT",
    body: {
      expectedRevision: null, expectedProfileID: profileID, expectedBindingID: null,
      task: "Summarize this synthetic workspace", localTime: "09:00", timeZone: "UTC", enabled: false,
    },
  })
  expect(response.status).toBe(200)
  return response.json<{ rule: { ruleID: string; revision: number } }>()
}

function expectSafeFailure(body: string) {
  expect(JSON.parse(body)).not.toHaveProperty("destination")
  for (const secret of [botToken, "private-fixture-team-name", "private-fixture-message-text", "private-slack-error"]) {
    expect(body).not.toContain(secret)
  }
}

afterEach(() => vi.restoreAllMocks())

describe("Work Slack automation destination verification", () => {
  it("returns only the configured thread and changes no Work state, alarm, or run", async () => {
    const key = defaultConversationKey("automation:slack-destination-exact")
    const { input } = await configure(key)
    const slack = mockSlack()
    const destination = { workspaceHost: configuredThread.workspaceHost, channelID: configuredThread.channelID,
      rootTs: configuredThread.rootTs, url: rootLink }
    const work = await api(key, "automation")
    expect(await work.json()).toMatchObject({ rule: null, runs: [], slackDestination: destination })
    const before = await observableState(key)

    const response = await api(key, route, { body: input })
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ destination })
    expect(slack).toHaveBeenCalledTimes(2)
    expect(await observableState(key)).toEqual(before)
    expect(before.alarm).toBeNull()
  })

  it("rejects unauthorized, unconfigured, and stale Work requests before reading Slack", async () => {
    const key = defaultConversationKey("automation:slack-destination-fenced")
    const otherKey = defaultConversationKey("automation:slack-destination-other")
    const { input, registry } = await configure(key)
    await installRegistry(otherKey, registry)
    const slack = mockSlack()

    expect((await api(key, route, { body: input, authenticated: false })).status).toBe(401)
    expect((await api(key, route)).status).toBe(405)
    expect((await api(otherKey, route, { body: input })).status).toBe(404)
    expect(await (await api(otherKey, "automation")).json()).not.toHaveProperty("slackDestination")
    expect((await api(key, route, { body: { ...input, extra: true } })).status).toBe(400)
    for (const staleInput of [
      { ...input, expectedProfileID: crypto.randomUUID() },
      { ...input, expectedBindingID: crypto.randomUUID() },
      { ...input, expectedDestinationURL: rootLink.replace("000100", "000200") },
    ]) {
      expect((await api(key, route, { body: staleInput })).status).toBe(409)
    }

    const { rule } = await savePausedRule(key, input.expectedProfileID)
    expect((await api(key, route, { body: input })).status).toBe(409)
    expect((await api(key, route, { body: {
      ...input, expectedRuleID: rule.ruleID, expectedRevision: rule.revision + 1,
    } })).status).toBe(409)
    expect(slack).not.toHaveBeenCalled()
  })

  it("honors the configured server team and channel allowlists before reading Slack", async () => {
    const key = defaultConversationKey("automation:slack-destination-server-scope")
    const { input } = await configure(key)
    const slack = mockSlack()
    const previous = await restrictSlack(key, "TOTHERTEAM", configuredThread.channelID)
    try {
      expect(await (await api(key, "automation")).json()).not.toHaveProperty("slackDestination")
      expect((await api(key, route, { body: input })).status).toBe(404)
      await restrictSlack(key, configuredThread.teamID, "COTHERCHANNEL")
      expect(await (await api(key, "automation")).json()).not.toHaveProperty("slackDestination")
      expect((await api(key, route, { body: input })).status).toBe(404)
      expect(slack).not.toHaveBeenCalled()
    } finally {
      await restrictSlack(key, previous.team, previous.channels)
    }
  })

  it.each(providerFailures)("fails closed for $label without leaking provider data", async ({ identity, permalink, redirect, calls }) => {
    const key = defaultConversationKey(`automation:slack-destination-${crypto.randomUUID()}`)
    const { input } = await configure(key)
    const slack = mockSlack({ identity, permalink, redirect })

    const response = await api(key, route, { body: input })
    expect(response.status).toBe(503)
    expectSafeFailure(await response.text())
    expect(slack).toHaveBeenCalledTimes(calls)
  })

  it.each([true, false])("rejects a stale request during lookup, provider success: %s", async (ok) => {
    const key = defaultConversationKey(`automation:slack-destination-concurrent-${ok}`)
    const { input } = await configure(key)
    const reachedPermalink = vi.fn()
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    mockSlack({ permalink: { ok }, beforePermalink: () => { reachedPermalink(); return gate } })
    const inFlight = api(key, route, { body: input })
    try {
      await vi.waitFor(() => expect(reachedPermalink).toHaveBeenCalledOnce())
      await savePausedRule(key, input.expectedProfileID)
    } finally {
      release()
    }
    const response = await inFlight
    expect(response.status).toBe(409)
    expectSafeFailure(await response.text())
  })
})
