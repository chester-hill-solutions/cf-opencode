import { expect, test } from "bun:test"
import { slackHistorySource } from "../src/slack-history-source"

const namespace = "tenant:alpha-1:agent:assistant_2:"
const key = namespace + "C1:10.1"
const event = { type: "app_mention", channel: "C1", user: "U1", ts: "10.1", text: "private request" }
const input = { eventID: "Ev-42", teamID: "T1", appUrl: "https://example.test", replyTs: event.ts, event }
const source = { key, teamID: "T1", user: "U1", channel: "C1", eventID: "Ev-42", ts: "10.1", isDm: false }

test("the reply target alone does not turn a channel mention into a thread event", () => {
  expect(slackHistorySource(key, input)).toStrictEqual(source)
  const root = { ...event, thread_ts: event.ts }
  expect(slackHistorySource(key, { ...input, event: root })).toStrictEqual({ ...source, threadTs: event.ts })
})

test("a thread reply keeps its own timestamp and only the original root, without raw event data", () => {
  const reply = {
    ...event, type: "message", ts: "10.100000000000000001", thread_ts: event.ts, subtype: "file_share",
    files: [{ id: "F1", url_private: "https://example.test/private" }],
  }
  const request = { ...input, event: reply }
  expect(slackHistorySource(key, request)).toStrictEqual({ ...source, ts: reply.ts, threadTs: event.ts })
  expect(slackHistorySource(namespace + "C1:" + reply.ts, request)).toBeUndefined()
  expect(slackHistorySource(key, { ...request, replyTs: reply.ts })).toBeUndefined()
  expect(slackHistorySource(key, { ...request, event: { ...reply, ts: "10.099999999999999999" } })).toBeUndefined()
})

test("DM ownership is independent of an actual thread and never inferred from a reply target", () => {
  const owner = namespace + "D1:dm"
  const dm = { ...event, channel: "D1", user: "W2", channel_type: "im", type: "message" }
  const request = { ...input, replyTs: undefined, event: dm }
  const expected = { ...source, key: owner, channel: "D1", user: "W2", isDm: true }
  expect(slackHistorySource(owner, request)).toStrictEqual(expected)
  expect(slackHistorySource(owner, { ...request, event: { ...dm, thread_ts: "9" } })).toStrictEqual({ ...expected, threadTs: "9" })
  expect(slackHistorySource(namespace + "D1:10.1", request)).toBeUndefined()
  expect(slackHistorySource(owner, { ...request, replyTs: "10.1" })).toBeUndefined()
  expect(slackHistorySource(owner, { ...request, event: { ...dm, channel_type: "channel" } })).toBeUndefined()
})

test("requires the entire namespaced owner, including exact timestamp spelling", () => {
  for (const owner of [
    undefined, "C1:10.1", "tenant::agent:assistant_2:C1:10.1", namespace + "extra:C1:10.1",
    key + ":extra", namespace + "C2:10.1", namespace + "C1:dm", namespace + "C1:10.10",
  ]) expect(slackHistorySource(owner, input)).toBeUndefined()
})

test("missing or inconsistent event identity cannot be reconstructed from the route", () => {
  for (const change of [
    { eventID: undefined }, { eventID: "slack:C1:10.1" }, { teamID: undefined }, { teamID: "U1" },
    { replyTs: undefined }, { replyTs: "10.10" },
  ]) expect(slackHistorySource(key, { ...input, ...change })).toBeUndefined()
  for (const change of [
    { user: undefined }, { user: "T1" }, { channel_type: "im" }, { type: "message" },
    { bot_id: "B1" }, { subtype: "message_changed" }, { subtype: "file_share" },
  ]) expect(slackHistorySource(key, { ...input, event: { ...event, ...change } })).toBeUndefined()
})

test("matching strings cannot make invalid timestamps eligible", () => {
  for (const ts of ["", "0.00", "1e2", "1.", "-2", "1.2.3", "1".repeat(33)]) {
    const owner = namespace + "C1:" + ts
    expect(slackHistorySource(owner, { ...input, replyTs: ts, event: { ...event, ts } })).toBeUndefined()
    expect(slackHistorySource(owner, { ...input, replyTs: ts, event: { ...event, thread_ts: ts } })).toBeUndefined()
  }
})
