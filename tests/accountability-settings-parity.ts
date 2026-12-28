import assert from "node:assert/strict"
import { canonicalJson, canonicalRecordsText } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readSettingsAccountabilitySource, type SettingsReadStorage } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { operatorReceiptKey } from "../src/operator-reconciliation"
import { reservationRetirementKey, type ReservationRetirement } from "../src/settings-reservations"
import { agentSettingsName } from "../src/vault"
import {
  accountabilityFixture, ACCOUNTABILITY_AGENT, ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_GENERATED_AT,
  ACCOUNTABILITY_ID as conversationID, ACCOUNTABILITY_T0, ACCOUNTABILITY_TENANT,
} from "./accountability-fixture"

export const settingsParityScope = agentSettingsName({ tenantID: ACCOUNTABILITY_TENANT, agentID: ACCOUNTABILITY_AGENT })
const now = ACCOUNTABILITY_T0 + 300_000
const holdKey = "reservation:" + conversationID

function ledger() {
  const { settings, scope } = accountabilityFixture()
  const policy = settings.policy
  const receipt = settings.reconciliations?.[0]
  assert(policy && receipt && receipt.kind === "acknowledged_unknown")
  const retirement: ReservationRetirement = {
    conversationID, reservationID: receipt.reservationID, date: receipt.originDate, reason: "released",
    released: true, retiredAt: receipt.createdAt, operatorReceiptID: receipt.receiptID,
  }
  const hold = { conversationID, reservationID: "res-successor", date: receipt.originDate, costUSD: 0.5 }
  return { policy, receipt, retirement, hold, scope: { ...scope, contentMode: "metadata" as const } }
}

export function settingsParityRows() {
  const { policy, receipt, retirement, hold } = ledger()
  const peer = { ...hold, conversationID: "CANARY_PEER", reservationID: "CANARY_PEER_HOLD" }
  return new Map<string, unknown>([
    [operatorReceiptKey(receipt.receiptID), receipt],
    [reservationRetirementKey(conversationID, retirement.reservationID), retirement],
    ["reservation:" + peer.conversationID, peer],
    [holdKey, hold],
    ["settings", policy],
  ])
}

export async function verifySettingsParity(tx: SettingsReadStorage) {
  const { policy, receipt, retirement, hold, scope } = ledger()
  const input = {
    scope, now, exportID: ACCOUNTABILITY_EXPORT_ID, generatedAt: ACCOUNTABILITY_GENERATED_AT,
    conversation: {
      state: {
        phase: "running" as const, seen: [], pending: {}, sessionID: receipt.sessionID,
        budgetReservation: { reservationID: hold.reservationID, date: hold.date, dispatched: true },
      },
      decisionReceipts: [], checks: [], publications: [], reviewEvidence: [],
    },
  }
  const reader = { get: tx.get.bind(tx), list: tx.list.bind(tx) }
  const settings = await readSettingsAccountabilitySource(reader, { conversationID, now })
  const actual = await exportAccountabilityBundle({ ...input, settings })
  const verified = await verifyAccountabilityBundle(actual, {
    expected: scope, canaries: ["CANARY_", receipt.quiescence.runtimeGeneration],
  })
  assert(verified.ok)

  // Both hosts compare to the same scoped snapshot, independent of storage keys and reads.
  const expected = await exportAccountabilityBundle({
    ...input, settings: { policy, hold, retirements: [retirement], reconciliations: [receipt], usageRows: [], usageSources: [] },
  })
  assert.equal(canonicalRecordsText(actual.records), canonicalRecordsText(expected.records))
  assert.equal(canonicalJson(actual.bundle), canonicalJson(expected.bundle))
  assert(actual.bundle.complete)
  assert.deepEqual(actual.bundle.unknowns, { unresolvedHoldCount: 1, unknownCostCount: 0, unreconciledFlag: true })
  const settlement = actual.records.find(record => record.kind === "usage.settlement")?.payload
  assert(settlement?.holdActive && settlement.holdDispatched)
  assert.equal(settlement.reservationID, hold.reservationID)
  const records = actual.records.filter(record => record.source.store === "settings")
  assert.deepEqual(records.map(record => record.kind).sort(), [
    "policy.snapshot", "usage.hold", "usage.reconciliation", "usage.retirement",
  ])
  assert.deepEqual(records.find(record => record.kind === "usage.hold")?.payload, { ...hold, state: "held" })
  const retired = records.find(record => record.kind === "usage.retirement")?.payload
  const unknown = records.find(record => record.kind === "usage.reconciliation")?.payload
  assert(retired && unknown)
  assert(retired.released)
  assert.notEqual(retired.reservationID, hold.reservationID)
  assert.equal(retired.reservationID, unknown.reservationID)
  assert.equal(retired.operatorReceiptID, unknown.receiptID)
  assert.equal(unknown.kind, "acknowledged_unknown")
  assert.deepEqual([unknown.actualCostUSD, unknown.input, unknown.output], [null, null, null])
  return canonicalJson(actual)
}
