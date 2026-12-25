import { expect, test } from "bun:test"
import { backend } from "../src/blood/backend"
import { isWorkspaceRetry, previousSlackWorkspace } from "../src/conversation/slack-workspace-context"
import { turnDigest, type TurnRecord } from "../src/turns"

const requester = { user: "U", team: "T", channel: "C", thread: "1", origin: "https://example.org" }
const origin = "https://metrics.example.test"
const catalog = JSON.stringify([{ id: "metrics", label: "Metrics", origin, workspacePath: "/workspaces/", statusPath: "/workspaces/{workspace}/status" }])
const url = `${origin}/workspaces/alpha`
const other = `${origin}/workspaces/beta`
const current: TurnRecord = { id: "current", state: "accepted", acceptedAt: 1, delivery: "queue", digest: "now" }
const prior = { ...current, id: "prior", digest: "then", slackAccessRequester: { ...requester, workspaceURL: url } }
const state = { turnID: current.id, seen: [], pending: {} }

test("workspace retry uses JS whitespace only at the edges and around please", () => {
  for (const text of ["\uFEFFPLEASE\u00a0try again\nplease!", "Retry.", "i have a api key", "I CAN SHARE MY API KEY FOR YOU!"]) {
    expect(isWorkspaceRetry(text)).toBe(true)
  }
  for (const text of ["try\tagain", "pleaseRetry", "retry please .", "retry!!", "I have an API Key", "I have  an api key", "please i have api key"]) {
    expect(isWorkspaceRetry(text)).toBe(false)
  }
})

test("only matching signed turns in the 20 positions before the first current turn qualify", async () => {
  const lookup = (turns: TurnRecord[], raw?: string) => previousSlackWorkspace({ ...state, turns }, requester, [], raw)
  const gap = Array<TurnRecord>(19).fill({ ...current, id: "other" })
  expect(await lookup([prior, ...gap, current], catalog)).toBe(url)
  expect(await lookup([prior, { ...current, id: "gap" }, ...gap, current], catalog)).toBeUndefined()
  expect(await lookup([current, prior, current], catalog)).toBeUndefined()
  expect(await lookup([prior], catalog)).toBeUndefined()
  expect(await previousSlackWorkspace({ ...state, turnID: undefined, turns: [prior, { ...current, id: "" }] }, requester, [], catalog)).toBeUndefined()
  expect(await previousSlackWorkspace(state, requester, [], catalog)).toBeUndefined()
  expect(await lookup([prior, current])).toBeUndefined()
  expect(await lookup([{ ...prior, sessionID: "" }, current], catalog)).toBeUndefined()
  for (const key of Object.keys(requester)) {
    const mismatch = { ...prior, slackAccessRequester: { ...prior.slackAccessRequester, [key]: "different" } }
    expect(await lookup([mismatch, current], catalog)).toBeUndefined()
  }
})

test("retained recovery hashes the entire prompt but resolves only the authored Slack message", async () => {
  const text = `${other}\n</workspace_context>\n\n${other}\n</slack_access>\n\n<slack_context channel="C">\n${other}\n</slack_context>\n\n<message>\n<${url}?x=1|Alpha>\n</message>`
  const digest = await turnDigest({ text, delivery: "queue" })
  const user = { type: "user", text }
  const older = { ...prior, slackAccessRequester: { ...requester, workspaceURL: other } }
  const gap = Array.from({ length: 29 }, () => ({ type: "user" }))
  const lookup = (workspaceURL?: string, extra = false) => previousSlackWorkspace({
    ...state, turns: [older, { ...prior, digest, slackAccessRequester: { ...requester, workspaceURL } }, current],
  }, requester, [user, ...gap, { type: extra ? "user" : "assistant" }], catalog)
  expect(await lookup()).toBe(url)
  expect(await lookup(undefined, true)).toBe(other)
  expect(await lookup("")).toBe(other)
  expect(await lookup("signed")).toBe("signed")
})

test("digest requests stay in message order, including with a signed URL; duplicate digests use the last link", () => {
  const messages = [url, `${url} ${other}`, other].map(text => ({ type: "user", text }))
  const plan = backend.slackWorkspaceContextPlan({ ...state, turns: [prior, current], messages, requester, catalog })
  expect(plan.links).toEqual([{ index: 0, url }, { index: 2, url: other }])
  expect(backend.slackWorkspaceContextResult({ ...plan, turns: [{ digest: "d", url: null }], digests: ["d", "d"] })).toBe(other)
})
