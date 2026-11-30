import { describe, expect, test } from "bun:test"
import type { Env } from "../src/env"
import { wantsReply } from "../src/slack-ingress"

const CHANNEL = "C0CFT4X2NQG"
const BOT = "UBOT"
const configured = { CODE_CHAT_CHANNEL: CHANNEL, SLACK_BOT_USER_ID: BOT } as unknown as Env

function event(overrides: Record<string, unknown> = {}) {
  return { type: "message", channel: "C0OTHER0000", ts: "1.1", ...overrides }
}

describe("who gets a reply", () => {
  test("a plain message in the code channel is work", () => {
    expect(wantsReply(event({ channel: CHANNEL }), configured)).toBe(true)
    expect(wantsReply(event({ channel: CHANNEL, thread_ts: "9.9" }), configured)).toBe(true)
  })

  test("a plain message in another channel is not", () => {
    expect(wantsReply(event(), configured)).toBe(false)
  })

  test("DMs and mentions work anywhere", () => {
    expect(wantsReply(event({ channel_type: "im" }), configured)).toBe(true)
    expect(wantsReply(event({ type: "app_mention", text: `<@${BOT}> hello` }), configured)).toBe(true)
  })

  test("a threaded follow-up works, unless it already mentions the bot", () => {
    expect(wantsReply(event({ thread_ts: "9.9", text: "and then?" }), configured)).toBe(true)
    expect(wantsReply(event({ thread_ts: "9.9", text: `<@${BOT}> and then?` }), configured)).toBe(false)
  })

  test("an unconfigured code channel keeps the old behaviour", () => {
    expect(wantsReply(event({ channel: CHANNEL }), { SLACK_BOT_USER_ID: BOT } as unknown as Env)).toBe(false)
  })

  test("non-message events never start work", () => {
    expect(wantsReply(event({ type: "reaction_added", channel: CHANNEL }), configured)).toBe(false)
  })
})
