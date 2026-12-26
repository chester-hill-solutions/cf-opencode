import { describe, expect, test } from "bun:test"
import { slackNotice } from "../src/slack-notices"
import {
  chunkText,
  formatSlackContext,
  formatSlackHistory,
  mrkdwnEscape,
  stripSlackMention,
  verifySlackSignature,
} from "../src/adapters/slack"
import { parseSlackCommand } from "../src/slack-command-format"

async function sign(secret: string, timestamp: string, body: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  return "v0=" + Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("")
}

describe("verifySlackSignature", () => {
  const secret = "test-signing-secret"
  const body = JSON.stringify({ type: "event_callback" })
  const timestamp = "1700000000"

  test("accepts a valid signature", async () => {
    const signature = await sign(secret, timestamp, body)
    expect(
      await verifySlackSignature({ signingSecret: secret, timestamp, signature, body, now: 1700000000_000 }),
    ).toBe(true)
  })

  test("rejects a tampered body", async () => {
    const signature = await sign(secret, timestamp, body)
    expect(
      await verifySlackSignature({
        signingSecret: secret,
        timestamp,
        signature,
        body: body + " ",
        now: 1700000000_000,
      }),
    ).toBe(false)
  })

  test("rejects a stale timestamp", async () => {
    const signature = await sign(secret, timestamp, body)
    expect(
      await verifySlackSignature({
        signingSecret: secret,
        timestamp,
        signature,
        body,
        now: 1700000000_000 + 10 * 60_000,
      }),
    ).toBe(false)
  })

  test("rejects missing headers", async () => {
    expect(await verifySlackSignature({ signingSecret: secret, timestamp: null, signature: null, body })).toBe(false)
  })
})

describe("text helpers", () => {
  test("chunkText splits long input", () => {
    const chunks = chunkText("word ".repeat(2000), 1000)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(1000)
  })

  test("formatSlackContext skips bots and the answered message", () => {
    const context = formatSlackContext(
      [
        { user: "U1", text: "earlier", ts: "1" },
        { bot_id: "B1", text: "bot", ts: "2" },
        { user: "U2", text: "current", ts: "3" },
      ],
      { botUserId: "UBOT", excludeTs: "3" },
    )
    expect(context).toBe("<@U1>: earlier")
  })

  test("unscoped formatSlackContext still omits only the exact trigger timestamp", () => {
    expect(formatSlackContext([
      { channel: "C1", text: "undated" },
      { ts: "9", edited: { ts: "11" }, text: "edited" },
      { channel: "C2", ts: "10", text: "trigger" },
      { channel: "C2", ts: "11", text: "later" },
    ], { botUserId: "UBOT", excludeTs: "10" })).toBe("someone: undated\nsomeone: edited\nsomeone: later")
  })

  test("mrkdwnEscape escapes the three characters", () => {
    expect(mrkdwnEscape("a & <b>")).toBe("a &amp; &lt;b&gt;")
  })
})

test("Slack notice preserves plain UTF-16 text and escapes the mrkdwn section", () => {
  const notice = slackNotice("~d800<&\ud800", "🍁", "~\udfff")
  expect(notice).toEqual({
    text: "~d800<&\ud800. 🍁 ~\udfff",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "*~d800&lt;&amp;�*\n🍁" } },
      { type: "context", elements: [{ type: "plain_text", text: "~\udfff" }] },
    ],
  })
})

describe("formatSlackHistory", () => {
  const channel = { channel: "C1", botUserId: "UBOT", excludeTs: "10.1" }
  const thread = { ...channel, threadTs: "9.5" }

  test("does not reintroduce memory commands as quoted history", () => {
    const rows = [
      { ts: "1", text: "!remember owner-454" },
      { ts: "2", text: "<@UBOT> !REMEMBER team shared-454" },
      { ts: "3", text: "!forget 1 confirm private-id" },
      { ts: "4", text: "ordinary message" },
    ]
    expect(formatSlackHistory(rows, channel)).toEqual({ text: "someone: ordinary message", partial: false })
  })

  test.each(["", "UNEW"])("ignores historical command mentions with current bot %s", botUserId => {
    const rows = [
      { ts: "9.5", text: "<@UOLD> !remember team removed-marker" },
      { ts: "9.6", text: "<@UOLD|previous>\n!REMEMBER personal-marker" },
      { ts: "9.7", text: "<@UOLD> <@UOTHER> !forget 1 confirm private-id" },
      { ts: "9.8", text: "<@UOLD> please explain !remember" },
      { ts: "9.9", text: "<@UOLD> !remembered yesterday" },
    ]
    for (const scope of [channel, thread]) {
      expect(formatSlackHistory(rows, { ...scope, botUserId })).toEqual({
        text: "someone: <@UOLD> please explain !remember\nsomeone: <@UOLD> !remembered yesterday", partial: false,
      })
    }
  })

  test.each(["!remember team marker", "!REMEMBER private", "!memory", "!forget team 1 confirm note-id", "!forget 1"])(
    "excludes every live mention position in %s from both history windows", command => {
      const parsed = parseSlackCommand(command)
      expect(parsed).toBeDefined()
      for (let at = 0; at <= command.length; at++) {
        const text = command.slice(0, at) + "<@UOLD>" + command.slice(at)
        expect(parseSlackCommand(stripSlackMention(text, "UOLD"))).toEqual(parsed)
        for (const botUserId of ["", "UNEW", "UOLD"]) {
          for (const scope of [channel, thread]) {
            expect(formatSlackHistory([{ ts: "9.6", text }], { ...scope, botUserId })).toEqual({ text: "", partial: false })
          }
        }
      }
    },
  )

  test("keeps live targeting exact and preserves prose containing mention-split command examples", () => {
    const command = "!rem<@UOLD>ember<@UOLD> marker"
    for (const bot of [undefined, "UNEW"]) {
      expect(parseSlackCommand(stripSlackMention(command, bot))).toBeUndefined()
    }
    const text = "Explain " + command
    expect(formatSlackHistory([{ ts: "9.6", text }], channel).text).toBe("someone: " + text)
  })

  test("compares seconds and fractions exactly, excluding equivalent timestamps and later messages", () => {
    const rows = [
      { ts: "9.999", text: "first" },
      { ts: "10.099999999999999999", text: "second" },
      { ts: "10.1", text: "trigger" },
      { ts: "010.100", text: "same" },
      { ts: "10.100000000000000001", text: "future" },
    ]
    expect(formatSlackHistory(rows, channel)).toEqual({ text: "someone: first\nsomeone: second", partial: false })
    expect(rows[0]?.text).toBe("first")
  })

  test("only includes wording known to predate the trigger, including edits on thread roots", () => {
    const safe = { ts: "9.5", edited: { ts: "10.099999999999999999" }, text: "prior" }
    expect(formatSlackHistory([safe], thread)).toEqual({ text: "someone: prior", partial: false })
    for (const edited of [null, {}, { ts: "invalid" }, { ts: "9.499999999999999999" }, { ts: "10.100" }, { ts: "10.100000000000000001" }, { ts: "11" }]) {
      const updated = { ts: "9.5", edited, text: "unverified" }
      expect(formatSlackHistory([updated], thread)).toEqual({ text: "", partial: true })
      expect(formatSlackHistory([safe, { ...updated, ts: "9.6" }], channel)).toEqual({ text: "someone: prior", partial: true })
      expect(formatSlackHistory([{ ...updated, ts: "10.2" }], channel)).toEqual({ text: "", partial: false })
    }
  })

  test("accepts an earlier thread root and replies, including omitted scope fields", () => {
    const rows = [
      { ts: "9.5", user: "U1", text: "root" },
      { ts: "9.6", channel: "C1", thread_ts: "9.5", text: " one\n two " },
      { ts: "10", text: "three" },
      { ts: "10.10", thread_ts: "9.5", text: "trigger" },
      { ts: "10.2", thread_ts: "9.5", text: "future" },
    ]
    expect(formatSlackHistory(rows, thread)).toEqual({
      text: "<@U1>: root\nsomeone: one two\nsomeone: three", partial: false,
    })
    expect(formatSlackHistory(rows, { ...thread, excludeTs: "9.5" })).toEqual({ text: "", partial: false })
  })

  test("drops cross-channel, cross-thread and pre-root rows while retaining safe history", () => {
    const rows = [
      { ts: "9", thread_ts: "9.5", text: "too early" },
      { ts: "9.5", thread_ts: "8", text: "wrong root" },
      { ts: "9.6", thread_ts: "9.50", text: "wrong thread" },
      { ts: "9.7", channel: "C2", text: "wrong channel" },
      { ts: "10", text: "safe" },
    ]
    expect(formatSlackHistory(rows, thread)).toEqual({ text: "someone: safe", partial: true })
    expect(formatSlackHistory([
      { ts: "9", thread_ts: "9", text: "top-level" },
      { ts: "10", thread_ts: "9", text: "reply" },
    ], channel)).toEqual({ text: "someone: top-level", partial: true })
  })

  test("valid empty, whitespace, omitted text and intentional exclusions are complete", () => {
    expect(formatSlackHistory([], channel)).toEqual({ text: "", partial: false })
    expect(formatSlackHistory([
      { ts: "1" }, { ts: "2", text: " \t " }, { ts: "3", bot_id: "B1", text: "bot" },
      { ts: "4", user: "UBOT", text: "self" }, { ts: "5", subtype: "message_changed", text: "edit" },
    ], channel)).toEqual({ text: "", partial: false })
  })

  test("a malformed trigger or thread boundary cannot admit any context", () => {
    const rows = [{ ts: "1", text: "untrusted" }]
    for (const invalid of ["", "-1", "1e2", "1.", ".5", " 10", "10\n"]) {
      expect(formatSlackHistory(rows, { ...channel, excludeTs: invalid })).toEqual({ text: "", partial: true })
      expect(formatSlackHistory([{ ts: invalid, text: "bad" }], channel)).toEqual({ text: "", partial: true })
    }
    expect(formatSlackHistory(rows, { ...channel, threadTs: "invalid" })).toEqual({ text: "", partial: true })
    expect(formatSlackHistory(rows, { ...channel, threadTs: "11" })).toEqual({ text: "", partial: true })
  })

  test("malformed Slack rows never become context or masquerade as successful empty history", () => {
    const rows = JSON.parse('[null,42,[],{},{"ts":2,"text":"numeric"},{"text":"missing"},{"ts":"3","text":42},{"ts":"4","user":{},"text":"invalid"},{"ts":"5","bot_id":false,"text":"invalid"}]')
    for (const row of rows) {
      expect(formatSlackHistory([row], channel)).toEqual({ text: "", partial: true })
    }
    expect(formatSlackHistory([...rows, { ts: "9", text: "safe" }], channel)).toEqual({ text: "someone: safe", partial: true })
  })

  test("marks per-message clipping only after whitespace normalization exceeds 500 characters", () => {
    const text = "x".repeat(500)
    const exact = { text: "someone: " + text, partial: false }
    expect(formatSlackHistory([{ ts: "9", text: "  " + text + "  " }], channel)).toEqual(exact)
    expect(formatSlackHistory([{ ts: "9", text: text + "!" }], channel)).toEqual({ ...exact, partial: true })
  })

  test("counts labels and separators in the 3000-character ceiling, keeping newest complete lines", () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({
      ts: String(i + 1), user: "U", text: String(i).repeat(i === 0 ? 494 : 493),
    }))
    const text = rows.map(row => "<@U>: " + row.text).join("\n")
    expect(text.length).toBe(3000)
    expect(formatSlackHistory(rows, channel)).toEqual({ text, partial: false })
    expect(formatSlackHistory([{ ts: "0", text: "older" }, ...rows], { ...channel, maxChars: 4000 }))
      .toEqual({ text, partial: true })
    expect(formatSlackHistory(rows, { ...channel, maxChars: 499 })).toEqual({ text: "<@U>: " + "5".repeat(493), partial: true })
    expect(formatSlackHistory(rows, { ...channel, maxChars: 498 })).toEqual({ text: "", partial: true })
  })
})
