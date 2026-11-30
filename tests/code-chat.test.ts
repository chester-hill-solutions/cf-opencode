import { afterEach, describe, expect, test } from "bun:test"
import { codeChatChannel, codeChatText, postCodeChat, truncateMessage } from "../src/code-chat"

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const TOKEN = "xoxb-synthetic-token"

describe("comment conversion", () => {
  test("strips the marker and converts headings, bold, and links", () => {
    const comment = [
      "<!-- issue-triage:v1 -->",
      "## Triage",
      "",
      "**Summary** Status stays pending.",
      "",
      "### Relevant code",
      "",
      "- [`app/a.ts:1-2`](https://github.com/acme/widget/blob/sha/app/a.ts#L1-L2) — holds the write",
      "",
      "### Suggested next step",
      "",
      "Trace the write.",
    ].join("\n")
    const text = codeChatText(comment)
    expect(text).not.toContain("<!--")
    expect(text.startsWith("*Triage*")).toBe(true)
    expect(text).toContain("*Summary* Status stays pending.")
    expect(text).toContain("*Relevant code*")
    expect(text).toContain("<https://github.com/acme/widget/blob/sha/app/a.ts#L1-L2|`app/a.ts:1-2`>")
  })

  test("keeps a message within Slack's practical limit", () => {
    expect(truncateMessage("short")).toBe("short")
    const long = truncateMessage("x".repeat(4_000))
    expect(long.length).toBe(3_500)
    expect(long.endsWith("…")).toBe(true)
  })
})

describe("channel delivery", () => {
  test("uses a channel id directly and posts the text", async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return Response.json({ ok: true })
    }) as typeof fetch
    expect(await codeChatChannel({ CODE_CHAT_CHANNEL: "C0123456789", SLACK_BOT_TOKEN: TOKEN })).toBe("C0123456789")
    expect(await postCodeChat({ CODE_CHAT_CHANNEL: "C0123456789", SLACK_BOT_TOKEN: TOKEN }, "hello")).toBe(true)
    expect(calls[0]?.url).toBe("https://slack.com/api/chat.postMessage")
    expect(calls[0]?.body).toMatchObject({ channel: "C0123456789", text: "hello", unfurl_links: false })
  })

  test("resolves a channel name once", async () => {
    let lookups = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      lookups++
      expect(String(input)).toContain("conversations.list")
      return Response.json({ ok: true, channels: [{ id: "C0987654321", name: "code-chat" }] })
    }) as typeof fetch
    const env = { CODE_CHAT_CHANNEL: "code-chat", SLACK_BOT_TOKEN: TOKEN }
    expect(await codeChatChannel(env)).toBe("C0987654321")
    expect(await codeChatChannel(env)).toBe("C0987654321")
    expect(lookups).toBe(1)
  })

  test("does nothing without a token, a channel, or Slack's ok", async () => {
    expect(await postCodeChat({ CODE_CHAT_CHANNEL: "code-chat" }, "x")).toBe(false)
    expect(await postCodeChat({ SLACK_BOT_TOKEN: TOKEN }, "x")).toBe(false)
    globalThis.fetch = (async () => Response.json({ ok: false, error: "channel_not_found" })) as unknown as typeof fetch
    expect(await postCodeChat({ CODE_CHAT_CHANNEL: "C0123456789", SLACK_BOT_TOKEN: TOKEN }, "x")).toBe(false)
  })

  test("refuses a malformed channel name rather than calling Slack", async () => {
    let calls = 0
    globalThis.fetch = (async () => { calls++; return Response.json({ ok: true }) }) as unknown as typeof fetch
    expect(await codeChatChannel({ CODE_CHAT_CHANNEL: "#code-chat", SLACK_BOT_TOKEN: TOKEN })).toBeUndefined()
    expect(calls).toBe(0)
  })
})
