import { expect, test } from "vitest"
import {
  containerStartupEnvironment, feedbackPreflightCapability, feedbackReportToken,
  feedbackRepository, feedbackRuntimeEnvironment, feedbackVerificationConfig,
} from "../src/harness-feedback-config.js"

const token = "a_".repeat(16)
const env = {
  HARNESS_FEEDBACK_REPOSITORY: "owner/repo",
  HARNESS_FEEDBACK_GITHUB_TOKEN: "synthetic",
  HARNESS_FEEDBACK_REPORT_TOKEN: token,
  HARNESS_FEEDBACK_REPORTERS: "one,\uFEFFtwo\u00a0",
  HARNESS_FEEDBACK_ORIGIN: " HTTPS://Example.test:443/a/../ ",
}

test("feedback getters short-circuit before branch, collision, public read and reporter access", () => {
  function unexpected(): never { throw new Error("unexpected getter") }
  expect(feedbackRepository({ HARNESS_FEEDBACK_REPOSITORY: "a/b.GIT", get HARNESS_FEEDBACK_BASE_BRANCH() { return unexpected() } })).toBeUndefined()
  expect(feedbackReportToken({ HARNESS_FEEDBACK_REPORT_TOKEN: "short", get OPERATOR_TOKEN() { return unexpected() } })).toBeUndefined()
  expect(feedbackVerificationConfig({ ...env, get HARNESS_FEEDBACK_PUBLIC_ISSUE_READ() { return unexpected() } })?.token).toBe("synthetic")
  const work = { ...env, get HARNESS_FEEDBACK_REPORTERS() { return unexpected() } }
  expect(feedbackRuntimeEnvironment(work, "harness-feedback:123:4")).toEqual({ HARNESS_FEEDBACK_AGENT: "1" })
  expect(feedbackPreflightCapability(work, "tenant:t:agent:a:branch:b")).toBeNull()
})

test("report token collisions read every peer in order and preserve own undefined verification token", () => {
  const reads: string[] = []
  const observed = new Proxy({ ...env, OPERATOR_TOKEN: token }, {
    get(target, key) { reads.push(String(key)); return Reflect.get(target, key) },
  })
  expect(feedbackReportToken(observed)).toBeUndefined()
  expect(reads).toEqual(["HARNESS_FEEDBACK_REPORT_TOKEN", "OPERATOR_TOKEN", "CHECK_COLLECTOR_TOKEN",
    "HARNESS_FEEDBACK_GITHUB_TOKEN", "HARNESS_FEEDBACK_WEBHOOK_SECRET"])
  const publicRead = { ...env, HARNESS_FEEDBACK_GITHUB_TOKEN: undefined, HARNESS_FEEDBACK_PUBLIC_ISSUE_READ: "1" }
  expect(feedbackVerificationConfig(publicRead)).toStrictEqual({ repository: "https://github.com/owner/repo", baseBranch: "main", token: undefined })
})

test("startup normalizes root URLs and excludes credentials, queries and fragments", () => {
  expect(containerStartupEnvironment(env, "two", "control")).toEqual({
    HARNESS_FEEDBACK_ORIGIN: "https://example.test", HARNESS_FEEDBACK_REPORT_TOKEN: token, CONTROL_TOKEN: "control",
  })
  for (const origin of ["https://u@example.test", "https://example.test?", "https://example.test#", "http://example.test", "bad"]) {
    expect(feedbackRuntimeEnvironment({ ...env, HARNESS_FEEDBACK_ORIGIN: origin }, "one")).toEqual({})
  }
  expect(() => feedbackRuntimeEnvironment({ ...env, HARNESS_FEEDBACK_REPORTERS: JSON.parse("1") }, "one")).toThrow(TypeError)
})
