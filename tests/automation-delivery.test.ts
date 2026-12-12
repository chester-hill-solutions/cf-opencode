import { describe, expect, test } from "bun:test"
import { formatAutomationSlackDelivery, automationReasonText } from "../src/automation-delivery"
import type { AutomationRun } from "../src/workspace-automation"

function run(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    runID: "11111111-1111-4111-8111-111111111111", trigger: "scheduled",
    ruleID: "22222222-2222-4222-8222-222222222222", ruleRevision: 3, localDate: "2026-12-08",
    dueAt: 1, at: 2, status: "queued", turnID: "33333333-3333-4333-8333-333333333333", ...overrides,
  }
}

describe("automation Slack delivery text", () => {
  test("completed runs carry trigger, revision, turn and bounded result", () => {
    const text = formatAutomationSlackDelivery(run(), "All green")
    expect(text).toContain("*Scheduled run complete*")
    expect(text).toContain("rule revision 3")
    expect(text).toContain("All green")
    const long = formatAutomationSlackDelivery(run(), "x".repeat(5000))
    expect(long.length).toBeLessThan(3400)
    expect(long).toContain("full result is in Work")
  })

  test("names the actual trigger when scheduled and signed events share one action", () => {
    const webhook = formatAutomationSlackDelivery(run({ trigger: "webhook" }), "Review ready")
    expect(webhook).toContain("*Webhook run complete*")
    const filtered = formatAutomationSlackDelivery(run({ trigger: "webhook", status: "skipped", reason: "event_filtered" }))
    expect(filtered).toContain("*Webhook run skipped*")
    expect(filtered).toContain("event filter")
    expect(formatAutomationSlackDelivery(run({ trigger: "manual" }))).toContain("*Manual run complete*")
  })

  test("terminal runs without a public reply point at Work", () => {
    expect(formatAutomationSlackDelivery(run())).toContain("finished in Work")
  })

  test("blocked and skipped runs give the reason and the next authorized step", () => {
    const blocked = formatAutomationSlackDelivery(run({ status: "blocked", reason: "budget_denied" }))
    expect(blocked).toContain("*Scheduled run blocked*")
    expect(blocked).toContain("daily budget")
    expect(blocked).toContain("Next:")
    const skipped = formatAutomationSlackDelivery(run({ status: "skipped", reason: "missed" }))
    expect(skipped).toContain("*Scheduled run skipped*")
    expect(skipped).toContain("catch-up")
  })

  test("unknown reasons stay honest", () => {
    expect(automationReasonText("mystery")).toContain("could not start")
    expect(automationReasonText(undefined)).toContain("could not start")
  })
})
