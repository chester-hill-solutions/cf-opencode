import { afterEach, mock, expect, spyOn, test } from "bun:test"
import type { SlackEventEnvelope } from "../src/adapters/slack"

// Load the Worker route graph at runtime; the Bun suite uses Bun's fetch types.
const { acknowledgeSlackReceipt: receipt } = await import("../src/slack-receipt" as string) as {
  acknowledgeSlackReceipt(env: ReturnType<typeof setup>["env"], key: string, event: NonNullable<SlackEventEnvelope["event"]>): Promise<void>
}

const thread = { channel: "C", ts: "2", thread_ts: "1", text: "hello" }
const mention = { ...thread, type: "app_mention" }
afterEach(() => mock.restore())

function setup() {
  const engagement = { fetch: async () => new Response(null, { status: 204 }) }
  const env = { SLACK_BOT_TOKEN: "secret", CONVERSATION: { getByName: () => engagement } }
  const lookup = spyOn(engagement, "fetch")
  const post = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
  const log = spyOn(console, "log").mockImplementation(() => {})
  return { env, lookup, post, log }
}

test("missing prerequisites short-circuit before trim; blank messages skip engagement", async () => {
  const { env, lookup, post, log } = setup()
  const malformed = { ...mention, get text(): string { throw new TypeError("bad text") } }
  await receipt({ ...env, SLACK_BOT_TOKEN: "" }, "key", malformed)
  await expect(receipt(env, "key", malformed)).rejects.toThrow("bad text")
  await receipt(env, "key", { ...thread, text: "\uFEFF \n", files: [] })
  expect(lookup).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
  expect(log).not.toHaveBeenCalled()
})

test("mentions and file-only DMs bypass engagement and react to the original timestamp", async () => {
  const { env, lookup, post, log } = setup()
  post.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ error: "already_reacted" }))
  await receipt(env, "key", {
    ...mention,
    get files(): never { throw new Error("unexpected files read") },
    get thread_ts(): never { throw new Error("unexpected thread read") },
  })
  await receipt(env, "key", { ...thread, channel_type: "im", text: "", files: [{}] })
  expect(lookup).not.toHaveBeenCalled()
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[1]).toEqual(["https://slack.com/api/reactions.add", expect.objectContaining({
    method: "POST", redirect: "manual", body: JSON.stringify({ channel: "C", timestamp: "2", name: "eyes" }),
  })])
  expect(log).not.toHaveBeenCalled()
})

test("only 204 permits thread reactions; probe failures log without status", async () => {
  let cancelled = false
  const { env, lookup, post, log } = setup()
  lookup.mockResolvedValueOnce(new Response(new ReadableStream({ cancel() { cancelled = true } })))
    .mockRejectedValueOnce(new Error("offline"))
  await receipt(env, "key", thread)
  expect(cancelled).toBe(true)
  await receipt(env, "key", thread)
  expect(post).not.toHaveBeenCalled()
  expect(log).toHaveBeenCalledTimes(1)
  expect(JSON.parse(log.mock.calls[0]?.[0])).toEqual({ at: expect.any(String), event: "slack.receipt_failed" })
  post.mockResolvedValueOnce(Response.json({ ok: true }))
  await receipt(env, "key", thread)
  expect(post).toHaveBeenCalledTimes(1)
})

test("only parsed failures include HTTP status, even for duplicate reactions", async () => {
  const { env, post, log } = setup()
  post.mockResolvedValueOnce(Response.json({ error: "already_reacted" }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ok: "true" }))
    .mockResolvedValueOnce(new Response("invalid"))
  for (let i = 0; i < 4; i++) await receipt(env, "key", mention)
  expect(log.mock.calls.map(([line]) => JSON.parse(line).status)).toEqual([429, 200, undefined, undefined])
})
