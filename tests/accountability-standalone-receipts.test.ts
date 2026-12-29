import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  openStandaloneConversationStorage, openStandaloneConversationStorageOwner,
  provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { canonicalJson, compareCodeUnits } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  PERMISSION_DECISION_PREFIX, PERMISSION_DECISION_RECEIPT_RETENTION_MS, recordPermissionDecision,
  type PermissionDecisionStorage,
} from "../src/accountability/permission-receipts"
import type { AccountabilityGap } from "../src/accountability/schema"
import { readConversationAccountabilitySource, type AccountabilityConversationSnapshot } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { ConversationStore } from "../src/state"
import {
  checkParityRows, executionGap, publicationGap, verifyCheckParity, verifyCheckRecovery, type CheckGap,
} from "./accountability-check-parity"
import { combinedNow, combinedSettingsRows, guard, readCombined, seedCombinedConversation } from "./accountability-combined-parity"
import { accountabilityFixture, ACCOUNTABILITY_ID, ACCOUNTABILITY_T0 } from "./accountability-fixture"
import { exportWithUnavailableReceipts, verifyReceiptRecovery } from "./accountability-receipt-recovery"
import { verifyReceiptRetention, writeRetentionReceipts } from "./accountability-receipt-retention"
import { settingsParityScope } from "./accountability-settings-parity"

const now = ACCOUNTABILITY_T0 + 1000
const page = { prefix: PERMISSION_DECISION_PREFIX, limit: 1000 }
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "accountability-receipts-"))
  await provisionStandaloneConversationStorage(directory)
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

async function withStore<T>(run: (store: StandaloneConversationStorage) => Promise<T>) {
  const store = await openStandaloneConversationStorage(directory, ACCOUNTABILITY_ID)
  try { return await run(store) } finally { await store.close() }
}

function fixtureReceipt() {
  const receipt = accountabilityFixture().conversation.decisionReceipts?.[0]
  if (!receipt) throw new Error("Missing fixture permission receipt")
  return receipt
}

async function snapshot(store: StandaloneConversationStorage) {
  const database = join(directory, "workspace-tools.sqlite")
  const before = await readFile(database)
  const { state } = accountabilityFixture().conversation
  const result = await store.transaction(tx => readConversationAccountabilitySource(tx, state, {
    now, accountingConversationID: ACCOUNTABILITY_ID,
  }))
  expect((await readFile(database)).equals(before)).toBe(true)
  return result
}

async function verifiedDecisions(conversation: AccountabilityConversationSnapshot, gap?: Pick<AccountabilityGap, "kind" | "reasonCode">) {
  const envelope = await exportAccountabilityBundle({ ...accountabilityFixture(), conversation })
  const source = envelope.bundle.sources.find(entry => entry.source === "conversation")
  expect(source?.status).toBe(gap ? "partial" : "ok")
  expect(source?.gapCodes).toEqual(gap ? [gap.reasonCode] : [])
  expect(envelope.bundle.complete).toBe(!gap)
  expect(envelope.bundle.gaps).toEqual(gap ? [{ ...gap, source: "conversation", from: null, to: null }] : [])
  expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
  return envelope.records.filter(record => record.kind === "decision.permission")
}

test("a successful empty SQLite receipt scan is complete", async () => {
  const conversation = await withStore(snapshot)
  expect(conversation.decisionReceipts).toEqual([])
  expect(await verifiedDecisions(conversation)).toEqual([])
})

async function sqliteParity(gap?: CheckGap) {
  const seed = checkParityRows()
  const expected = [...seed].sort(([left], [right]) => compareCodeUnits(left, right))
  async function read(store: StandaloneConversationStorage, outage?: CheckGap) {
    const rows = () => store.transaction(tx => tx.list({ prefix: "", limit: 1000 }))
    expect(isDeepStrictEqual([...await rows()], expected)).toBe(true)
    const result = await store.transaction(tx => verifyCheckParity({ get: tx.get.bind(tx), list: tx.list.bind(tx) }, outage))
    expect(isDeepStrictEqual([...await rows()], expected)).toBe(true)
    return result
  }

  const before = await withStore(async store => {
    await store.transaction(async tx => {
      for (const [key, value] of seed) await tx.put(key, value)
    })
    return read(store, gap)
  })
  const reopened = await withStore(read)
  if (gap) verifyCheckRecovery(gap, before, reopened)
  else expect(reopened.canonical).toBe(before.canonical)
}

test("SQLite preserves check and draft evidence across close and reopen", () => sqliteParity())

for (const gap of [executionGap, publicationGap] as const) {
  test(`SQLite recovers from injected ${gap} at the reader boundary after reopen`, () => sqliteParity(gap))
}

function receiptStorage(store: StandaloneConversationStorage): PermissionDecisionStorage {
  return {
    ...store.storage, transaction: store.transaction,
    list<T>(options?: { prefix?: string; limit?: number }) {
      return store.transaction(tx => tx.list<T>(options))
    },
  }
}

async function combinedSQLite(checkOriginal?: () => void) {
  const owner = await openStandaloneConversationStorageOwner(directory)
  const attempts: string[] = []
  function reject(effect: string): never {
    attempts.push(effect)
    throw new Error("Unexpected SQLite export effect")
  }
  try {
    const local = owner.scope(ACCOUNTABILITY_ID)
    const central = owner.scope(settingsParityScope)
    const rows = combinedSettingsRows()
    if (!checkOriginal) {
      await seedCombinedConversation(receiptStorage(local))
      await central.transaction(async tx => {
        for (const [key, value] of rows) await tx.put(key, value)
      })
    }
    const snapshot = async () => ({
      local: await local.transaction(tx => tx.list()),
      central: await central.transaction(tx => tx.list()),
    })
    const before = await snapshot()
    expect(isDeepStrictEqual(before.central, rows)).toBe(true)
    const readLocal = () => local.transaction(async tx => {
      const reader = guard(tx, reject)
      const state = await new ConversationStore(reader).get()
      return readConversationAccountabilitySource(reader, state, { now: combinedNow, accountingConversationID: ACCOUNTABILITY_ID })
    })
    const envelope = await readCombined(
      readLocal, read => central.transaction(tx => read(guard(tx, reject))),
      checkOriginal && (async () => {
        expect(isDeepStrictEqual(await snapshot(), before)).toBe(true)
        checkOriginal()
      }),
    )
    expect(isDeepStrictEqual(await snapshot(), before)).toBe(true)
    return { before, envelope }
  } finally {
    await owner.close()
    expect(attempts).toEqual([])
  }
}

test("SQLite retries combined evidence after ledger reopen and a Settings inventory refusal", async () => {
  const original = await combinedSQLite()
  const bytes = canonicalJson(original.envelope)
  const recovered = await combinedSQLite(() => expect(canonicalJson(original.envelope)).toBe(bytes))
  expect(isDeepStrictEqual(recovered, original)).toBe(true)
  expect(canonicalJson(original.envelope)).toBe(bytes)
})

test("SQLite exports the default retained decisions across reopen and the 30-day cutoff", async () => {
  const rows = await withStore(store => writeRetentionReceipts(receiptStorage(store)))
  await withStore(store => store.transaction(tx => verifyReceiptRetention(tx, rows)))
})

test("a fresh export recovers an unavailable receipt after SQLite close and reopen", async () => {
  const prior = await withStore(store => exportWithUnavailableReceipts(receiptStorage(store)))
  await withStore(store => verifyReceiptRecovery(receiptStorage(store), prior))
})

test("a retained permission decision survives SQLite close and reopen and verifies offline", async () => {
  const receipt = await withStore(store => recordPermissionDecision(receiptStorage(store), fixtureReceipt(), { now: ACCOUNTABILITY_T0 }))
  await withStore(async store => {
    const before = await store.transaction(tx => tx.list(page))
    expect([...before.values()]).toEqual([receipt])
    const conversation = await snapshot(store)
    expect(conversation.decisionReceipts).toEqual([receipt])
    const decisions = await verifiedDecisions(conversation)
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.payload).toMatchObject({
      receiptID: receipt.receiptID, requestID: receipt.requestID, decision: "allow_once", outcome: "sent",
    })
    expect(await store.transaction(tx => tx.list(page))).toEqual(before)
  })
})

// Seed physical rows directly so the normal writer's retention policy cannot prune the boundary fixture.
async function seedRows(store: StandaloneConversationStorage, count: number, expired = 0) {
  const template = fixtureReceipt()
  const rows = Array.from({ length: count }, (_, index) => ({
    ...template, receiptID: "pd_" + index.toString(16).padStart(32, "0"), requestID: "request-" + index,
    decidedAt: ACCOUNTABILITY_T0 + index - (index < expired ? PERMISSION_DECISION_RECEIPT_RETENTION_MS : 0),
  }))
  await store.transaction(async tx => {
    for (const row of rows) {
      const key = PERMISSION_DECISION_PREFIX + String(row.decidedAt).padStart(16, "0") + ":" + row.receiptID
      await tx.put(key, row)
    }
  })
  return rows
}

test("the SQLite snapshot retains all 999 eligible decisions below the physical scan limit", async () => {
  await withStore(async store => {
    const rows = await seedRows(store, 999)
    const conversation = await snapshot(store)
    expect(conversation.decisionReceipts).toEqual(rows)
    expect(conversation.invalidRecords).toBeUndefined()
    expect(conversation.unavailable).toBeUndefined()
    expect(conversation.truncated).toBeUndefined()
  })
})

test("a full SQLite page reports truncation even when only one decision is unexpired", async () => {
  await withStore(async store => {
    const rows = await seedRows(store, 1000, 999)
    const conversation = await snapshot(store)
    expect(conversation.decisionReceipts).toEqual(rows.slice(-1))
    expect(conversation.truncated).toEqual(["permission_receipts_truncated"])
    const decisions = await verifiedDecisions(conversation, { kind: "truncated", reasonCode: "permission_receipts_truncated" })
    expect(decisions.map(record => record.payload.receiptID)).toEqual(rows.slice(-1).map(row => row.receiptID))
  })
})

test("SQLite rejects an overflowing list and the snapshot reports unavailable receipts", async () => {
  await withStore(async store => {
    await seedRows(store, 1001, 1000)
    await expect(store.transaction(tx => tx.list(page))).rejects.toThrow("Standalone conversation list cap exceeded (1000)")
    const conversation = await snapshot(store)
    expect(conversation.decisionReceipts).toEqual([])
    expect(conversation.unavailable).toEqual([{ source: "conversation", reasonCode: "permission_receipts_unavailable" }])
    const decisions = await verifiedDecisions(conversation, { kind: "source_unavailable", reasonCode: "permission_receipts_unavailable" })
    expect(decisions).toEqual([])
  })
})

test("the SQLite reader counts malformed and out-of-scope receipts without losing a valid decision", async () => {
  await withStore(async store => {
    const valid = await seedRows(store, 1)
    await store.transaction(async tx => {
      await tx.put(PERMISSION_DECISION_PREFIX + "malformed", { schemaVersion: 1 })
      await tx.put(PERMISSION_DECISION_PREFIX + "other", { ...fixtureReceipt(), conversationID: "other-conversation" })
    })
    const conversation = await snapshot(store)
    expect(conversation.invalidRecords).toBe(2)
    expect(conversation.decisionReceipts).toEqual(valid)
    const decisions = await verifiedDecisions(conversation, { kind: "invalid_source_record", reasonCode: "conversation_source_record_invalid" })
    expect(decisions.map(record => record.payload.receiptID)).toEqual(valid.map(row => row.receiptID))
  })
})
