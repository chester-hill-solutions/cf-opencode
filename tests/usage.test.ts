import { describe, expect, test } from "bun:test"
import { DurableLogUnreplayable } from "../src/durable-event-contract"
import { durableUsageEvent, reconcileUsageCost, UnknownUsagePriceError } from "../src/usage"

const event = (overrides: Record<string, unknown> = {}) => ({
  id: "evt-1",
  type: "session.step.ended",
  created: Date.UTC(2026, 10, 11),
  durable: { aggregateID: "ses_1", seq: 4, version: 1 },
  data: {
    sessionID: "ses_1",
    assistantMessageID: "msg_1",
    cost: 0,
    tokens: { input: 0, output: 0 },
  },
  ...overrides,
})

describe("durable usage events", () => {
  test("converts real durable usage, preserving explicit zero totals", () => {
    expect(durableUsageEvent(event(), "ses_1")).toEqual({
      sourceID: "evt-1",
      sessionID: "ses_1",
      date: "2026-11-11",
      costUSD: 0,
      input: 0,
      output: 0,
      seq: 4,
      assistantMessageID: "msg_1",
    })
  })

  test("ignores cumulative usage snapshots", () => {
    expect(durableUsageEvent({ type: "session.usage.updated" }, "ses_1")).toBeUndefined()
  })

  test("returns undefined for nonusage durable rows", () => {
    expect(durableUsageEvent({
      type: "session.execution.succeeded",
      durable: { aggregateID: "ses_1", seq: 2, version: 1 },
      data: { sessionID: "ses_1" },
    }, "ses_1")).toBeUndefined()
  })

  test("accepts omitted failed-step totals and rejects malformed supplied totals", () => {
    const failed = event({ type: "session.step.failed" })
    const data = { sessionID: "ses_1", assistantMessageID: "msg_1" }
    expect(durableUsageEvent({ ...failed, data }, "ses_1")).toBeUndefined()
    expect(durableUsageEvent({ ...failed, data: { ...data, cost: 0 } }, "ses_1")).toBeUndefined()
    expect(() => durableUsageEvent({ ...failed, data: { ...data, cost: -1 } }, "ses_1")).toThrow()
    expect(() => durableUsageEvent({ ...failed, data: { ...data, tokens: { input: 1 } } }, "ses_1")).toThrow()
    expect(() => durableUsageEvent(event({ data }), "ses_1")).toThrow()
  })

  test("treats a priced failed step without tokens as unreadable, not as no usage", () => {
    // The durable schema makes cost and tokens independently optional, so a price can
    // arrive with no token counts. A positive price proves spend that cannot be
    // attributed to input/output: fail closed instead of silently dropping it.
    const failed = event({ type: "session.step.failed" })
    const data = { sessionID: "ses_1", assistantMessageID: "msg_1" }
    expect(() => durableUsageEvent({ ...failed, data: { ...data, cost: 0.5 } }, "ses_1")).toThrow(/unreadable/)
    // A zero price with no tokens is not usage and stays ignored.
    expect(durableUsageEvent({ ...failed, data: { ...data, cost: 0 } }, "ses_1")).toBeUndefined()
  })

  test("rejects malformed identity, sequence, version, or totals", () => {
    expect(() => durableUsageEvent(event({ id: "" }), "ses_1")).toThrow()
    expect(() => durableUsageEvent(event({ durable: { aggregateID: "ses_1", seq: 0, version: 1 } }), "ses_1")).toThrow()
    expect(() => durableUsageEvent(event({ durable: { aggregateID: "ses_1", seq: 4, version: 3 } }), "ses_1"))
      .toThrow(DurableLogUnreplayable)
    expect(() => durableUsageEvent(event({ durable: { aggregateID: "ses_1", seq: 4, version: 2 } }), "ses_1"))
      .toThrow(/unsupported durable version/)
    expect(() => durableUsageEvent(event({ durable: { aggregateID: "other", seq: 4, version: 1 } }), "ses_1")).toThrow()
    expect(() => durableUsageEvent(event({ data: { ...event().data, cost: Number.NaN } }), "ses_1")).toThrow()
    expect(() => durableUsageEvent(event(), "ses_other")).toThrow()
  })

  test("escalates a billable event without a price instead of dropping it", () => {
    const data = { sessionID: "ses_1", assistantMessageID: "msg_1", tokens: { input: 10, output: 2 } }
    const failed = event({ type: "session.step.failed", data })
    expect(() => durableUsageEvent(failed, "ses_1")).toThrow(UnknownUsagePriceError)
    const ended = event({ data: { ...event().data, cost: undefined } })
    expect(() => durableUsageEvent(ended, "ses_1")).toThrow(UnknownUsagePriceError)
  })

  test("reconciles continuation calls as one exact cost and replay changes nothing", () => {
    const parts = [0.25, 0.5, 0.125].map((cost, index) => {
      const report = durableUsageEvent(
        event({ id: "step-" + (index + 1), data: { ...event().data, cost } }), "ses_1")
      if (!report) throw new Error("expected a durable usage report")
      return { sourceID: report.sourceID, costUSD: report.costUSD }
    })
    expect(reconcileUsageCost(parts)).toEqual({ costUSD: 0.875, knownUSD: 0.875, unknownSourceIDs: [] })
    expect(reconcileUsageCost([...parts, ...parts]))
      .toEqual({ costUSD: 0.875, knownUSD: 0.875, unknownSourceIDs: [] })
    // Replaying a lower amount for one durable call cannot lower the recorded cost.
    expect(reconcileUsageCost([...parts, { sourceID: "step-2", costUSD: 0.4 }]).costUSD).toBe(0.875)
  })

  test("keeps an unpriced call unknown rather than treating it as zero", () => {
    const parts = [
      { sourceID: "step-1", costUSD: 0.25 },
      { sourceID: "native:turn_1", costUSD: null },
    ]
    expect(reconcileUsageCost(parts))
      .toEqual({ costUSD: null, knownUSD: 0.25, unknownSourceIDs: ["native:turn_1"] })
    // Replay does not duplicate the unknown call; a later price fills it in.
    expect(reconcileUsageCost([...parts, ...parts]).unknownSourceIDs).toEqual(["native:turn_1"])
    expect(reconcileUsageCost([...parts, { sourceID: "native:turn_1", costUSD: 0.05 }]))
      .toEqual({ costUSD: 0.3, knownUSD: 0.3, unknownSourceIDs: [] })
  })
})
