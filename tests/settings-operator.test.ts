import { expect, test } from "bun:test"
import {
  canonicalBlockers, operatorAggregate, operatorBlockers, operatorGuard, operatorOwns, operatorPreview, projectedDay, replayOperator,
} from "../src/blood/api-settings-operator.js"
import type { OperatorReconciliationProposal } from "../src/operator-reconciliation.js"

const date = "2026-01-01"
const proposal: OperatorReconciliationProposal = {
  conversationID: "c", sessionID: "s", reservationID: "r", receiptID: "i", originDate: date, usageDate: date,
  expectedLedgerSnapshotID: "snapshot", expectedLocalSnapshotID: "local", kind: "observed_actual",
  quiescence: {
    sessionID: "s", runtimeGeneration: "v", contextDigest: "context", waited: true,
    inboxEmpty: true, permissionsEmpty: true, formsEmpty: true,
  },
  quiescenceDigest: "proof", actualCostUSD: 1, input: 2, output: 3, assistantMessageID: "message",
  evidenceReference: "private", evidenceSHA256: "hash", operator: "op", approvalReference: "approval",
}
const amounts = { costUSD: 1, input: 2, output: 3 }
function unreachable(): never { throw new Error("unreachable") }

test("canonical blockers match JS Set and UTF-16 sort without rewriting snapshot strings", () => {
  const units = ["", "\0", "a", "A", "\ud7ff", "\ud800", "\ud801", "\udc00", "\udfff", "\ue000", "\ufffd", "😀", "𐀀"]
  const pairs = units.flatMap(left => units.map(right => left + right))
  for (const values of [[], units, pairs, [...pairs, ...pairs].reverse(), Array.from({ length: 1500 }, (_, i) => String(i))]) {
    const expected = [...new Set(values)].sort()
    expect(JSON.stringify(canonicalBlockers(Object.freeze(values)))).toBe(JSON.stringify(expected))
  }
})

test("canonical blockers read each input only once and propagate getter errors", () => {
  let reads = 0
  const values = ["", "a"]
  Object.defineProperty(values, 0, { get: () => ++reads === 1 ? "z" : unreachable() })
  expect(canonicalBlockers(values)).toEqual(["a", "z"])
  expect(() => canonicalBlockers(values)).toThrow("unreachable")
})

test("historical day reads legacy, ordinary and reservation costs in place", () => {
  const day = projectedDay(date)
  const key = `usage:${date}:`
  let reads = 0
  day.usage(new Map([
    [key + "reserve:c", {
      ...amounts, get reserved(): never { return unreachable() },
      get costUSD() { return ++reads === 2 ? -1 : 0.25 },
    }],
    [key + "pending", { ...amounts, reserved: true, get costUSD(): never { return unreachable() } }],
    [key + "a", { ...amounts, output: NaN }],
  ]))
  day.holds(new Map([
    ["a", { date, costUSD: 2 }],
    ["b", { date: "other", get costUSD(): never { return unreachable() } }],
  ]))
  expect(reads).toBe(3)
  expect(day.blockers).toEqual(["malformed_projected_day_hold", "malformed_projected_day_usage"])
  expect(day.basis()).toEqual({
    basis: "historical_origin_date_attribution", date, actualUSD: 1, reservedUSD: 2.25, attributedUSD: 3.25,
  })
})

test("receipt and owner replay inspect complementary fields and retain the original object", () => {
  const receipt = { ...proposal, requestDigest: "digest", createdAt: 1, get receiptID(): never { return unreachable() } }
  const direct = replayOperator("receipt", receipt, "digest", proposal)
  expect("receipt" in direct && direct.receipt).toBe(receipt)
  const owner = { ...proposal, requestDigest: "digest", createdAt: 1, get conversationID(): never { return unreachable() } }
  const byOwner = replayOperator("ownerReceipt", owner, "digest", proposal)
  expect("receipt" in byOwner && byOwner.receipt).toBe(owner)
  expect(replayOperator("receipt", owner, "other", proposal)).toEqual({ conflict: "receipt-id" })
  expect(replayOperator("ownerReceipt", undefined, "digest", proposal)).toEqual({ conflict: "owner-receipt" })
})

test("snapshot orders raw blockers and keeps duplicate observation evidence", () => {
  const row = { date, ...amounts }
  const observedActualBlockers = ["positive"]
  expect(operatorBlockers(proposal, {
    ledger: {
      conversationID: "c", snapshotID: "id", rows: [row, row], legacyRows: [], holds: [],
      blockers: [{ date, invalidFields: ["output", "input"] }],
    },
    originDate: null, sourceBlockers: ["source"], basisBlockers: ["day", "budget"], observedActualBlockers,
  })).toEqual([
    `malformed_ledger:${date}:output`, `malformed_ledger:${date}:input`, "source", "day", "budget",
    "matching_reservation_missing_or_malformed", "additional_or_legacy_holds_present",
  ])
  expect(observedActualBlockers).toEqual(["positive", ...Array(2).fill(`uncorrelated_legacy_usage:${date}`)])
})

test("stale and blocked snapshots precede date, source and retention reads", () => {
  const blockers = ["blocked"]
  const snapshot = { snapshotID: "snapshot", blockers, get originDate(): never { return unreachable() }, observedActualBlockers: [] }
  expect(operatorPreview(snapshot, { ...proposal, expectedLedgerSnapshotID: "older" })).toEqual({ conflict: "snapshot" })
  expect(operatorPreview(snapshot, proposal)?.blockers).toBe(blockers)
  const observedActualBlockers = ["positive"]
  expect(operatorPreview({ snapshotID: "snapshot", blockers: [], originDate: date, observedActualBlockers },
    { ...proposal, get usageDate(): never { return unreachable() } })?.blockers).toBe(observedActualBlockers)
})

test("aggregate preserves opening identity and rejects overflow before opening inspection", () => {
  const row = { ...amounts, sourced: true, legacyOpening: amounts }
  expect(operatorAggregate(row, proposal)?.legacyOpening).toBe(amounts)
  expect(operatorAggregate(amounts, proposal)?.legacyOpening).toEqual(amounts)
  expect(operatorAggregate({ ...amounts, input: Number.MAX_VALUE }, { ...proposal, input: Number.MAX_VALUE })).toBeUndefined()
  expect(operatorAggregate({ ...amounts, input: JSON.parse('"1"') }, proposal)).toBeUndefined()
  expect(() => operatorAggregate({ ...amounts, input: JSON.parse("1", () => 1n) }, proposal)).toThrow(TypeError)
})

test("live ownership stops at the first mismatch and import guards preserve truthiness", () => {
  const hold = { conversationID: "c", reservationID: "r", date, costUSD: 0 }
  expect(operatorOwns(hold, proposal)).toBe(true)
  expect(operatorOwns({ ...hold, reservationID: "other", get date(): never { return unreachable() } }, proposal)).toBe(false)
  expect(operatorOwns({ ...hold, date: "other", get costUSD(): never { return unreachable() } }, proposal)).toBe(false)
  expect(operatorGuard("hold", false)).toEqual({ conflict: "hold-owner" })
  expect(operatorGuard("retirement", {})).toEqual({ conflict: "retired" })
  expect(operatorGuard("aggregate", true)).toEqual({ conflict: "legacy-source" })
  expect(operatorGuard("source", 0)).toBeUndefined()
  expect(operatorGuard("source", {})).toEqual({ conflict: "source-exists" })
  expect(operatorGuard("coverage", "yes")).toEqual({ conflict: "coverage-exists" })
  expect(operatorGuard("overflow", undefined)).toEqual({ conflict: "overflow" })
})

test("historical openings skip serialization for sourced rows and follow JS addition order", () => {
  const reads: string[] = []
  const row = { ...amounts, sourced: true, legacyOpening: amounts, toJSON: unreachable } as const
  const next = operatorAggregate(row, {
    ...proposal,
    get actualCostUSD() { reads.push("cost"); return 4 },
    get input() { reads.push("input"); return 5 },
    get output() { reads.push("output"); return 6 },
  })
  expect(reads).toEqual(["cost", "input", "output"])
  expect(next).toEqual({ ...row, costUSD: 5, input: 7, output: 9 })
  expect(operatorAggregate({ ...amounts, sourced: false, costUSD: 0, input: 0, output: 0, legacyOpening: amounts },
    proposal)?.legacyOpening).toBe(amounts)
})
