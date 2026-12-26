import { expect, test } from "bun:test"
import { feedbackConfig } from "../src/blood/api-feedback-config.js"

test("feedback ABI keeps missing names ordered and separates tool and supervisor readiness", () => {
  expect(feedbackConfig.missing(false, false, false, false)).toEqual([
    "HARNESS_FEEDBACK_REPOSITORY", "HARNESS_FEEDBACK_GITHUB_TOKEN",
    "HARNESS_FEEDBACK_REPORT_TOKEN", "HARNESS_FEEDBACK_ORIGIN",
  ])
  expect(feedbackConfig.ready(true, true, true)).toBe(true)
  expect(feedbackConfig.ready(true, true, true, false)).toBe(false)
  expect(feedbackConfig.token(32, true, true)).toBe(false)
  expect(feedbackConfig.token(256, true, false)).toBe(true)
})
