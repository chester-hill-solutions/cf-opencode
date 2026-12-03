import { describe, expect, it } from "vitest"
import { failedRunConversationKey, investigateFailedRun, investigationPrompt, isFailedRunAlert } from "../src/failed-run-watch"

describe("failed-run watch", () => {
  it("flags only failed-run alerts, not routine notices", () => {
    expect(isFailedRunAlert({ name: "turn.failed" })).toBe(true)
    expect(isFailedRunAlert({ name: "turn.timedout" })).toBe(true)
    expect(isFailedRunAlert({ name: "checkpoint.failed" })).toBe(true)
    expect(isFailedRunAlert({ name: "capacity.rejected" })).toBe(false)
    expect(isFailedRunAlert({ name: "container.recycled" })).toBe(false)
    expect(isFailedRunAlert({ name: "budget" })).toBe(false)
  })

  it("uses a stable valid conversation key", () => {
    expect(failedRunConversationKey("turn.failed")).toBe("aboiteau-failed-run-turn.failed")
  })

  it("names the run and forbids mutation in the investigation prompt", () => {
    const text = investigationPrompt({ name: "turn.failed", message: "Failed turns: 2 today", value: 2, severity: "notice" }, "2026-12-03")
    expect(text).toContain("turn.failed")
    expect(text).toContain("2")
    expect(text).toMatch(/Do NOT re-trigger runs, deploy, mutate R2[/]D1/u)
  })

  it("posts one investigation message to a dedicated conversation", async () => {
    const calls: Array<{ key: string; input: unknown; body: unknown }> = []
    const env = {
      CONVERSATION: {
        getByName(key: string) {
          return {
            async fetch(input: unknown, init?: { body?: string }) {
              calls.push({ key, input, body: init?.body })
              return new Response("ok")
            },
          }
        },
      },
    } as never
    await investigateFailedRun(env, { name: "turn.failed", message: "m", value: 1, severity: "notice" }, "2026-12-03")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.key).toBe("aboiteau-failed-run-turn.failed")
    expect(calls[0]?.input).toBe("https://conversation/message")
    expect(JSON.parse(String(calls[0]?.body)).transport).toBe("http")
  })
})
