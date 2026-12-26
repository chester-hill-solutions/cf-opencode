import { expect, test } from "bun:test"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle, type TimeRange } from "../src/accountability/export"
import {
  PERMISSION_DECISION_PREFIX, PERMISSION_DECISION_RECEIPT_RETENTION_MS, prunePermissionDecisionReceipts,
  recordPermissionDecision, type PermissionDecisionReceipt, type PermissionDecisionStorage,
} from "../src/accountability/permission-receipts"
import { readConversationAccountabilitySource, type AccountabilityConversationSnapshot } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { defaultSettings } from "../src/settings"
import { accountabilityFixture, ACCOUNTABILITY_ID, ACCOUNTABILITY_T0 } from "./accountability-fixture"

const expired = "permission_receipts_expired"
const other = "other-accounting-conversation"
const iso = (offset: number) => new Date(ACCOUNTABILITY_T0 + offset).toISOString()
const range = (from: number, to: number) => ({ from: iso(from), to: iso(to) })
const window = range(0, 30)
const readTime = (cutoff: number) => ACCOUNTABILITY_T0 + PERMISSION_DECISION_RECEIPT_RETENTION_MS + cutoff

function source() {
  const rows = new Map<string, unknown>()
  const storage: PermissionDecisionStorage = {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    put: async (key, value) => { rows.set(key, value) },
    delete: async key => rows.delete(key),
    list: async <T>({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) =>
      new Map([...rows].filter(([key]) => key.startsWith(prefix)).slice(0, limit)) as Map<string, T>,
    transaction: task => task(storage),
  }
  function write(offset: number, conversationID = ACCOUNTABILITY_ID) {
    const template = accountabilityFixture().conversation.decisionReceipts?.[0]
    if (!template) throw new Error("Missing permission fixture")
    return recordPermissionDecision(storage, {
      ...template, conversationID, requestID: "request-" + offset, reasonCode: "CANARY_REASON_" + offset,
      action: "CANARY_ACTION_" + offset,
    }, { now: ACCOUNTABILITY_T0 + offset })
  }
  async function read(cutoff: number, accountingConversationID?: string, unavailable = false) {
    let scans = 0
    const now = readTime(cutoff)
    const snapshot = await readConversationAccountabilitySource({
      get: storage.get,
      async list<T>(options?: { prefix?: string; limit?: number }) {
        if (options?.prefix === PERMISSION_DECISION_PREFIX) {
          scans++
          if (unavailable) throw new Error("Synthetic receipt read failure")
        }
        return storage.list<T>(options)
      },
    }, { phase: "idle", seen: [], pending: {} }, { now, readAt: new Date(now).toISOString(), accountingConversationID })
    expect(scans).toBe(1)
    return snapshot
  }
  return { rows, storage, read, write }
}

async function project(conversation: AccountabilityConversationSnapshot, bounds?: TimeRange, accountingConversationID = ACCOUNTABILITY_ID) {
  const fixture = accountabilityFixture()
  const scope = { ...fixture.scope, ...bounds, accountingConversationID, contentMode: "metadata" as const }
  const envelope = await exportAccountabilityBundle({
    scope, conversation, exportID: fixture.exportID, generatedAt: conversation.readAt,
    settings: { policy: defaultSettings({}), usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
  })
  expect((await verifyAccountabilityBundle(envelope, { expected: scope, canaries: ["CANARY_ACTION_"] })).ok).toBe(true)
  const summary = envelope.bundle.sources.find(entry => entry.source === "conversation")
  if (!summary) throw new Error("Missing conversation source")
  expect(summary.watermark.split(";")).toContain("decisionReceipts:" + conversation.decisionReceipts?.length)
  const decisions = envelope.records.filter(record => record.kind === "decision.permission")
  return { envelope, summary, requests: decisions.map(record => record.payload.requestID) }
}

function expiryGap(bounds: TimeRange) {
  return { source: "conversation", kind: "not_recorded", reasonCode: expired, ...bounds } as const
}

function expectOmitted(value: unknown, receipt: PermissionDecisionReceipt) {
  const text = canonicalJson(value)
  for (const token of [receipt.requestID, receipt.receiptID, receipt.reasonCode, receipt.action]) {
    if (token) expect(text).not.toContain(token)
  }
}

test("the inclusive retention cutoff keeps the newest receipt and reports an observed in-range expiry", async () => {
  const store = source()
  const first = await store.write(10)
  const last = await store.write(20)
  const before = canonicalJson([...store.rows])
  const early = await store.read(10, ACCOUNTABILITY_ID)
  const initial = await project(early, window)
  expect(initial.requests).toEqual([first.requestID, last.requestID])
  expect(initial.envelope.bundle.complete).toBe(true)
  const original = canonicalJson([early, initial.envelope])

  const mixed = await store.read(20, ACCOUNTABILITY_ID)
  expect(mixed.decisionReceipts).toEqual([last])
  const result = await project(mixed, window)
  expect(result.requests).toEqual([last.requestID])
  expect(result.envelope.bundle.gaps).toEqual([expiryGap(window)])
  expect(result.envelope.bundle.complete).toBe(false)
  expect(result.summary).toMatchObject({ status: "partial", gapCodes: [expired], recordCount: 1 })
  expectOmitted([mixed, result.envelope], first)
  const retained = await project(mixed)
  expect(retained.requests).toEqual([last.requestID])
  expect(retained.envelope.bundle.gaps).toEqual([])

  const narrow = range(0, 15)
  const filtered = await project(mixed, narrow)
  expect(filtered.requests).toEqual([])
  expect(filtered.envelope.bundle.gaps).toHaveLength(2)
  expect(filtered.envelope.bundle.gaps).toContainEqual(expiryGap(narrow))
  expect(filtered.summary.gapCodes).toContain("permission_decisions_outside_range")
  expect(canonicalJson([early, initial.envelope])).toBe(original)
  expect((await verifyAccountabilityBundle(initial.envelope)).ok).toBe(true)
  expect(canonicalJson([...store.rows])).toBe(before)
})

test("a portable expired-only snapshot reports one gap at requested bounds, including either endpoint", async () => {
  const store = source()
  const receipts = [await store.write(10), await store.write(20)]
  const snapshot = await store.read(21, ACCOUNTABILITY_ID)
  expect(snapshot.decisionReceipts).toEqual([])
  const original = canonicalJson(snapshot)
  const portable: AccountabilityConversationSnapshot = JSON.parse(original)
  for (const bounds of [window, range(0, 10), range(20, 30), range(10, 10)]) {
    const { envelope, requests, summary } = await project(portable, bounds)
    expect(requests).toEqual([])
    expect(envelope.bundle.gaps).toEqual([expiryGap(bounds)])
    expect(envelope.bundle.complete).toBe(false)
    expect(summary).toMatchObject({ status: "partial", gapCodes: [expired], recordCount: 0 })
    for (const row of receipts) expectOmitted([portable, envelope], row)
    if (bounds === window) {
      for (const row of receipts) {
        expect(canonicalJson(envelope)).not.toContain(String(row.decidedAt))
        expect(canonicalJson(envelope)).not.toContain(new Date(row.decidedAt).toISOString())
      }
    }
  }
  for (const bounds of [range(0, 9), range(11, 19), range(21, 30), undefined]) {
    const { envelope } = await project(portable, bounds)
    expect(envelope.bundle.gaps).toEqual([])
    expect(envelope.bundle.complete).toBe(true)
  }
  expect(canonicalJson(portable)).toBe(original)
})

test("expiry evidence respects both the reader and export conversation IDs", async () => {
  const store = source()
  await store.write(10)
  await store.write(20, other)
  const scoped = await store.read(21, ACCOUNTABILITY_ID)
  expect((await project(scoped, range(15, 30))).summary.gapCodes).not.toContain(expired)
  expect((await project(scoped, window, other)).summary.gapCodes).not.toContain(expired)
  const unscoped = structuredClone(await store.read(21))
  expect((await project(unscoped, range(0, 15))).summary.gapCodes).toEqual([expired])
  expect((await project(unscoped, range(0, 15), other)).summary.gapCodes).not.toContain(expired)
  expect((await project(unscoped, range(15, 30), other)).summary.gapCodes).toEqual([expired])
})

test("empty, physically pruned and deleted receipts supply no evidence of expiry", async () => {
  const store = source()
  const empty = await project(await store.read(21), window)
  expect(empty.envelope.bundle.gaps).toEqual([])
  await store.write(10)
  await prunePermissionDecisionReceipts(store.storage, { now: readTime(21) })
  expect(store.rows.size).toBe(0)
  expect(await project(await store.read(21), window)).toEqual(empty)
  await store.write(20)
  for (const key of store.rows.keys()) await store.storage.delete(key)
  expect(await project(await store.read(21), window)).toEqual(empty)
})

test("unavailable and malformed receipt reads retain their specific gaps without an inferred expiry", async () => {
  const store = source()
  const row = await store.write(10)
  const unavailable = await project(await store.read(21, ACCOUNTABILITY_ID, true), window)
  expect(unavailable.summary.gapCodes).toEqual(["permission_receipts_unavailable"])
  for (const key of store.rows.keys()) await store.storage.put(key, { ...row, decision: "invalid" })
  const malformed = await project(await store.read(21, ACCOUNTABILITY_ID), window)
  expect(malformed.summary.gapCodes).toEqual(["conversation_source_record_invalid"])
})

test("malformed portable expiry evidence marks the source invalid without claiming a receipt expired", async () => {
  const empty = await source().read(21, ACCOUNTABILITY_ID)
  const pair = { conversationID: ACCOUNTABILITY_ID, decidedAt: ACCOUNTABILITY_T0 + 10 }
  const malformed: unknown[] = [
    null, pair, [null], [{ ...pair, conversationID: "" }], [{ ...pair, decidedAt: Number.MAX_SAFE_INTEGER }],
    [{ ...pair, requestID: "CANARY_UNEXPECTED_FIELD" }],
  ]
  for (const expiredDecisionTimes of malformed) {
    // Simulate an untrusted portable snapshot without changing the reader's typed result.
    const snapshot = Object.assign(structuredClone(empty), { expiredDecisionTimes })
    const { envelope, requests, summary } = await project(snapshot, window)
    expect(requests).toEqual([])
    expect(summary.status).toBe("partial")
    expect(envelope.bundle.gaps).toEqual([{
      source: "conversation", kind: "invalid_source_record", reasonCode: "conversation_source_record_invalid", ...window,
    }])
    expect(canonicalJson(envelope)).not.toContain("CANARY_UNEXPECTED_FIELD")
    expect(canonicalJson(envelope)).not.toContain(String(pair.decidedAt))
  }
})

test("a full receipt scan reports both truncation and the in-range expiry it observed", async () => {
  const store = source()
  const receipt = await store.write(10)
  // Fill the physical scan with older rows outside the range, bypassing writer pruning.
  for (let index = 1; index < 1000; index++) {
    const filler: PermissionDecisionReceipt = {
      ...receipt, decidedAt: ACCOUNTABILITY_T0 - index, requestID: "CANARY_FILLER_" + index,
      receiptID: "pd_" + index.toString(16).padStart(32, "0"),
    }
    const key = PERMISSION_DECISION_PREFIX + String(filler.decidedAt).padStart(16, "0") + ":" + filler.receiptID
    await store.storage.put(key, filler)
  }
  const snapshot = await store.read(21, ACCOUNTABILITY_ID)
  const { envelope, requests, summary } = await project(snapshot, window)
  expect(requests).toEqual([])
  expect(summary.status).toBe("partial")
  expect(envelope.bundle.gaps).toHaveLength(2)
  expect(envelope.bundle.gaps).toContainEqual(expiryGap(window))
  expect(envelope.bundle.gaps).toContainEqual({
    source: "conversation", kind: "truncated", reasonCode: "permission_receipts_truncated", ...window,
  })
  expectOmitted([snapshot, envelope], receipt)
  expect(canonicalJson([snapshot, envelope])).not.toContain("CANARY_FILLER_")
})
