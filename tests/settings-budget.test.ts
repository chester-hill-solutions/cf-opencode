import { expect, test } from "bun:test"
import { activeLease, counterDelta, dailyUsage, currentBudget, leaseLimits } from "../src/blood/api-settings-budget.js"

const date = "2026-12-26"
const usage = `usage:${date}:`
const legacy = `${usage}reserve:`

test("budget skips unreachable rows and preserves getter order across scans", () => {
  const reads: string[] = []
  function row(id: string) {
    let n = 0
    return {
      get reserved() { reads.push(`${id}:reserved`); return false },
      get costUSD() { reads.push(`${id}:cost`); return [1, -1, 0.5][n++] },
      get input(): never { throw new Error("unrelated") },
    }
  }
  const skip: { reserved?: boolean; costUSD?: number } = { get costUSD(): never { throw new Error("skipped") } }
  const result = currentBudget(date, {
    dayEntries: new Map([
      [legacy, skip], [usage + "pending", { reserved: true, get costUSD(): never { throw new Error("reserved") } }], [usage + "a", row("day")],
    ]),
    allUsage: new Map([[usage + "a", skip], [legacy, row("legacy")]]),
    reservations: new Map([["reservation:a", row("hold")]]),
  }, { get dailyBudgetUSD() { reads.push("budget"); return 2 } })
  expect(reads).toEqual([
    "day:reserved", "day:cost", "day:cost", "day:cost",
    "legacy:cost", "legacy:cost", "legacy:cost", "hold:cost", "hold:cost", "hold:cost", "budget",
  ])
  expect(JSON.stringify(result)).toBe(JSON.stringify({
    date, actualUSD: 0.5, reservedUSD: 1, budgetUSD: 2, admittedUSD: 1.5, remainingUSD: 0.5,
    blockers: ["malformed_current_budget_hold", "malformed_current_day_usage"],
  }))
})

test("budget keeps ordered rounding, overflow and disabled limits", () => {
  const entries = {
    dayEntries: new Map([[usage + "a", { costUSD: Number.MIN_VALUE }]]),
    allUsage: new Map([[legacy, { costUSD: 2 ** 53 }]]),
    reservations: new Map([["a", { costUSD: 1 }], ["b", { costUSD: 1 }]]),
  }
  expect(currentBudget(date, entries, { dailyBudgetUSD: 0 })).toMatchObject({
    actualUSD: Number.MIN_VALUE, reservedUSD: 2 ** 53, remainingUSD: null,
  })
  entries.reservations.set("a", { costUSD: Number.MAX_VALUE }).set("b", { costUSD: Number.MAX_VALUE })
  expect(currentBudget(date, entries, { dailyBudgetUSD: 1 })).toMatchObject({
    reservedUSD: Infinity, admittedUSD: Infinity, remainingUSD: 0, blockers: [],
  })
})

test("lease defaults, clamps, fractional renewals and exact expiry", () => {
  expect(leaseLimits()).toEqual({ cap: 2, ttl: 600000 })
  expect(leaseLimits(-1, -1)).toEqual({ cap: 1, ttl: 60000 })
  expect(leaseLimits(1.5, 60000.5)).toEqual({ cap: 1.5, ttl: 60000.5 })
  expect(leaseLimits(1, Infinity).ttl).toBe(21600000)
  expect(leaseLimits(1, NaN).ttl).toBe(600000)
  expect(activeLease(5, 5)).toBe(false)
  expect(activeLease(5.01, 5)).toBe(true)
})

test("budget preserves native conversion failures and stops before subsequent entries", () => {
  let reached = false
  const entries = {
    dayEntries: new Map(), allUsage: new Map(),
    reservations: new Map([
      ["first", { costUSD: 1n }],
      ["second", { get costUSD() { reached = true; return 2n } }],
    ]),
  }
  expect(() => currentBudget(date, entries, { dailyBudgetUSD: 1 })).toThrow(TypeError)
  expect(reached).toBe(false)
  const malformed = { dailyBudgetUSD: 0 }
  Reflect.set(malformed, "dailyBudgetUSD", 1n)
  expect(() => currentBudget(date, { ...entries, reservations: new Map() }, malformed)).toThrow(TypeError)
})

test("daily usage preserves skip order and the unknown receipt shortcut", () => {
  const bad = { get input(): never { throw new Error("skipped") } }
  const rows = new Map<string, { input?: number; output?: number; reserved?: boolean }>([
    [legacy, bad],
    [usage + "reserved", { reserved: true, get input(): never { throw new Error("skipped") } }],
    [usage + "a", { input: 5, output: -1 }],
    [usage + "b", { input: NaN, output: 3 }],
  ])
  const warnings = new Map<string, boolean>()
  Object.defineProperty(warnings, "size", { get() { throw new Error("unreachable") } })
  expect(dailyUsage(usage, rows, new Map([["r", { kind: "acknowledged_unknown" }]]), warnings)).toEqual({
    input: 5, output: 3, conversations: 2, historicalUsageUnreconciled: true, unknownReconciliationCount: 1,
  })
  expect(() => dailyUsage(usage, rows, new Map(), warnings)).toThrow("unreachable")
})

test("daily counters preserve defaulting and JS conversion", () => {
  for (const value of [0, -0, undefined, null, "invalid", false]) expect(counterDelta(value)).toBe(1)
  expect(counterDelta("-2.5")).toBe(-2.5)
  expect(counterDelta(Infinity)).toBe(Infinity)
  expect(() => counterDelta(Symbol())).toThrow(TypeError)
})
