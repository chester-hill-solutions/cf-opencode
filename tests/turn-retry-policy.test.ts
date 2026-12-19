import { describe, expect, test } from "bun:test"
import { isRetryableTurnFailure, TURN_RETRY_LIMIT, turnRetryDelay, turnRetryStatus } from "../src/conversation/failure-policy"
import { turnFailure } from "../src/messages"

const retryable = (message: string) => isRetryableTurnFailure({ message })

describe("turn retry policy", () => {
  test("retries transient runtime and provider failures", () => {
    for (const message of [
      "Step interrupted",
      "Location plugins did not finish activating",
      "Service unavailable",
      "fetch failed",
      "read ECONNRESET",
      "upstream timed out",
      "rate limit exceeded (429)",
      "502 Bad Gateway",
      "provider overloaded",
      "stream was interrupted",
      "container restarted",
    ]) expect([message, retryable(message)]).toEqual([message, true])
  })

  test("keeps credential, billing, model, policy and request failures terminal", () => {
    for (const message of [
      "Insufficient balance. Top up at https://opencode.ai",
      "401 Unauthorized",
      "invalid api key",
      "unknown model: foo/bar",
      "model does not exist",
      "content filter triggered",
      "Invalid request",
      "maximum context length exceeded",
      "interrupted by user",
    ]) expect([message, retryable(message)]).toEqual([message, false])
  })

  test("unknown messages stay terminal rather than looping", () => {
    expect(retryable("something new happened")).toBe(false)
  })

  test("unrecognised structured tags keep the legacy text fallback while generic failures stay terminal", () => {
    const unknown = turnFailure([
      { type: "user" },
      { type: "idle", time: { created: 20 }, error: { type: "provider.no-route", message: "Service unavailable" } },
    ])
    if (!unknown) throw new Error("missing unknown-tag failure")
    expect(unknown.kind).toBeUndefined()
    expect(isRetryableTurnFailure(unknown)).toBe(true)
    const generic = turnFailure([
      { type: "user" },
      { type: "idle", time: { created: 20 }, error: { type: "invalid_request", message: "Service unavailable" } },
    ])
    if (!generic) throw new Error("missing generic failure")
    expect(generic.kind).toBe("failure")
    expect(isRetryableTurnFailure(generic)).toBe(false)
  })

  test("tokenized intentional and camelCase denial variants stay terminal", () => {
    const intentional = turnFailure([
      { type: "user" },
      { type: "idle", time: { created: 20 }, error: { type: "session.execution.interrupted", reason: "user_cancelled", message: "Step interrupted" } },
    ])
    if (!intentional) throw new Error("missing intentional failure")
    expect(intentional.kind).toBe("intentional_end")
    expect(isRetryableTurnFailure(intentional)).toBe(false)
    const denied = turnFailure([
      { type: "user" },
      { type: "idle", time: { created: 20 }, error: { name: "PermissionDeniedError", message: "Step interrupted" } },
    ])
    if (!denied) throw new Error("missing denied failure")
    expect(denied.kind).toBe("denied_tool")
    expect(isRetryableTurnFailure(denied)).toBe(false)
  })

  test("runtime errors keep terminal generic text and stopped reasons stay intentional", () => {
    const runtimeError = {
      type: "idle", time: { created: 20 }, error: { name: "RuntimeError", message: "Invalid request" },
    }
    const runtime = turnFailure([{ type: "user" }, runtimeError])
    if (!runtime) throw new Error("missing runtime error")
    expect(runtime.kind).toBeUndefined()
    expect(isRetryableTurnFailure(runtime)).toBe(false)
    for (const type of ["runtime.invalid_request", "runtime.unauthorized", "runtime.policy_violation"]) {
      const failure = turnFailure([{ type: "user" }, { type: "idle", time: { created: 20 }, error: { type } }])
      if (!failure) throw new Error("missing generic failure")
      expect(failure.kind).toBe("failure")
      expect(isRetryableTurnFailure(failure)).toBe(false)
    }
    const shutdown = turnFailure([{ type: "user" }, { type: "idle", time: { created: 20 }, error: { type: "runtime_shutdown" } }])
    if (!shutdown) throw new Error("missing shutdown failure")
    expect(shutdown.kind).toBe("transient_interruption")
    expect(isRetryableTurnFailure(shutdown)).toBe(true)
    for (const reason of ["stopped", "stopping"]) {
      const stopped = turnFailure([{ type: "user" }, { type: "idle", time: { created: 20 }, error: {
        type: "session.execution.interrupted", reason, message: "Step interrupted",
      } }])
      if (!stopped) throw new Error("missing stopped failure")
      expect(stopped.kind).toBe("intentional_end")
      expect(isRetryableTurnFailure(stopped)).toBe(false)
    }
  })

  test("structured runtime kinds override misleading text", () => {
    expect(isRetryableTurnFailure({ message: "Service unavailable", kind: "denied_tool" })).toBe(false)
    expect(isRetryableTurnFailure({ message: "Step interrupted", kind: "intentional_end" })).toBe(false)
    expect(isRetryableTurnFailure({ message: "something new happened", kind: "transient_interruption" })).toBe(true)
    expect(isRetryableTurnFailure({ message: "Service unavailable", kind: "failure" })).toBe(false)
  })

  test("status hides superseded retries and exposes ambiguous delivery", () => {
    const base = { turnID: "turn_1", attempts: 1, afterMessageID: "a1", nextAttemptAt: 10, reason: "Service unavailable" }
    expect(turnRetryStatus({ turnID: "turn_1", turnRetry: { ...base, supersededAt: 5 } })).toBeNull()
    for (const state of ["unknown", "dispatching"] as const) {
      expect(turnRetryStatus({ turnID: "turn_1", turnRetry: { ...base, delivery: { token: "t", at: 1, state } } }))
        .toEqual({ attempts: 1, limit: TURN_RETRY_LIMIT, nextAttemptAt: 10, reason: "Service unavailable", prompted: false, delivery: "unknown" })
    }
    expect(turnRetryStatus({ turnID: "turn_1", turnRetry: { ...base, promptedAt: 5 } }))
      .toEqual({ attempts: 1, limit: TURN_RETRY_LIMIT, nextAttemptAt: 10, reason: "Service unavailable", prompted: true })
  })

  test("backoff grows with the attempt and stops at the limit", () => {
    expect(turnRetryDelay(1)).toBe(5_000)
    expect(turnRetryDelay(2)).toBe(15_000)
    expect(turnRetryDelay(3)).toBe(45_000)
    expect(turnRetryDelay(4)).toBe(45_000)
    expect(TURN_RETRY_LIMIT).toBe(3)
  })
})
