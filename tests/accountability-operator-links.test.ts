import { expect, test } from "bun:test"
import { exportAccountabilityBundle } from "../src/accountability/export"
import type { AccountabilityEnvelope } from "../src/accountability/schema"
import type { AccountabilityUsageSourceRow } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import type { ReservationRetirement } from "../src/settings-reservations"
import { accountabilityFixture } from "./accountability-fixture"

function linkedReceipts() {
  const input = accountabilityFixture()
  input.scope.contentMode = "metadata"
  const unknown = input.settings.reconciliations?.[0]
  if (!unknown) throw new Error("Missing unknown reconciliation fixture")
  const { conversationID, reservationID, sessionID, receiptID, createdAt } = unknown
  const retirement: ReservationRetirement = {
    conversationID, reservationID, date: unknown.originDate, reason: "released", released: true,
    retiredAt: createdAt, operatorReceiptID: receiptID,
  }
  const date = "2026-12-17"
  const usage = { input: 100, output: 200, costUSD: 1.25 }
  const observed = {
    ...unknown, kind: "observed_actual" as const, receiptID: "66666666-6666-4666-8666-666666666667",
    reservationID: "res-observed", originDate: date, usageDate: date, assistantMessageID: "msg-observed",
    actualCostUSD: usage.costUSD, input: usage.input, output: usage.output,
  }
  delete observed.acceptUnknownRisk
  const charge: AccountabilityUsageSourceRow = {
    conversationID, sessionID, sourceID: `operator-reconciliation:${observed.receiptID}`,
    row: {
      ...usage, date, sourceKind: "operator_observed", operatorReceiptID: observed.receiptID,
      assistantMessageID: observed.assistantMessageID, updatedAt: createdAt,
    },
  }
  const successor = { reservationID: "res-successor", date: unknown.originDate }
  input.conversation.state = { phase: "running", sessionID, seen: [], pending: {}, budgetReservation: { ...successor, dispatched: true } }
  input.settings = {
    policy: input.settings.policy, reconciliations: [unknown, observed], retirements: [retirement],
    usageSources: [charge], usageRows: [{ conversationID, date, row: { ...usage, sourced: true } }],
    hold: { ...successor, conversationID, costUSD: 0.5 },
  }
  return { input, unknown, observed, retirement, charge }
}

async function expectMismatch(envelope: AccountabilityEnvelope) {
  const result = await verifyAccountabilityBundle(envelope)
  if (result.ok) throw new Error("Accepted a conflicting operator receipt link")
  expect(result.errors.map(error => error.code)).toEqual(["operator_receipt_mismatch"])
}

test("matching operator receipts coexist with a dispatched successor hold and unknown prior cost", async () => {
  const { input, unknown, observed } = linkedReceipts()
  const envelope = await exportAccountabilityBundle(input)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.bundle.unknowns).toEqual({ unresolvedHoldCount: 1, unknownCostCount: 0, unreconciledFlag: true })
  expect(envelope.records.filter(row => row.kind === "usage.hold")).toMatchObject([
    { payload: { reservationID: "res-successor", state: "held" } },
  ])
  expect(envelope.records.filter(row => row.kind === "usage.retirement")).toMatchObject([
    { payload: { operatorReceiptID: unknown.receiptID } },
  ])
  expect(envelope.records.filter(row => row.kind === "usage.model_call")).toMatchObject([
    { payload: { operatorReceiptID: observed.receiptID } },
  ])
  expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
})

// Change just the link before export so the manifest covers the exact records under review.
for (const link of ["missing", "conflicting"]) {
  test(`rejects a ${link} receipt on the retirement of an acknowledged unknown`, async () => {
    const { input, observed, retirement } = linkedReceipts()
    if (link === "missing") delete retirement.operatorReceiptID
    else retirement.operatorReceiptID = observed.receiptID
    const envelope = await exportAccountabilityBundle(input)
    expect(envelope.bundle.complete).toBe(true)
    expect(envelope.records.filter(row => row.kind === "usage.retirement")).toMatchObject([
      { payload: { operatorReceiptID: retirement.operatorReceiptID ?? null } },
    ])
    await expectMismatch(envelope)
  })

  test(`rejects a ${link} receipt on the canonical operator-observed charge`, async () => {
    const { input, unknown, charge } = linkedReceipts()
    if (link === "missing") delete charge.row.operatorReceiptID
    else charge.row.operatorReceiptID = unknown.receiptID
    const envelope = await exportAccountabilityBundle(input)
    expect(envelope.bundle.complete).toBe(true)
    expect(envelope.records.filter(row => row.kind === "usage.model_call")).toMatchObject([
      { payload: { operatorReceiptID: charge.row.operatorReceiptID ?? null } },
    ])
    await expectMismatch(envelope)
  })
}

test("a retirement with two retained reconciliations cannot be matched by record order", async () => {
  const { input, unknown, observed, retirement } = linkedReceipts()
  const other = { ...unknown, receiptID: "66666666-6666-4666-8666-666666666668" }
  input.settings.reconciliations = [unknown, other, observed]
  for (const receiptID of [unknown.receiptID, other.receiptID]) {
    retirement.operatorReceiptID = receiptID
    const envelope = await exportAccountabilityBundle(input)
    expect(envelope.bundle.complete).toBe(true)
    expect(envelope.records.filter(row => row.kind === "usage.reconciliation" &&
      row.payload.reservationID === retirement.reservationID)).toHaveLength(2)
    expect(envelope.records.filter(row => row.kind === "usage.retirement")).toMatchObject([{ payload: { operatorReceiptID: receiptID } }])
    expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
  }
})

test("a native charge can share the canonical operator source identity without a receipt link", async () => {
  const { input, charge, observed } = linkedReceipts()
  delete charge.row.operatorReceiptID
  charge.row.sourceKind = "native"
  const envelope = await exportAccountabilityBundle(input)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.records.filter(row => row.kind === "usage.model_call")).toMatchObject([{ payload: {
    conversationID: observed.conversationID, sessionID: observed.sessionID, sourceID: `operator-reconciliation:${observed.receiptID}`,
    sourceKind: "native", operatorReceiptID: null,
  } }])
  expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
})

test("leaves native coverage, unfamiliar sources, other sessions and unrelated retirements independent", async () => {
  const { input, charge, retirement } = linkedReceipts()
  retirement.reservationID = "res-other"
  delete retirement.operatorReceiptID
  const unlinked = { ...charge.row }
  delete unlinked.operatorReceiptID
  input.settings.usageSources = [
    { ...charge, sourceID: "native-event", row: { ...charge.row, sourceKind: "native" } },
    { ...charge, sourceID: charge.sourceID + "-other", row: unlinked },
    { ...charge, sessionID: "ses_other", row: unlinked },
  ]
  const envelope = await exportAccountabilityBundle(input)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.records.filter(row => row.kind === "usage.model_call")).toHaveLength(3)
  expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
})

test("date filters can retain the observed charge or the reconciliation alone", async () => {
  for (const day of ["2026-12-17", "2026-12-18"]) {
    const { input } = linkedReceipts()
    input.scope.from = day + "T00:00:00.000Z"
    input.scope.to = day + "T23:59:59.999Z"
    const envelope = await exportAccountabilityBundle(input)
    expect(envelope.records.some(row => row.kind === "usage.model_call")).toBe(day === "2026-12-17")
    expect(envelope.records.some(row => row.kind === "usage.reconciliation")).toBe(day === "2026-12-18")
    expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
  }
})

test("a retained reconciliation does not require retained usage or retirement rows", async () => {
  const { input } = linkedReceipts()
  input.settings.usageSources = []
  input.settings.usageRows = []
  input.settings.retirements = []
  const envelope = await exportAccountabilityBundle(input)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.records.filter(row => row.kind === "usage.reconciliation")).toHaveLength(2)
  expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
})

test("missing reconciliation evidence leaves links unverified", async () => {
  const { input } = linkedReceipts()
  delete input.settings.reconciliations
  const absent = await exportAccountabilityBundle(input)
  expect(absent.bundle.complete).toBe(false)
  expect(absent.bundle.gaps.map(gap => gap.reasonCode)).toContain("settings_reconciliations_not_read")
  expect((await verifyAccountabilityBundle(absent)).ok).toBe(true)
})

test("partial evidence still checks retained pairs", async () => {
  const { input, charge } = linkedReceipts()
  delete input.settings.retirements
  const partial = await exportAccountabilityBundle(input)
  expect(partial.bundle.complete).toBe(false)
  expect((await verifyAccountabilityBundle(partial)).ok).toBe(true)
  delete charge.row.operatorReceiptID
  await expectMismatch(await exportAccountabilityBundle(input))
})
