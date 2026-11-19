import { describe, expect, test } from "bun:test"
import {
  HANDOFF_MAX_CHARS,
  TRANSCRIPT_LIMIT,
  TRANSCRIPT_TTL_MS,
  appendTranscript,
  buildHandoff,
  renderHandoff,
  type TranscriptEntry,
} from "../src/harness-transcript"

const entry = (seq: number, text = `message ${seq}`, at = seq): TranscriptEntry => ({
  seq, at, role: seq % 2 === 0 ? "assistant" : "user", text, turnID: `turn-${seq}`, shape: "harness",
})

describe("harness transcript", () => {
  test("keeps the newest entries within the count limit", () => {
    const entries = Array.from({ length: TRANSCRIPT_LIMIT + 5 }, (_, index) => entry(index))
    const next = appendTranscript(entries, entry(TRANSCRIPT_LIMIT + 5))
    expect(next).toHaveLength(TRANSCRIPT_LIMIT)
    expect(next[0]?.seq).toBe(6)
    expect(next.at(-1)?.seq).toBe(TRANSCRIPT_LIMIT + 5)
  })

  test("drops entries older than the retention window", () => {
    const now = TRANSCRIPT_TTL_MS + 10
    const next = appendTranscript([entry(1, "old", 0)], entry(2, "new", now), now)
    expect(next.map((item) => item.seq)).toEqual([2])
  })
})

describe("execution handoff", () => {
  test("uses the recent window and keeps the current task", () => {
    const entries = Array.from({ length: 10 }, (_, index) => entry(index + 1))
    const handoff = buildHandoff(entries, "fix the failing build", { summary: "older context" })
    expect(handoff.recent).toHaveLength(6)
    expect(handoff.recent[0]?.text).toBe("message 5")
    expect(handoff.summary).toBe("older context")
    expect(handoff.task).toBe("fix the failing build")
  })

  test("drops the oldest recent entries before the task when space is tight", () => {
    const entries = Array.from({ length: 6 }, (_, index) => entry(index + 1, "x".repeat(40)))
    const handoff = buildHandoff(entries, "the task", { maxChars: 200 })
    expect(handoff.task).toBe("the task")
    expect(handoff.recent.length).toBeLessThan(6)
    const rendered = renderHandoff(handoff)
    expect(rendered).toContain("Current task: the task")
    expect(rendered.startsWith("<handoff>")).toBe(true)
    expect(rendered.endsWith("</handoff>")).toBe(true)
    expect(rendered.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS)
  })
})
