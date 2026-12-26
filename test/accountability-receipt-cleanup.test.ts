import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  PERMISSION_DECISION_PREFIX, recordPermissionDecision, type PermissionDecisionReceipt,
} from "../src/accountability/permission-receipts"
import { readConversationAccountabilitySource } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { defaultSettings } from "../src/settings"
import { ConversationStore } from "../src/state"
import { ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_T0 } from "../tests/accountability-fixture"

const now = ACCOUNTABILITY_T0 + 1000
const requestID = "req-cleanup"

function writeDecision(key: string, decision: "allow_once" | "deny", phase?: "idle" | "settling") {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
    if (phase) await runtime.storage.put("state", { phase, seen: [], pending: {} })
    const receipt = await recordPermissionDecision(runtime.storage, {
      conversationID: runtime.id.toString(), requestID, turnID: null, sessionID: null,
      decision, outcome: "sent", reasonCode: "operator_" + decision, action: "shell",
      actor: { kind: "session", id: null }, route: "browser",
      policyRevision: { settingsVersion: 1, policyDigest: null },
    }, { now: ACCOUNTABILITY_T0 + (decision === "deny" ? 500 : 0) })
    expect(receipt).toMatchObject({ conversationID: runtime.id.toString(), requestID, decision, outcome: "sent" })
    return receipt
  })
}

async function checkedExport(key: string, receipt?: PermissionDecisionReceipt) {
  const expected = receipt ? [receipt] : []
  const conversation = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
    const rows = await runtime.storage.list({ prefix: PERMISSION_DECISION_PREFIX })
    expect([...rows.values()]).toEqual(expected)
    const state = await new ConversationStore(runtime.storage).get()
    return readConversationAccountabilitySource(runtime.storage, state, {
      now, accountingConversationID: runtime.id.toString(),
    })
  })
  expect(conversation.decisionReceipts).toEqual(expected)
  // Only the conversation state and evidence come from the Durable Object.
  const scope = {
    tenantID: "default", agentID: "default", conversationKey: key,
    accountingConversationID: env.CONVERSATION.idFromName(key).toString(), contentMode: "metadata" as const,
  }
  const envelope = await exportAccountabilityBundle({
    scope, conversation, now, exportID: ACCOUNTABILITY_EXPORT_ID,
    settings: { policy: defaultSettings({}), usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
  })
  expect((await verifyAccountabilityBundle(envelope, { expected: scope })).ok).toBe(true)
  const source = envelope.bundle.sources.find(entry => entry.source === "conversation")
  expect(source?.watermark.split(";")).toContain("decisionReceipts:" + expected.length)
  expect(source?.gapCodes.filter(code => code.startsWith("permission_"))).toEqual([])
  const decisions = envelope.records.filter(record => record.kind === "decision.permission")
  expect(decisions.map(({ payload, occurredAt }) => ({
    receiptID: payload.receiptID, requestID: payload.requestID, decision: payload.decision, outcome: payload.outcome, occurredAt,
  }))).toEqual(expected.map(row => ({
    receiptID: row.receiptID, requestID, decision: row.decision, outcome: row.outcome, occurredAt: new Date(row.decidedAt).toISOString(),
  })))
  return envelope
}

async function cleanup(key: string, action: "reset" | "delete", status: 200 | 409) {
  await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
    const response = await instance.fetch(new Request(`https://conversation/${action}`, {
      method: action === "reset" ? "POST" : "DELETE",
    }))
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject(status === 200
      ? { ok: true }
      : { ok: false, error: expect.stringContaining("unresolved work") })
  })
}

describe.each(["reset", "delete"] as const)("permission exports after %s", action => {
  it("clears the decision across eviction and allows a fresh decision for the same request", async () => {
    const key = `C1:receipt-cleanup-${action}`
    const other = key + "-other"
    const original = await writeDecision(key, "allow_once", "idle")
    const unaffected = await writeDecision(other, "allow_once", "idle")
    expect(unaffected.receiptID).not.toBe(original.receiptID)
    const prior = await checkedExport(key, original)
    const bytes = canonicalJson(prior)

    await cleanup(key, action, 200)
    await checkedExport(key)
    await evictDurableObject(env.CONVERSATION.getByName(key))
    const cleared = canonicalJson(await checkedExport(key))
    expect(cleared).not.toContain(original.receiptID)
    expect(cleared).not.toContain(requestID)

    const replacement = await writeDecision(key, "deny")
    expect(replacement).toMatchObject({ receiptID: original.receiptID, decidedAt: ACCOUNTABILITY_T0 + 500 })
    await checkedExport(key, replacement)
    await evictDurableObject(env.CONVERSATION.getByName(other))
    await checkedExport(other, unaffected)
    expect(canonicalJson(prior)).toBe(bytes)
  })

  it("keeps the original decision exactly once across eviction when cleanup is refused", async () => {
    const key = `C1:receipt-cleanup-${action}-refused`
    const original = await writeDecision(key, "allow_once", "settling")
    const prior = await checkedExport(key, original)
    const bytes = canonicalJson(prior)

    await cleanup(key, action, 409)
    await checkedExport(key, original)
    await evictDurableObject(env.CONVERSATION.getByName(key))
    await checkedExport(key, original)
    expect(canonicalJson(prior)).toBe(bytes)
  })
})
