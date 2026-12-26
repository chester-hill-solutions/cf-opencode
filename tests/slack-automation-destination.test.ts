import { destinationExpectation } from "../src/blood/api-slack-destination"
import { slackDestinationExpectation } from "../src/slack-automation-destination-contract"
import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { afterEach, expect, spyOn, test } from "bun:test"
import { resolveSlackDestination, slackDestinationView, verifySlackRoot } from "../src/slack-automation-destination"

const key = "a\\B:1._-"
const scope = { profileID: "p", bindingID: null }
const target = {
  conversationKey: key, ...scope, teamID: "T01", workspaceHost: "a-2.slack.com", channelID: "C01", rootTs: "1234567890.000010",
}
const url = "https://a-2.slack.com/archives/C01/p1234567890000010"
const identity = { ok: true, team_id: "T01", url: "https://a-2.slack.com/", user_id: "u", bot_id: "B01" }
const signal = new AbortController().signal

function resolve(value: unknown, env = {}) {
  return resolveSlackDestination({ key, env: {
    SLACK_AUTOMATION_DESTINATION: JSON.stringify(value), SLACK_BOT_TOKEN: "token", ...env,
  } }, scope)
}

test("strict destination fields, nullable binding and actor filters", () => {
  const result = resolve(Object.fromEntries(Object.entries(target).reverse()))
  expect(Object.keys(result?.target ?? {})).toEqual(Object.keys(target))
  expect(Object.keys(result?.view ?? {})).toEqual(["workspaceHost", "channelID", "rootTs", "url"])
  expect(result?.view.url).toBe(url)
  for (const field of Object.keys(target)) expect(resolve({ ...target, [field]: undefined })).toBeUndefined()
  for (const changes of [
    { extra: null }, { bindingID: "" }, { bindingID: "x" }, { teamID: "T1" }, { teamID: `T${"A".repeat(32)}` },
    { workspaceHost: "a-.slack.com" }, { workspaceHost: `${"a".repeat(64)}.slack.com` },
    { channelID: "C01\n" }, { rootTs: "1234567890x000010" }, { rootTs: 1 },
  ]) expect(resolve({ ...target, ...changes })).toBeUndefined()
  expect(resolve(target, { SLACK_TEAM_ID: "" })).toBeUndefined()
  expect(resolve(target, { SLACK_ALLOWED_CHANNELS: "C02" })).toBeUndefined()
  expect(resolve(target, { SLACK_ALLOWED_CHANNELS: " C01, C02" })?.target).toEqual(target)
  expect(slackDestinationView({ ...target, rootTs: "1.2.3" }).url).toEndWith("/p12.3")
  expect(slackDestinationView({ ...target, rootTs: "\ud800.1" }).url).toEndWith("/p\ud8001")
})

test("scope uses exact UTF-16 strings and the registry limit precedes parsing", () => {
  for (const profileID of ["😀".repeat(128), "\ud800", "😀".repeat(128) + "x"]) {
    const selected = { profileID, bindingID: " " }
    const raw = JSON.stringify({ ...target, ...selected })
    for (const size of [4096, 4097]) {
      const env = { SLACK_AUTOMATION_DESTINATION: raw.padEnd(size), SLACK_BOT_TOKEN: "t" }
      expect(resolveSlackDestination({ key, env }, selected)?.target.profileID)
        .toBe(size === 4096 && profileID.length <= 256 ? profileID : undefined)
    }
  }
})

const mockFetch = () => spyOn(globalThis, "fetch")
let slack: ReturnType<typeof mockFetch> | undefined
afterEach(() => { slack?.mockRestore() })

test("auth precedes exact permalink lookup and shares its signal", async () => {
  slack = mockFetch().mockResolvedValueOnce(Response.json({ ...identity, unused: "\ud800" }))
    .mockResolvedValueOnce(Response.json({ ok: true, channel: "C01", permalink: url, text: "ignored" }))
  expect(await verifySlackRoot(target, "token", "u", signal)).toBe(true)
  const [auth, link] = slack.mock.calls
  expect(String(auth?.[0])).toBe("https://slack.com/api/auth.test")
  expect(auth?.[1]).toMatchObject({ method: "POST", redirect: "manual", headers: { authorization: "Bearer token" } })
  expect(String(link?.[0])).toBe("https://slack.com/api/chat.getPermalink?channel=C01&message_ts=1234567890.000010")
  expect(link?.[1]?.method).toBe("GET")
  expect(link?.[1]?.signal).toBe(auth?.[1]?.signal)
})

test("bad identity stops immediately; transport and JSON failures reject", async () => {
  slack = mockFetch().mockResolvedValueOnce(Response.json({ ...identity, bot_id: "B1" }))
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(new Response(null, { status: 302 }))
    .mockResolvedValueOnce(new Response("{"))
  expect(await verifySlackRoot(target, "t", undefined, signal)).toBe(false)
  expect(await verifySlackRoot(target, "t", "other", signal)).toBe(false)
  await expect(verifySlackRoot(target, "t", "", signal)).rejects.toThrow("Slack metadata unavailable")
  await expect(verifySlackRoot(target, "t", "", signal)).rejects.toThrow(SyntaxError)
  expect(slack).toHaveBeenCalledTimes(4)
})

test("Slack destination comparison never retains bot tokens in reusable Wasm memory", () => {
  const marker = crypto.randomUUID()
  const before = { token: marker, target, botUserID: "UBOT" }
  expect(backend.automationsDestinationSame(before, { ...before })).toBe(true)
  expect(backend.automationsDestinationSame(before, { ...before, token: marker + "2" })).toBe(false)
  expect(before.token).toBe(marker)
  expect(Buffer.from(wasm.memory.buffer).includes(marker)).toBe(false)
  expect(backend.automationsDestinationSame(before, { target, botUserID: "UBOT" })).toBe(false)
  expect(Buffer.from(wasm.memory.buffer).includes(marker)).toBe(false)
})

test("Slack destination JSON inputs match the public strict schema", () => {
  const row = { expectedProfileID: "p", expectedBindingID: null, expectedRuleID: null,
    expectedRevision: null, expectedDestinationURL: "" }
  for (const key of [...Object.keys(row), "extra"]) {
    for (const value of [null, {}, [], true, -1, 0, 1, 0.5, 2 ** 53 - 1, 2 ** 53, "", "x", "\ud800",
      "😀".repeat(128), "x".repeat(257), "x".repeat(512), "x".repeat(513), undefined]) {
      const input: unknown = JSON.parse(JSON.stringify({ ...row, [key]: value }))
      expect(destinationExpectation(input)).toBe(slackDestinationExpectation.safeParse(input).success)
    }
  }
})
