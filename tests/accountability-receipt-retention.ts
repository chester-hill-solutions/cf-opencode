import assert from "node:assert/strict"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  PERMISSION_DECISION_PREFIX, recordPermissionDecision, type PermissionDecisionReceipt,
  type PermissionDecisionStorage, type PermissionDecisionTransactionStorage,
} from "../src/accountability/permission-receipts"
import { readConversationAccountabilitySource } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { ConversationStore } from "../src/state"
import { accountabilityFixture, ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_ID, ACCOUNTABILITY_T0 } from "./accountability-fixture"

const action = "CANARY_RETENTION_ACTION"
const decidedAt = (index: number) => ACCOUNTABILITY_T0 + index * 10

async function storedRows(storage: PermissionDecisionTransactionStorage) {
  const rows = await storage.list<PermissionDecisionReceipt>({ prefix: PERMISSION_DECISION_PREFIX })
  return [...rows.entries()]
}

export async function writeRetentionReceipts(storage: PermissionDecisionStorage) {
  await storage.put("state", { phase: "idle", seen: [], pending: {} })
  const template = accountabilityFixture().conversation.decisionReceipts?.[0]
  assert(template)
  const written: PermissionDecisionReceipt[] = []
  for (let index = 1; index <= 65; index++) {
    const requestID = "req-" + index
    const receipt = await recordPermissionDecision(storage, { ...template, requestID, action }, { now: decidedAt(index) })
    assert.equal(receipt.requestID, requestID)
    assert.equal(receipt.decidedAt, decidedAt(index))
    assert.equal(receipt.action, action)
    written.push(receipt)
    if (index === 64) assert.deepEqual((await storedRows(storage)).map(([, row]) => row), written)
  }
  assert.equal(new Set(written.map(row => row.receiptID)).size, 65)
  const rows = await storedRows(storage)
  assert.deepEqual(rows.map(([, row]) => row), written.slice(1))
  return rows
}

async function retainedExport(storage: PermissionDecisionTransactionStorage, now: number, expected: PermissionDecisionReceipt[]) {
  const state = await new ConversationStore(storage).get()
  assert.equal(state.phase, "idle")
  const conversation = await readConversationAccountabilitySource(storage, state, { now, accountingConversationID: ACCOUNTABILITY_ID })
  assert.deepEqual(conversation.decisionReceipts, expected)
  const fixture = accountabilityFixture()
  const scope = { ...fixture.scope, contentMode: "metadata" as const }
  const input = {
    scope, conversation, now, exportID: ACCOUNTABILITY_EXPORT_ID,
    settings: { policy: fixture.settings.policy, usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
  }
  const envelope = await exportAccountabilityBundle(input)
  const verified = await verifyAccountabilityBundle(envelope, { expected: scope, canaries: [action] })
  assert(verified.ok)
  assert.equal(verified.manifest.filters.from, null)
  assert.equal(verified.manifest.filters.to, null)
  assert(!verified.manifest.gaps.some(gap => gap.source === "conversation" && gap.kind === "source_unavailable"))
  const source = envelope.bundle.sources.find(entry => entry.source === "conversation")
  assert(source)
  assert.equal(source.recordCount, expected.length)
  assert(source.watermark.split(";").includes("decisionReceipts:" + expected.length))
  const decisions = envelope.records.filter(record => record.kind === "decision.permission")
  assert.deepEqual(decisions.map(record => record.payload.requestID), expected.map(row => row.requestID))
  assert.deepEqual(decisions.map(record => record.payload.receiptID), expected.map(row => row.receiptID))
  for (const { payload, redactions } of decisions) {
    assert.equal(payload.decision, "allow_once")
    assert.equal(payload.outcome, "sent")
    assert.equal(payload.action, null)
    assert.deepEqual(redactions?.map(entry => entry.field), ["payload.action"])
  }
  return { input, envelope }
}

export async function verifyReceiptRetention(
  storage: PermissionDecisionTransactionStorage, rows: Awaited<ReturnType<typeof storedRows>>,
) {
  assert.deepEqual(await storedRows(storage), rows)
  const retained = rows.map(([, row]) => row)
  const { envelope: initial } = await retainedExport(storage, decidedAt(65), retained)
  const original = canonicalJson(initial)
  // Read-only snapshots filter by age without pruning the physical rows.
  const cutoff = decidedAt(65) + 30 * 86_400_000
  await retainedExport(storage, cutoff - 1, retained.slice(-1))
  const { input, envelope } = await retainedExport(storage, cutoff, retained.slice(-1))
  // Reuse the same read, including the policy timestamp and every observed decision in the range.
  const range = { from: new Date(ACCOUNTABILITY_T0).toISOString(), to: new Date(decidedAt(65)).toISOString() }
  const scope = { ...input.scope, ...range }
  const ranged = await exportAccountabilityBundle({ ...input, scope })
  const verified = await verifyAccountabilityBundle(ranged, { expected: scope, canaries: [action] })
  assert(verified.ok)
  assert.equal(verified.manifest.complete, false)
  assert.deepEqual(verified.manifest.gaps, [{
    source: "conversation", kind: "not_recorded", reasonCode: "permission_receipts_expired", ...range,
  }])
  assert.equal(ranged.bundle.sources.find(entry => entry.source === "conversation")?.status, "partial")
  assert.deepEqual(ranged.records, envelope.records)
  await retainedExport(storage, cutoff + 1, [])
  assert.equal(canonicalJson(initial), original)
  assert.deepEqual(await storedRows(storage), rows)
}
