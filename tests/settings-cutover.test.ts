import { expect, test } from "bun:test"
import {
  cancellation, cutoverReceipt, openingBalance, previewConflict, replayCancellation, replayCutover,
} from "../src/blood/api-settings-cutover.js"
import type { UsageCutoverSnapshot } from "../src/settings-usage-ledger.js"

const input = {
  conversationID: "\ud800", reservationID: "r", expectedSnapshotID: "s",
  cutoverID: "\udfff", sessionID: "j", throughSeq: Number.MAX_SAFE_INTEGER,
}
const snapshot: UsageCutoverSnapshot = {
  conversationID: input.conversationID, snapshotID: "s", rows: [], legacyRows: [], blockers: [], holds: [],
}

test("cancellation replay reads only the prior release result, including false, before preview", () => {
  const stale = { ...snapshot, get snapshotID(): never { throw Error("preview") } }
  for (const released of [false, true]) {
    let reads = 0
    const prior = {
      ...input, retiredAt: 1, get reason(): never { throw Error("reason") },
      get released() { reads++; return released },
    }
    const replay = replayCancellation(prior) ?? previewConflict("cancel", stale, input)
    if (!replay || "conflict" in replay) throw Error("missing replay")
    expect(replay.retirement).toBe(prior)
    expect(replay.released).toBe(released)
    expect(reads).toBe(1)
  }
  expect(() => replayCancellation(undefined) ?? previewConflict("cancel", stale, input)).toThrow("preview")
  expect(() => replayCancellation({
    ...input, retiredAt: 1, reason: "released", get released(): never { throw Error("release") },
  })).toThrow("release")
})

test("preview stops before unrelated reads and reports the first blocker", () => {
  const changed = {
    ...snapshot, snapshotID: "new",
    get blockers(): never { throw Error("blockers") },
    get holds(): never { throw Error("holds") },
  }
  expect(previewConflict("cancel", changed, input)?.conflict).toBe("reservation snapshot changed after preview")
  expect(previewConflict("apply", changed, input)?.conflict).toBe("usage ledger changed after cutover preview")
  expect(previewConflict("apply", {
    ...snapshot, blockers: [{ date: "", invalidFields: [] }], get holds(): never { throw Error("holds") },
  }, input)?.conflict).toBe("malformed legacy usage rows prevent cutover")
})

test("cancellation validates before counting, then re-reads only the released date", () => {
  const mismatch = cancellation(input, { ...snapshot, get holds(): never { throw Error("count") } }, {
    conversationID: "\ufffd", get reservationID(): never { throw Error("reservation") },
  })
  expect(mismatch).toEqual({ conflict: "reservation ownership or fields do not match" })
  const reads: PropertyKey[] = []
  const plan = cancellation(input, snapshot, new Proxy({ ...input, date: "2024-02-29", costUSD: Number.MIN_VALUE }, {
    get(target, field) {
      reads.push(field)
      return reads.length === 5 ? "second" : Reflect.get(target, field)
    },
  }))
  expect(reads).toEqual(["conversationID", "reservationID", "date", "costUSD", "date"])
  if ("conflict" in plan) throw Error(plan.conflict)
  expect(plan.effects).toEqual(["delete", "put"])
  expect(plan.retirement.date).toBe("second")
  const absent = cancellation(input, snapshot)
  if ("conflict" in absent) throw Error(absent.conflict)
  expect(absent.effects).toEqual(["put"])
  expect(Object.hasOwn(absent.retirement, "date")).toBe(false)
})

test("cutover replay is exact and preserves the original receipt and balance references", () => {
  const receipt = cutoverReceipt(input, [])
  const replay = replayCutover(receipt, input)
  if ("conflict" in replay) throw Error(replay.conflict)
  expect(replay.receipt).toBe(receipt)
  expect(replayCutover({
    ...receipt, cutoverID: "\ufffd", get sessionID(): never { throw Error("session") },
  }, input)).toEqual({ conflict: "a different usage cutover receipt already exists" })
  expect("conflict" in replayCutover(receipt, { ...input, throughSeq: input.throughSeq - 1 })).toBe(true)
  expect(Object.keys(receipt)).toEqual([
    "cutoverID", "sessionID", "throughSeq", "expectedSnapshotID", "openingBalances", "createdAt", "historicalUsageUnreconciled",
  ])
  const row = { date: "", costUSD: Number.MIN_VALUE, input: -0, output: Number.MAX_VALUE }
  expect(openingBalance({ ...row, sourced: true, get input(): never { throw Error("input") } })).toBeUndefined()
  const opening = openingBalance(row)
  expect(opening).toEqual({ costUSD: row.costUSD, input: -0, output: row.output })
  expect(Object.is(opening?.input, -0)).toBe(true)
})
