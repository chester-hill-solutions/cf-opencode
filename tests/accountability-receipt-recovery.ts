import assert from "node:assert/strict"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  PERMISSION_DECISION_PREFIX, recordPermissionDecision, type PermissionDecisionReceipt, type PermissionDecisionStorage,
} from "../src/accountability/permission-receipts"
import { readConversationAccountabilitySource, type ConversationReadStorage } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import {
  accountabilityFixture, ACCOUNTABILITY_CANARIES, ACCOUNTABILITY_GENERATED_AT, ACCOUNTABILITY_ID, ACCOUNTABILITY_T0,
} from "./accountability-fixture"

const range = { from: new Date(ACCOUNTABILITY_T0).toISOString(), to: ACCOUNTABILITY_GENERATED_AT }
const missing = { source: "conversation" as const, reasonCode: "permission_receipts_unavailable" }
const action = "CANARY_RECOVERY_ACTION"
const failure = "CANARY_RECEIPT_READ_ERROR"

async function evidence(storage: ConversationReadStorage) {
  const rows = await storage.list({ prefix: PERMISSION_DECISION_PREFIX })
  return [...rows.entries()]
}

async function checkedExport(storage: ConversationReadStorage, expected: [] | [PermissionDecisionReceipt]) {
  const input = accountabilityFixture()
  const scope = { ...input.scope, ...range, contentMode: "metadata" as const }
  const conversation = await readConversationAccountabilitySource(storage, input.conversation.state, {
    now: Date.parse(range.to), accountingConversationID: ACCOUNTABILITY_ID,
  })
  const envelope = await exportAccountabilityBundle({ ...input, scope, conversation })
  const complete = expected.length === 1
  // Both stores must match the same projection constructed without the storage reader.
  const reference = await exportAccountabilityBundle({
    ...input, scope,
    conversation: {
      state: accountabilityFixture().conversation.state, decisionReceipts: expected,
      checks: [], publications: [], reviewEvidence: [], ...(complete ? {} : { unavailable: [missing] }),
    },
  })
  assert.equal(canonicalJson(envelope.records), canonicalJson(reference.records))
  assert.equal(canonicalJson(envelope.bundle), canonicalJson(reference.bundle))
  const verified = await verifyAccountabilityBundle(envelope, {
    expected: scope, canaries: [...ACCOUNTABILITY_CANARIES, action, failure],
  })
  assert(verified.ok)
  assert.deepEqual(verified.manifest.filters, scope)
  assert.equal(verified.manifest.complete, complete)
  assert.deepEqual(verified.manifest.gaps, complete ? [] : [{ ...missing, ...range, kind: "source_unavailable" }])
  const source = envelope.bundle.sources.find(entry => entry.source === "conversation")
  assert(source)
  assert.equal(source.status, complete ? "ok" : "partial")
  assert.deepEqual(source.gapCodes, complete ? [] : [missing.reasonCode])
  assert(source.watermark.split(";").includes("decisionReceipts:" + expected.length))
  const decisions = envelope.records.filter(record => record.kind === "decision.permission")
  assert.deepEqual(decisions.map(record => record.payload.receiptID), expected.map(row => row.receiptID))
  for (const decision of decisions) {
    assert.equal(decision.payload.decision, "allow_once")
    assert.equal(decision.payload.outcome, "sent")
    assert.equal(decision.payload.action, null)
    assert.deepEqual(decision.redactions?.map(entry => entry.field), ["payload.action"])
  }
  return envelope
}

export async function exportWithUnavailableReceipts(storage: PermissionDecisionStorage) {
  const template = accountabilityFixture().conversation.decisionReceipts?.[0]
  assert(template)
  // First 32 hex digits of SHA-256 over accounting-conversation-1, a NUL byte and req-1.
  const receipt = { ...template, action, receiptID: "pd_082122826ff0259016d4e50f670965a5" }
  assert.deepEqual(await recordPermissionDecision(storage, { ...template, action }, { now: template.decidedAt }), receipt)
  const rows = await evidence(storage)
  assert.deepEqual(rows.map(([, value]) => value), [receipt])
  let rejected = 0
  const partial = await checkedExport({
    get: storage.get.bind(storage),
    async list<T>(options?: { prefix?: string; limit?: number }) {
      if (options?.prefix === PERMISSION_DECISION_PREFIX) {
        rejected++
        throw new Error(failure)
      }
      return storage.list<T>(options)
    },
  }, [])
  assert.equal(rejected, 1)
  assert.deepEqual(await evidence(storage), rows)
  return { receipt, rows, partial, original: canonicalJson(partial) }
}

export async function verifyReceiptRecovery(
  storage: ConversationReadStorage & PermissionDecisionStorage,
  prior: Awaited<ReturnType<typeof exportWithUnavailableReceipts>>,
) {
  assert.deepEqual(await evidence(storage), prior.rows)
  await checkedExport(storage, [prior.receipt])
  const conflictingReplay = await recordPermissionDecision(storage, {
    ...prior.receipt,
    decision: "deny",
    outcome: "failed",
    reasonCode: "CANARY_CONFLICTING_REPLAY",
    action: "CANARY_CHANGED_ACTION",
  }, { now: prior.receipt.decidedAt + 1 })
  assert.deepEqual(conflictingReplay, prior.receipt)
  assert.deepEqual(await evidence(storage), prior.rows)
  await checkedExport(storage, [prior.receipt])
  assert.equal(canonicalJson(prior.partial), prior.original)
}
