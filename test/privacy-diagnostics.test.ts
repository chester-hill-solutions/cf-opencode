import { tracing } from "cloudflare:workers"
import { afterEach, expect, it, vi } from "vitest"
import { logEvent } from "../src/log"
import { withSpan } from "../src/telemetry"
import { repositoryConflictFrom } from "../src/workspace-repository"
import { jobFailureReason } from "../src/conversation/scheduler"

const canary = "private-synthetic-content"
afterEach(() => { vi.restoreAllMocks() })

it("keeps explicit operational and security fields while excluding content and nested reports", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  const untrusted = {
    event: canary, at: canary, message: canary, error: canary, reason: canary, repository: canary, detail: canary,
    key: canary, conversationID: canary, sessionID: canary, conversationKey: canary, prompt: canary, timings: { [canary]: 1 },
    status: { toJSON: () => canary }, count: canary, reply: canary,
  }
  logEvent("turn.retry", { ...untrusted, attempt: 2, durationMs: 4 })
  logEvent("github.connection.use", { ...untrusted, actorId: "user-1", operation: "github.repository.inspect" })
  const conflict = await repositoryConflictFrom(Response.json(untrusted, { status: 409 }))
  expect(conflict.detail).toBe(canary)
  expect(JSON.stringify(log.mock.calls)).not.toContain(canary)
  expect(log.mock.calls.map(([value]) => JSON.parse(value))).toMatchObject([
    { event: "turn.retry", attempt: 2, durationMs: 4 },
    { event: "github.connection.use", actorId: "user-1", operation: "github.repository.inspect" },
    { event: "repository.start.failed", status: 409 },
  ])
})

it("signals failed work without forwarding an exception or its text to the span callback", async () => {
  const entry = vi.spyOn(tracing, "enterSpan")
  const failure = new Error("session not found " + canary)
  await expect(withSpan("fixture.failed", async () => { throw failure })).rejects.toBe(failure)
  expect(jobFailureReason(failure)).toBe("session_missing")
  expect(jobFailureReason(new Error(canary))).toBe("unclassified")
  expect(await entry.mock.results[0]?.value).toEqual({ ok: false })
})
