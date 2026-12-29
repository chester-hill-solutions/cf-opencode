import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { canonicalJson, canonicalRecordsText } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  recordPermissionDecision, type PermissionDecisionReceipt, type PermissionDecisionStorage,
} from "../src/accountability/permission-receipts"
import type { AccountabilityRecord } from "../src/accountability/schema"
import type {
  AccountabilityConversationSnapshot, AccountabilityReadStorage, AccountabilitySettingsSnapshot,
} from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import type { ConversationState } from "../src/state"
import { checkEvidence, checkParityRows } from "./accountability-check-parity"
import {
  accountabilityFixture, ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_GENERATED_AT,
  ACCOUNTABILITY_ID as conversationID, ACCOUNTABILITY_T0,
} from "./accountability-fixture"
import { expectInventoryRefusal, readInventory, settingsParityRows } from "./accountability-settings-parity"

export const combinedNow = Date.parse(ACCOUNTABILITY_GENERATED_AT)
const turnID = "turn_successor"
const sessionID = "ses_successor"
const hold = { conversationID, reservationID: "res-successor", date: "2026-12-18", costUSD: 0.5 }
const unpriced = { conversationID, date: hold.date, row: { input: 41, output: 7 } }

function state(): ConversationState {
  const startedAt = ACCOUNTABILITY_T0 + 4500
  const { reservationID, date } = hold
  return {
    phase: "running", pending: {}, seen: [], queue: [], sessionID, turnID, runStartedAt: startedAt,
    budgetReservation: { reservationID, date, dispatched: true },
    workspaceRepository: checkEvidence(true).intent.binding,
    turns: [{
      id: turnID, sessionID, reservationID, state: "running", delivery: "queue",
      acceptedAt: ACCOUNTABILITY_T0 + 4000, startedAt, configuration: { settingsVersion: 7 },
      digest: "CANARY_TURN_DIGEST", browserCreator: "CANARY_CREATOR",
    }],
  }
}

function decision(): PermissionDecisionReceipt {
  const receipt = accountabilityFixture().conversation.decisionReceipts?.[0]
  assert(receipt)
  return {
    ...receipt, turnID, sessionID, action: "CANARY_ACTION", decidedAt: ACCOUNTABILITY_T0 + 5000,
    // First 32 hex digits of SHA-256("accounting-conversation-1\0req-1").
    receiptID: "pd_082122826ff0259016d4e50f670965a5",
  }
}

export async function seedCombinedConversation(storage: PermissionDecisionStorage) {
  const rows = checkParityRows()
  rows.set("state", state())
  await storage.transaction(async tx => {
    for (const [key, value] of rows) await tx.put(key, value)
  })
  const expected = decision()
  assert.deepEqual(await recordPermissionDecision(storage, expected, { now: expected.decidedAt }), expected)
}

export function combinedSettingsRows() {
  const rows = settingsParityRows()
  const peer = "CANARY_PEER"
  // Reservation IDs are scoped by conversation. A peer can reuse the ID with different amounts.
  rows.set("reservation:" + peer, { ...hold, conversationID: peer, costUSD: 3 })
  rows.set(`usage:${hold.date}:${peer}`, { input: 99, output: 88, costUSD: 2 })
  rows.set(`usage:${hold.date}:${conversationID}`, unpriced.row)
  return rows
}

// Count attempts even when the reader catches the error or a transaction rolls back.
export function guard<T extends AccountabilityReadStorage>(storage: T, reject: (effect: string) => never) {
  return new Proxy(storage, {
    get(target, key) {
      if (key === "get") return target.get.bind(target)
      if (key === "list") return target.list.bind(target)
      return reject(String(key))
    },
  })
}

function expectedSettings(): AccountabilitySettingsSnapshot {
  const { policy, reconciliations } = accountabilityFixture().settings
  const receipt = reconciliations?.[0]
  assert(policy && receipt)
  return {
    policy, hold, usageRows: [unpriced], usageSources: [], reconciliations: [receipt],
    retirements: [{
      conversationID, reservationID: receipt.reservationID, date: receipt.originDate, reason: "released",
      released: true, retiredAt: receipt.createdAt, operatorReceiptID: receipt.receiptID,
    }],
  }
}

function checkOwnership(records: AccountabilityRecord[]) {
  const turn = records.find(row => row.kind === "turn.lifecycle")?.payload
  const permission = records.find(row => row.kind === "decision.permission")?.payload
  const active = records.find(row => row.kind === "usage.hold")?.payload
  const settlement = records.find(row => row.kind === "usage.settlement")?.payload
  assert(turn && permission && active && settlement)
  assert.deepEqual([turn.turnID, turn.sessionID, turn.reservationID], [turnID, sessionID, hold.reservationID])
  assert.deepEqual([permission.turnID, permission.sessionID], [turn.turnID, turn.sessionID])
  assert.equal(permission.receiptID, decision().receiptID)
  assert.deepEqual([permission.requestID, permission.decision, permission.outcome, permission.action], ["req-1", "allow_once", "sent", null])
  assert.deepEqual(active, { ...hold, state: "held" })
  assert(settlement.holdActive && settlement.holdDispatched)
  assert.deepEqual([settlement.turnID, settlement.sessionID, settlement.reservationID], [turnID, sessionID, active.reservationID])
}

function checkAccounting(records: AccountabilityRecord[]) {
  const aggregate = records.find(row => row.kind === "usage.aggregate")?.payload
  assert(aggregate)
  assert.deepEqual([aggregate.conversationID, aggregate.input, aggregate.output, aggregate.costUSD], [conversationID, 41, 7, null])
  const retired = records.find(row => row.kind === "usage.retirement")?.payload
  const receipt = records.find(row => row.kind === "usage.reconciliation")?.payload
  assert(retired && receipt)
  assert.notEqual(retired.reservationID, hold.reservationID)
  assert(retired.released)
  assert.deepEqual([retired.reservationID, retired.operatorReceiptID], [receipt.reservationID, receipt.receiptID])
  assert.equal(receipt.kind, "acknowledged_unknown")
  assert.deepEqual([receipt.actualCostUSD, receipt.input, receipt.output], [null, null, null])
}

function checkPublication(records: AccountabilityRecord[]) {
  const binding = records.find(row => row.kind === "repository.binding")?.payload
  const check = records.find(row => row.kind === "evidence.check")?.payload
  const drafts = records.filter(row => row.kind === "publication.receipt")
  const { latest } = checkEvidence(true)
  assert(binding && check)
  assert.equal(check.bindingID, binding.bindingID)
  assert.equal(check.execution?.outcome, "passed")
  assert.equal(check.argv, null)
  assert.equal(drafts.length, 2)
  const draft = drafts.find(row => row.payload.requestID === latest.requestID)?.payload
  assert(draft?.pullRequest.draft)
  assert.equal(draft.publishedAt, new Date(latest.publishedAt).toISOString())
  assert.notEqual(draft.requestID, check.requestID)
  assert.deepEqual([draft.repository, draft.commit, draft.pullRequest.url], [binding.repository, check.commit, null])
}

// The two readers sample quiescent synthetic stores independently.
async function verifyCombined(conversation: AccountabilityConversationSnapshot, settings: AccountabilitySettingsSnapshot) {
  const scope = { ...accountabilityFixture().scope, contentMode: "metadata" as const }
  const input = { scope, now: combinedNow, exportID: ACCOUNTABILITY_EXPORT_ID, generatedAt: ACCOUNTABILITY_GENERATED_AT }
  const actual = await exportAccountabilityBundle({ ...input, conversation, settings })
  const { intent, execution, publications, logKey } = checkEvidence(true)
  const verified = await verifyAccountabilityBundle(actual, {
    expected: scope, canaries: ["CANARY_", "gen-1", "--no-env-file", logKey, ...publications.map(row => row.pullRequest.url)],
  })
  assert(verified.ok)
  // Derive the expected records and full manifest without using either persisted snapshot.
  const expected = await exportAccountabilityBundle({
    ...input, settings: expectedSettings(),
    conversation: {
      state: state(), decisionReceipts: [decision()], checks: [{ intent, execution }], publications, reviewEvidence: [],
    },
  })
  assert.equal(canonicalRecordsText(actual.records), canonicalRecordsText(expected.records))
  assert.equal(canonicalJson(actual.bundle), canonicalJson(expected.bundle))
  assert(actual.bundle.complete)
  assert.deepEqual(actual.bundle.gaps, [])
  assert.deepEqual(actual.bundle.sources.map(row => [row.source, row.recordCount]), [["conversation", 7], ["settings", 5]])
  assert.deepEqual(actual.bundle.unknowns, { unresolvedHoldCount: 1, unknownCostCount: 1, unreconciledFlag: true })
  checkOwnership(actual.records)
  checkAccounting(actual.records)
  checkPublication(actual.records)
  return actual
}

export async function readCombined(
  readConversation: () => Promise<AccountabilityConversationSnapshot>,
  withSettings: <T>(read: (tx: AccountabilityReadStorage) => Promise<T>) => Promise<T>,
  checkAfterRefusal?: () => Promise<void>,
) {
  const exported: AccountabilityConversationSnapshot[] = []
  async function assemble(local: AccountabilityConversationSnapshot, fail?: "reservation-retired:") {
    const settings = await withSettings(tx => readInventory(tx, fail))
    exported.push(local)
    return verifyCombined(local, settings)
  }

  // On the first cold attempt only, fail one Settings list after a successful Conversation read.
  const first = await readConversation()
  if (!checkAfterRefusal) return assemble(first)
  assert(isDeepStrictEqual(first.decisionReceipts, [decision()]))
  const saved = structuredClone(first)
  await expectInventoryRefusal(assemble(first, "reservation-retired:"))
  assert.equal(exported.length, 0)
  assert(isDeepStrictEqual(first, saved))
  await checkAfterRefusal()

  const fresh = await readConversation()
  assert(fresh !== first)
  assert(isDeepStrictEqual(fresh, saved))
  const recovered = await assemble(fresh)
  assert.equal(exported.length, 1)
  assert(exported[0] === fresh)
  assert(isDeepStrictEqual(first, saved))
  return recovered
}
