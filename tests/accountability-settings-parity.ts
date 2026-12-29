import assert from "node:assert/strict"
import { canonicalJson, canonicalRecordsText } from "../src/accountability/canonical"
import { AccountabilityExportError } from "../src/accountability/errors"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readSettingsAccountabilitySource, type AccountabilitySettingsSnapshot, type SettingsReadStorage } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { operatorReceiptKey } from "../src/operator-reconciliation"
import {
  reservationRetirementKey, reserveUsageHold, type ReservationRetirement, type SettingsReservationTransaction,
} from "../src/settings-reservations"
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

export const inventoryPrefixes = ["usage:", "usage-source:", "reservation-retired:", "operator-reconciliation:receipt:"] as const
export type InventoryPrefix = typeof inventoryPrefixes[number]
const date = new Date(now).toISOString().slice(0, 10)
export const inventoryHold = { conversationID, reservationID: "active-hold", date, costUSD: 0.5 }
const canary = "CANARY_INVENTORY"

// Other conversations sort before the scoped row. Only their ownership matters to this scan.
export function filler(prefix: InventoryPrefix, index: number): [string, unknown] {
  const owner = "0-" + canary + "-" + index
  const amounts = { costUSD: 0, input: 0, output: 0 }
  switch (prefix) {
    case "usage:": return [prefix + date + ":" + owner, amounts]
    case "usage-source:": return [prefix + JSON.stringify([owner, "ses", "call"]), { date, ...amounts }]
    case "reservation-retired:": return [reservationRetirementKey(owner, "old"), {
      conversationID: owner, reservationID: "old", retiredAt: now, reason: "released", released: true,
    }]
    case "operator-reconciliation:receipt:": return [operatorReceiptKey(owner), { conversationID: owner, receiptID: owner }]
  }
}

function matchingFixture() {
  const { policy, usageRows, usageSources, retirements, reconciliations } = accountabilityFixture().settings
  const aggregate = usageRows?.[0], source = usageSources?.[0], retirement = retirements?.[0], receipt = reconciliations?.[0]
  if (!policy || !aggregate || !source || !retirement || !receipt) throw new Error("Missing Settings fixture")
  return { policy, aggregate, source, retirement, receipt }
}

export async function grantInventoryHold(tx: SettingsReservationTransaction) {
  const { policy } = matchingFixture()
  const grant = await reserveUsageHold(tx, { ...inventoryHold, now, budgetUSD: policy.dailyBudgetUSD })
  assert.deepEqual(grant, { kind: "granted", reservationID: inventoryHold.reservationID, date })
}

export function inventorySeed(prefix: InventoryPrefix) {
  const { policy, aggregate, source, retirement, receipt } = matchingFixture()
  const matching = {
    "usage:": "usage:" + date + ":" + conversationID,
    "usage-source:": "usage-source:" + JSON.stringify([conversationID, source.sessionID, source.sourceID]),
    "reservation-retired:": reservationRetirementKey(conversationID, retirement.reservationID),
    "operator-reconciliation:receipt:": operatorReceiptKey(receipt.receiptID),
  }
  const rows = {
    settings: policy, [matching["usage:"]]: aggregate.row, [matching["usage-source:"]]: source.row,
    [matching["reservation-retired:"]]: retirement, [matching["operator-reconciliation:receipt:"]]: receipt,
  }
  const fillers = Array.from({ length: 998 }, (_, index) => filler(prefix, index))
  return { rows, fillers, matchingKey: matching[prefix] }
}

// Only the selected list failure is injected. All other calls use the host transaction.
export async function readInventory(
  tx: SettingsReadStorage, fail?: InventoryPrefix,
  input: Parameters<typeof readSettingsAccountabilitySource>[1] = { conversationID, now },
) {
  const attempts: string[] = []
  const scans: Array<{ prefix?: string; limit?: number }> = []
  let failures = 0
  const reader = new Proxy(tx, {
    get(target, key) {
      if (key === "get") return target.get.bind(target)
      if (key !== "list") {
        attempts.push(String(key))
        throw new Error("Unexpected read effect")
      }
      return async (options?: { prefix?: string; limit?: number }) => {
        scans.push({ ...options })
        if (fail && options?.prefix === fail) {
          failures++
          throw new Error(canary + " list failure")
        }
        return target.list(options)
      }
    },
  })
  try {
    return await readSettingsAccountabilitySource(reader, input)
  } finally {
    assert.deepEqual(attempts, [])
    assert.equal(failures, fail ? 1 : 0)
    assert.equal(scans.length, inventoryPrefixes.length)
    for (const prefix of inventoryPrefixes) assert.equal(scans.find(scan => scan.prefix === prefix)?.limit, 1000)
  }
}

// Project the scoped rows directly, independent of stored keys and host scans.
function expectedInventory(missing?: InventoryPrefix): AccountabilitySettingsSnapshot {
  const { policy, aggregate, source, retirement, receipt } = matchingFixture()
  return {
    policy, hold: inventoryHold,
    usageRows: missing === "usage:" ? [] : [aggregate],
    usageSources: missing === "usage-source:" ? [] : [source],
    retirements: missing === "reservation-retired:" ? [] : [retirement],
    reconciliations: missing === "operator-reconciliation:receipt:" ? [] : [receipt],
  }
}

export async function verifyInventory(settings: AccountabilitySettingsSnapshot, missing?: InventoryPrefix) {
  const { scope, exportID } = accountabilityFixture()
  const hold = inventoryHold
  const input = {
    scope: { ...scope, contentMode: "metadata" as const }, exportID, now,
    conversation: {
      state: { phase: "running" as const, seen: [], pending: {}, budgetReservation: { date, reservationID: hold.reservationID, dispatched: true } },
      decisionReceipts: [], checks: [], publications: [], reviewEvidence: [],
    },
  }
  const envelope = await exportAccountabilityBundle({ ...input, settings })
  const result = await verifyAccountabilityBundle(envelope, { expected: input.scope, canaries: ["CANARY_"] })
  assert(result.ok)
  const expected = await exportAccountabilityBundle({ ...input, settings: expectedInventory(missing) })
  assert.equal(canonicalRecordsText(envelope.records), canonicalRecordsText(expected.records))
  assert.equal(canonicalJson(envelope.bundle), canonicalJson(expected.bundle))
  assert(envelope.bundle.complete)
  assert.equal(envelope.bundle.unknowns.unresolvedHoldCount, 1)
  const records = envelope.records.filter(record => record.source.store === "settings")
  assert.deepEqual(records.find(record => record.kind === "usage.hold")?.payload, { ...hold, state: "held" })
  if (missing) {
    const omitted = {
      "usage:": "usage.aggregate", "usage-source:": "usage.model_call",
      "reservation-retired:": "usage.retirement", "operator-reconciliation:receipt:": "usage.reconciliation",
    }
    assert.equal(records.length, 5)
    assert(!records.some(record => record.kind === omitted[missing]))
  } else {
    assert.deepEqual(records.map(record => record.kind).sort(), [
      "policy.snapshot", "usage.aggregate", "usage.hold", "usage.model_call", "usage.reconciliation", "usage.retirement",
    ])
    const amount = records.find(record => record.kind === "usage.aggregate")?.payload
    assert.equal(amount?.date, date)
    assert.equal(amount?.costUSD, 1.25)
    assert.equal(records.find(record => record.kind === "usage.model_call")?.payload.sourceID, "source-1")
    assert.equal(records.find(record => record.kind === "usage.retirement")?.payload.reservationID, "res-old")
    assert.equal(records.find(record => record.kind === "usage.reconciliation")?.payload.reservationID, "res-1")
  }
  return canonicalJson(envelope)
}

export async function expectInventoryRefusal(read: Promise<unknown>) {
  try {
    await read
  } catch (error) {
    if (!(error instanceof AccountabilityExportError)) throw error
    assert.equal(error.name, "AccountabilityExportError")
    assert.equal(error.code, "inventory_unavailable")
    assert.equal(error.message, "Accountability export refused")
    assert.deepEqual(Object.keys(error).sort(), ["code", "name"])
    assert.equal(error.cause, undefined)
    assert(!JSON.stringify(error).includes("CANARY_"))
    return
  }
  throw new Error("Expected inventory refusal instead of a bundle")
}
