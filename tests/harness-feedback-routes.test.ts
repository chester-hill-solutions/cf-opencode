import { expect, test } from "bun:test"
import { feedbackPolicy, feedbackRoutes as route } from "../src/blood/api-harness-feedback-routes.js"
import { HARNESS_FEEDBACK_ADMISSION_PATH, HARNESS_FEEDBACK_DEFER_PATH, HARNESS_FEEDBACK_WEBHOOK_PATH } from "../src/harness-feedback-contract.js"

test("feedback ingress is POST only, with exact webhook path and event", () => {
  expect(route.method("POST")).toBe(0)
  expect(route.method("post")).toBe(405)
  expect(route.webhook(HARNESS_FEEDBACK_WEBHOOK_PATH)).toBe(true)
  expect(route.webhook(`${HARNESS_FEEDBACK_WEBHOOK_PATH}/`)).toBe(false)
  expect(route.ready(31, true)).toBe(false)
  expect(route.ready(32, true)).toBe(true)
  expect(route.auth(false)).toBe(401)
  expect(route.media(null)).toBe(415)
  expect(route.media("Application/JSON; charset=utf-8")).toBe(0)
  expect(feedbackPolicy).toEqual({ webhookBytes: 256000, timeoutMs: 5000, invalidBody: 400, disabled: 503, ignored: 204 })
  expect(route.event(null)).toBe(204)
  expect(route.event("issues")).toBe(0)
})

test("feedback lookup preserves safe IDs and selects admission or deferral", () => {
  expect(route.target(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toEqual({
    key: "harness-feedback:9007199254740991:9007199254740991", workingBranch: "aboiteau/feedback-9007199254740991",
  })
  expect(route.needsLookup(404)).toBe(true)
  expect(route.needsLookup(500)).toBe(false)
  expect(route.queue("active")).toEqual({ status: 0, path: HARNESS_FEEDBACK_ADMISSION_PATH })
  expect(route.queue({ retryAfterMs: 2000, status: 503 })).toEqual({ status: 0, path: HARNESS_FEEDBACK_DEFER_PATH })
  expect(route.queue("stale").status).toBe(204)
  expect(route.queue("unavailable").status).toBe(503)
  expect(route.selection(false, 409)).toBe(409)
  expect(route.selection(false, 500)).toBe(503)
  expect(route.register(202)).toBe(true)
  expect(route.register(300)).toBe(false)
})
