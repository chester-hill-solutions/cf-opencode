import { expect, test } from "bun:test"
import {
  operatorAggregate, operatorBlockers, operatorPreview, projectedDay, replayOperator,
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
