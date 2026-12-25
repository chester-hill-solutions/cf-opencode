import { describe, expect, test } from "bun:test"
import { bearerAuthorized, bytesToHex, constantTimeEqual } from "../src/control-auth"
import { linkStaysInside, safeArchiveMembers } from "../src/tar"
import { safeDecode } from "../src/conversation-key"
import { parseCron } from "../src/automation-cron"
import { allowsInternetHost, internetHostname, parseInternetPolicy } from "../src/internet-policy"
import { backend } from "../src/blood/backend"
import { formatSse } from "../src/events"
import {
  isSettled,
  latestAssistantReply,
  latestToolActivityAt,
  observeTurnMessages,
  turnFailure,
  turnMessages,
  type MessageInfo,
} from "../src/messages"

describe("Blood backend portal", () => {
  test("review preview uses the host URL pathname, including opaque and encoded paths", () => {
    for (const repository of [
      "https://github.com/acme/widget", "https://GitHub.com/Acme/Widget/?x=1#y",
      "https://github.com", "https://github.com/o/r?x", "http://github.com/o/r",
      "https://github.com/a/../b", "https://github.com/a/b/..", "https://github.com/a/%2e%2e/b",
      "https://github.com/a/%2E./b", "https://github.com/a/./b", "https://github.com/a\\b/c",
      "https://github.com/o/r//", "https://github.com/..", "mailto:a@b", "https://example.test/é/🍁",
    ]) {
      expect(backend.githubReviewPreviewBindingPlan({ repository, bindingID: "id" })).toEqual({
        action: "proceed", repository: new URL(repository).pathname.slice(1), bindingID: "id",
      })
    }
    for (const repository of [null, 123, "", "not a url", "github.com/o/r", "https://", "https://bad:port/o/r"]) {
      expect(backend.githubReviewPreviewBindingPlan({ repository })).toEqual({ action: "throw", error: "Invalid URL" })
    }
  })

  test("grows its shared input and output buffers for large strings", () => {
    const left = "a".repeat(20_000)
    const right = "a".repeat(20_000)
    expect(constantTimeEqual(left, right)).toBe(true)
    expect(constantTimeEqual(left, right.slice(0, 19_999))).toBe(false)
    expect(bearerAuthorized("Bearer " + left, left)).toBe(true)
    expect(safeArchiveMembers(("./src/" + "x".repeat(16_000) + ".ts\n").repeat(4))).toBe(true)
    expect(linkStaysInside("/" + left, "/" + left + "/child")).toBe(true)
  })

  test("reports malformed percent escapes as undefined", () => {
    expect(safeDecode("tenant%3At1")).toBe("tenant:t1")
    expect(safeDecode("%E2%9C%93")).toBe("✓")
    expect(safeDecode("%")).toBeUndefined()
    expect(safeDecode("%ZZ")).toBeUndefined()
    expect(safeDecode("%FF")).toBeUndefined()
  })

  test("cron normalization follows JavaScript multi-code-point uppercase mappings", () => {
    const text = "ŉ  ǰ\tΐ և ᾀ ᾈ ﬗ ß ﬁ"
    expect(backend.automationTimingNormalizeCron(text)).toBe(text.toUpperCase().replace(/[ \t]+/g, " "))
  })

  test("renders cron descriptions and matches through Blood", () => {
    const cron = parseCron("*/15 9 * * 1-5")
    expect(cron.description).toBe("Every 15 minutes during hours 09 · weekdays")
    expect(cron.matches(new Date(Date.UTC(2026, 0, 15, 14, 0)))).toBe(true)
    expect(cron.matches(new Date(Date.UTC(2026, 0, 18, 14, 0)))).toBe(false)
    expect(() => parseCron("0 24 * * *")).toThrow("Invalid five-field cron expression")
  })

  test("refuses private and non-ASCII hostnames in Blood", () => {
    expect(internetHostname("API.Example.COM.")).toBe("api.example.com")
    expect(internetHostname("café.example.com")).toBeUndefined()
    expect(parseInternetPolicy({ mode: "filtered", hosts: ["[]"] }))
      .toEqual({ error: "Use a whole-host pattern with letters, digits, hyphens, escaped dots, character classes, *, +, ? or |. Groups and other escapes are unsupported." })
    expect(allowsInternetHost([{ mode: "filtered", hosts: ["api.*"] }], "api.example.com")).toBe(true)
    expect(allowsInternetHost([{ mode: "filtered", hosts: ["api.*"] }], "localhost")).toBe(false)
  })

  test("encodes bytes as lowercase hex", () => {
    expect(bytesToHex(new Uint8Array([0, 10, 255]))).toBe("000aff")
  })

  test("exposes the same behaviour directly from the Blood module", () => {
    expect(backend.budgetExceeded(5, 5)).toBe(true)
    expect(backend.retryAfterSeconds("3600", 30)).toBe(30)
    expect(backend.queueCapacity(101)).toBe(10)
    expect(backend.safeDecode("%E2%9C%93")).toBe("✓")
  })
  test("grows the output buffer for large results", () => {
    const big = formatSse({ type: "assistant", text: "x".repeat(12_000) })
    expect(big.length).toBeGreaterThan(12_000)
    expect(big.startsWith("event: assistant\ndata: ")).toBe(true)
    expect(big.endsWith("\n\n")).toBe(true)
    const cron = parseCron("* * * * *")
    expect(cron.minutes.length).toBe(1440)
    expect(cron.minutes[1439]).toBe(1439)
  })

  test("batched observation matches the individual message helpers", () => {
    const messages: MessageInfo[] = [
      { id: "u1", type: "user", content: [{ type: "text", text: "one" }] },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "old answer" }, { type: "tool", time: { created: 1_700_000_000 } }], time: { created: 1, completed: 2 }, finish: "stop" },
      { id: "u2", type: "user", content: [{ type: "text", text: "two" }] },
      { id: "a2", type: "assistant", content: [{ type: "text", text: "new answer" }, { type: "tool", time: { created: 1_700_000_005 } }] },
      { id: "i1", type: "idle", time: { created: 1_700_000_006_000 }, error: { message: "boom" } },
    ]
    const baselines: Array<string | null> = [null, "a1", "missing"]
    for (const baseline of baselines) {
      for (const replyBaseline of baselines) {
        const observed = observeTurnMessages(messages, {
          baseline,
          replyBaseline,
          runStartedAt: 1_700_000_000_000,
          now: 1_700_000_010_000,
        })
        const after = baseline ?? undefined
        const replyAfter = replyBaseline ?? undefined
        expect(messages.slice(observed.start).map((message) => message.id))
          .toEqual(turnMessages(messages, after).map((message) => message.id))
        expect(observed.reply).toBe(latestAssistantReply(messages, replyAfter))
        expect(observed.settled).toBe(isSettled(messages, after))
        expect(observed.failure).toEqual(turnFailure(messages, after, 1_700_000_000_000))
        expect(observed.toolActivityAt).toBe(latestToolActivityAt(messages, after, 1_700_000_010_000))
      }
    }
  })
})
