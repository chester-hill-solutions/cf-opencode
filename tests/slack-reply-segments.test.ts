import { describe, expect, it } from "bun:test"
import {
  MAX_SLACK_REPLY_BYTES,
  MAX_SLACK_REPLY_SEGMENT_CHARS,
  MAX_SLACK_REPLY_SEGMENT_BYTES,
  MAX_SLACK_REPLY_SEGMENTS,
  prepareSlackReplySegments,
  SLACK_REPLY_TOO_LARGE_FALLBACK,
} from "../src/conversation/slack-reply-segments"

describe("Slack reply segment preparation", () => {
  it("keeps supported raw text and preserves ordered whitespace across chunks", () => {
    const text = `E17_START\n${"word  ".repeat(2_400)}E17_END`
    const result = prepareSlackReplySegments(text)
    expect(result.text).toBe(text)
    expect(result.segments.length).toBeGreaterThan(1)
    expect(result.segments.every(segment => segment.length <= MAX_SLACK_REPLY_SEGMENT_CHARS)).toBe(true)
    expect(result.segments.join("")).toBe(text)
    expect(result.segments[0]).toContain("E17_START")
    expect(result.segments.at(-1)).toContain("E17_END")
  })

  it("starts a fresh segment at a line boundary when the whole line fits there", () => {
    const first = `${"A".repeat(2000)}\n`
    const second = `${"B".repeat(2000)}\n`
    const result = prepareSlackReplySegments(first + second)
    expect(result.segments).toEqual([first, second])
    expect(result.segments.join("")).toBe(first + second)
  })

  it("splits beside a surrogate pair instead of falling back or splitting the pair", () => {
    const text = `${"A".repeat(MAX_SLACK_REPLY_SEGMENT_CHARS - 1)}🙂`
    const result = prepareSlackReplySegments(text)
    expect(result.text).toBe(text)
    expect(result.segments).toHaveLength(2)
    expect(result.segments.join("")).toBe(text)
    expect(result.segments[0]?.endsWith("\ud83d")).toBe(false)
    expect(result.segments[1]?.startsWith("\ude42")).toBe(false)
  })

  it("reopens language and tilde fences after a split and ignores fence-like mid-line text", () => {
    const backtickText = "```typescript\n" + "const marker = 'E17'; // literal ``` token\n".repeat(180) + "```\n"
    const tildeText = "~~~json\n" + '{"marker":"E17"}\n'.repeat(300) + "~~~\n"
    for (const [text, opening] of [[backtickText, "```typescript\n"], [tildeText, "~~~json\n"]] as const) {
      const result = prepareSlackReplySegments(text)
      expect(result.text).toBe(text)
      expect(result.segments.length).toBeGreaterThan(1)
      expect(result.segments.every(segment => segment.length <= MAX_SLACK_REPLY_SEGMENT_CHARS)).toBe(true)
      expect(result.segments.every(segment => segment.startsWith(opening))).toBe(true)
      expect(result.segments.every(segment => /(?:```|~~~)\r?\n?$/.test(segment))).toBe(true)
      expect(result.segments.join("")).toContain("E17")
    }
  })

  it("reopens long code fences and keeps CRLF and surrogate boundaries intact", () => {
    const longFence = ["```js", "x".repeat(10_000), "```"].join("\n")
    const crlfFence = ["~~~text", "y".repeat(10_000), "~~~"].join("\r\n")
    for (const text of [longFence, crlfFence]) {
      const result = prepareSlackReplySegments(text)
      expect(result.text).toBe(text)
      expect(result.segments.length).toBeGreaterThan(1)
      expect(result.segments.every(segment => segment.length <= MAX_SLACK_REPLY_SEGMENT_CHARS)).toBe(true)
      expect(result.segments.every(segment => segment.endsWith("```") || segment.endsWith("~~~"))).toBe(true)
    }
    const pairText = `${"A".repeat(3899)}🙂`
    const pair = prepareSlackReplySegments(pairText)
    expect(pair.segments.join("")).toBe(pairText)
    const crlfText = `${"A".repeat(3899)}\r\nrest`
    expect(prepareSlackReplySegments(crlfText).segments.join("")).toBe(crlfText)
  })

  it("does not let a hard split turn a mid-line code fence into a closer before a mention-like literal", () => {
    const text = ["```js", `${"x".repeat(3890)}\`\`\``, "<@U123>", "```"].join("\n")
    const result = prepareSlackReplySegments(text)
    expect(result.text).toBe(text)
    expect(result.segments.length).toBeGreaterThan(1)
    expect(result.segments.every(segment => segment.startsWith("```js\n"))).toBe(true)
    expect(result.segments.some(segment => segment.includes("x```\n<@U123>\n```"))).toBe(true)
  })

  it("neutralizes Slack notification syntax without altering ordinary Markdown or fenced literals", () => {
    const text = "*bold* [link](https://example.test) <@U123ABC> <!here> <!channel> <!date^123^{date_short}|today>\n```text\n<@U456DEF> <!everyone>\n```"
    const result = prepareSlackReplySegments(text)
    expect(result.text).toBe(text)
    expect(result.segments).toHaveLength(1)
    expect(result.segments[0]).toContain("*bold* [link](https://example.test)")
    expect(result.segments[0]).toContain("&lt;@U123ABC> &lt;!here> &lt;!channel> &lt;!date^123^{date_short}|today>")
    expect(result.segments[0]).toContain("```text\n<@U456DEF> <!everyone>\n```")
  })

  it("returns the bounded Work fallback above the raw byte envelope and for blank-only delivery", () => {
    const supported = "A".repeat(MAX_SLACK_REPLY_BYTES)
    const exact = prepareSlackReplySegments(supported)
    expect(exact.text).toBe(supported)
    expect(exact.segments.length).toBeLessThanOrEqual(MAX_SLACK_REPLY_SEGMENTS)
    expect(exact.segments.reduce((bytes, segment) => bytes + new TextEncoder().encode(segment).byteLength, 0)).toBeLessThanOrEqual(MAX_SLACK_REPLY_SEGMENT_BYTES)
    expect(exact.segments.join("")).toBe(supported)

    const over = prepareSlackReplySegments(`${supported}A`)
    expect(over).toEqual({ text: SLACK_REPLY_TOO_LARGE_FALLBACK, segments: [SLACK_REPLY_TOO_LARGE_FALLBACK] })
    expect(prepareSlackReplySegments(" \n\t ")).toEqual({ text: SLACK_REPLY_TOO_LARGE_FALLBACK, segments: [SLACK_REPLY_TOO_LARGE_FALLBACK] })
  })
})
