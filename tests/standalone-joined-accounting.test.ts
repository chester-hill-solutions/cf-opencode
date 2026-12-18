import { expect, test } from "bun:test"
import {
  accountingCounts,
  assertIsolatedAccountingDirectories,
  holdSnapshot,
  holdUnchanged,
  joinedAccountingEvidence,
  lookupEvidence,
  missingUsageEvidence,
  operationIdentity,
  type AccountingRows,
  type ConversationAccountingState,
} from "../bench/hybrid/standalone/portable-joined-accounting"

const conversationID = "portable-opencode-conversation"
const reservationID = "7c9f2a1e-4e65-4e0a-9c0d-2b1f3a4b5c6d"
const holdRecord = { conversationID, reservationID, date: "2026-12-17", costUSD: 0.25 }
const dispatchedPromptID = "msg_" + reservationID

function accounting(overrides: Partial<AccountingRows> = {}): AccountingRows {
  return {
    holds: [[`reservation:${conversationID}`, { ...holdRecord }] as [string, unknown]],
    usage: [],
    retirements: [],
    settingsRequests: [{ method: "POST", path: "/usage", status: 200, ok: true }],
    promptIDs: [dispatchedPromptID],
    ...overrides,
  }
}

function runningState(overrides: Partial<ConversationAccountingState> = {}): ConversationAccountingState {
  return { phase: "running", sessionID: "ses_joined_fixture",
    budgetReservation: { reservationID, date: holdRecord.date, dispatched: true }, ...overrides }
}

test("derives the locked operation identity and prompt id from the single dated Settings hold", () => {
  const hold = holdSnapshot(accounting(), conversationID)
  expect(hold).toEqual({ key: `reservation:${conversationID}`, reservationID, date: "2026-12-17", costUSD: 0.25,
    value: { conversationID, costUSD: 0.25, date: "2026-12-17", reservationID } })
  expect(operationIdentity(hold)).toEqual({ operationID: reservationID, promptID: dispatchedPromptID })
  expect(() => holdSnapshot(accounting({ holds: [] }), conversationID)).toThrow("exactly one Settings reservation hold")
  expect(() => holdSnapshot(accounting({ holds: [
    [`reservation:${conversationID}`, { ...holdRecord }],
    [`reservation:${conversationID}`, { ...holdRecord }],
  ] }), conversationID)).toThrow("exactly one Settings reservation hold")
  expect(() => holdSnapshot(accounting({ holds: [["reservation:other", { ...holdRecord }]] }), conversationID))
    .toThrow("the hold belongs to the conversation")
  expect(() => holdSnapshot(accounting({ holds: [[`reservation:${conversationID}`,
    { ...holdRecord, extra: true }]] }), conversationID)).toThrow("the Settings hold has its dated fields")
  expect(() => holdSnapshot(accounting({ holds: [[`reservation:${conversationID}`,
    { ...holdRecord, date: "12/17/2026" }]] }), conversationID)).toThrow("the hold date is stored as a calendar date")
  expect(() => holdSnapshot(accounting({ holds: [[`reservation:${conversationID}`,
    { ...holdRecord, date: "2026-02-30" }]] }), conversationID)).toThrow("the hold date is stored as a calendar date")
})

test("rejects a Settings hold whose keys or values change across the interrupted turn", () => {
  const before = holdSnapshot(accounting(), conversationID)
  expect(holdUnchanged(before, holdSnapshot(accounting(), conversationID))).toBe(true)
  const changedOwner = holdSnapshot(accounting({ holds: [[`reservation:${conversationID}`,
    { ...holdRecord, reservationID: "9d1c8b7a-0000-4000-8000-111111111111" }]] }), conversationID)
  expect(() => holdUnchanged(before, changedOwner)).toThrow("the reservation identity changed")
  const changedAmount = holdSnapshot(accounting({ holds: [[`reservation:${conversationID}`,
    { ...holdRecord, costUSD: 1 }]] }), conversationID)
  expect(() => holdUnchanged(before, changedAmount)).toThrow("the dated hold fields changed")
  const changedDate = holdSnapshot(accounting({ holds: [[`reservation:${conversationID}`,
    { ...holdRecord, date: "2026-12-18" }]] }), conversationID)
  expect(() => holdUnchanged(before, changedDate)).toThrow("the dated hold fields changed")
})

test("keeps the hold and Settings rows unchanged across the conflict lookup", () => {
  const before = accounting()
  const evidence = lookupEvidence(before, accounting())
  expect(evidence.countsBefore).toEqual({ holds: 1, usage: 0, retirements: 0 })
  expect(evidence.countsAfter).toEqual(evidence.countsBefore)
  expect(evidence.settingsRequestsDuringLookup).toBe(0)
  expect(evidence.admissionPromptsDuringLookup).toBe(0)
  expect(accountingCounts(accounting({ usage: [["usage:2026-12-17:" + conversationID, { costUSD: 0.25 }]] })))
    .toEqual({ holds: 1, usage: 1, retirements: 0 })
  const afterUsage = accounting({ usage: [["usage:2026-12-17:" + conversationID, { costUSD: 0.25 }]] })
  expect(() => lookupEvidence(before, afterUsage)).toThrow("the conflict lookup changed the Settings row counts")
  const afterRelease = accounting({ retirements: [["reservation-retired:fixture", { reason: "released" }]] })
  expect(() => lookupEvidence(before, afterRelease)).toThrow("the conflict lookup changed the Settings row counts")
  const afterReserve = accounting({ settingsRequests: [
    { method: "POST", path: "/usage", status: 200, ok: true }, { method: "POST", path: "/usage/release", status: 200, ok: true }] })
  expect(() => lookupEvidence(before, afterReserve)).toThrow("the conflict lookup issued Settings accounting requests")
  const afterPrompt = accounting({ promptIDs: [dispatchedPromptID, "msg_recovery"] })
  expect(() => lookupEvidence(before, afterPrompt)).toThrow("the conflict lookup dispatched another admission prompt")
  const changedHold = accounting({ holds: [[`reservation:${conversationID}`, { ...holdRecord, costUSD: 0.5 }]] })
  expect(() => lookupEvidence(before, changedHold)).toThrow("the conflict lookup changed the hold")
})

test("leaves missing terminal usage explicitly unresolved without fabricating usage or release", () => {
  const hold = holdSnapshot(accounting(), conversationID)
  const evidence = missingUsageEvidence({ state: runningState(), hold, accounting: accounting() })
  expect(evidence).toEqual({ status: "unresolved",
    reason: "the interrupted turn produced no terminal usage; no charge or release was fabricated",
    holdRemained: true, released: false, phase: "running", dispatched: true, usageRows: 0, retirementRows: 0 })
  expect(() => missingUsageEvidence({ state: runningState({ phase: "idle" }), hold, accounting: accounting() }))
    .toThrow("missing terminal usage must not settle the turn")
  expect(() => missingUsageEvidence({ state: runningState({ budgetReservation: undefined }), hold, accounting: accounting() }))
    .toThrow("missing terminal usage must retain the reservation")
  expect(() => missingUsageEvidence({ state: runningState({ budgetReservation: { reservationID: "other", date: holdRecord.date, dispatched: true } }),
    hold, accounting: accounting() })).toThrow("the retained reservation matches the hold")
  expect(() => missingUsageEvidence({ state: runningState({ budgetReservation: { reservationID, date: "2026-12-18", dispatched: true } }),
    hold, accounting: accounting() })).toThrow("the retained reservation date matches the hold")
  const usage = accounting({ usage: [["usage:2026-12-17:" + conversationID, { costUSD: 0.25 }]] })
  expect(() => missingUsageEvidence({ state: runningState(), hold, accounting: usage })).toThrow("no usage was fabricated")
  const retired = accounting({ retirements: [["reservation-retired:fixture", { reason: "released" }]] })
  expect(() => missingUsageEvidence({ state: runningState(), hold, accounting: retired })).toThrow("no release was fabricated")
})

test("joins the hold, both deaths and the conflict lookup into one accounting block", () => {
  const before = accounting()
  const after = accounting()
  const holdBefore = holdSnapshot(before, conversationID)
  const holdAfter = holdSnapshot(accounting({ promptIDs: [dispatchedPromptID], settingsRequests: [
    { method: "POST", path: "/usage", status: 200, ok: true }] }), conversationID)
  const evidence = joinedAccountingEvidence({ conversationID, operationID: reservationID, holdBefore, holdAfter,
    lookupBefore: before, lookupAfter: after, state: runningState() })
  expect(evidence.joined).toBe(true)
  expect(evidence.operationID).toBe(reservationID)
  expect(evidence.dispatchedPromptID).toBe(dispatchedPromptID)
  expect(evidence.holdUnchangedAcrossDeaths).toBe(true)
  expect(evidence.missingTerminalUsage.status).toBe("unresolved")
  expect(evidence.settingsRequestsDuringLookup).toBe(0)
  expect(() => joinedAccountingEvidence({ conversationID, operationID: "portable-operation-ses_joined_fixture",
    holdBefore, holdAfter, lookupBefore: before, lookupAfter: after, state: runningState() }))
    .toThrow("the admission identity derives from the Settings hold")
  const synthetic = accounting({ promptIDs: ["msg_portable-operation-ses_joined_fixture"] })
  expect(() => joinedAccountingEvidence({ conversationID, operationID: reservationID, holdBefore, holdAfter,
    lookupBefore: synthetic, lookupAfter: after, state: runningState() }))
    .toThrow("the dispatched prompt is msg_<reservationID>")
  const twoPrompts = accounting({ promptIDs: [dispatchedPromptID, dispatchedPromptID] })
  expect(() => joinedAccountingEvidence({ conversationID, operationID: reservationID, holdBefore, holdAfter,
    lookupBefore: twoPrompts, lookupAfter: after, state: runningState() }))
    .toThrow("exactly one prompt was dispatched before the conflict lookup")
})

test("keeps Settings accounting outside the isolated PGlite journal directory", () => {
  expect(assertIsolatedAccountingDirectories("/tmp/portable-opencode-fixture/provider-state/settings/", "/tmp/port-journal-abc123"))
    .toEqual({ settingsDirectory: "/tmp/portable-opencode-fixture/provider-state/settings",
      journalDirectory: "/tmp/port-journal-abc123", disjoint: true })
  expect(() => assertIsolatedAccountingDirectories("/tmp/port-journal-abc123", "/tmp/port-journal-abc123"))
    .toThrow("Settings accounting lives outside the PGlite journal directory")
  expect(() => assertIsolatedAccountingDirectories("/tmp/port-journal-abc123/settings", "/tmp/port-journal-abc123"))
    .toThrow("separate directories")
  expect(() => assertIsolatedAccountingDirectories("/tmp/port-journal-abc123", "/tmp/port-journal-abc123/sub"))
    .toThrow("separate directories")
})
