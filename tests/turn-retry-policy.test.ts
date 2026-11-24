import { describe, expect, test } from "bun:test"
import { isRetryableTurnFailure, TURN_RETRY_LIMIT, turnRetryDelay } from "../src/conversation/failure-policy"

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

  test("backoff grows with the attempt and stops at the limit", () => {
    expect(turnRetryDelay(1)).toBe(5_000)
    expect(turnRetryDelay(2)).toBe(15_000)
    expect(turnRetryDelay(3)).toBe(45_000)
    expect(turnRetryDelay(4)).toBe(45_000)
    expect(TURN_RETRY_LIMIT).toBe(3)
  })
})
