import { expect, test } from "bun:test"
import {
  PERMISSION_DECISION_RECEIPT_LIMIT,
  PERMISSION_DECISION_RECEIPT_RETENTION_MS,
  PERMISSION_RECEIPT_OUTSIDE_WINDOW,
  listPermissionDecisionReceipts,
  permissionDecisionReceiptSchema,
  prunePermissionDecisionReceipts,
  recordPermissionDecision,
  scanPermissionDecisionReceipts,
  type PermissionDecisionReceiptInput,
  type PermissionDecisionStorage,
  type PermissionDecisionTransactionStorage,
} from "../src/accountability/permission-receipts"
import { AccountabilityExportError } from "../src/accountability/errors"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import {
  readConversationAccountabilitySource,
  readSettingsAccountabilitySource,
} from "../src/accountability/sources"
import {
  accountabilityFixture, ACCOUNTABILITY_ID, ACCOUNTABILITY_T0,
} from "./accountability-fixture"

function memoryStorage(): PermissionDecisionStorage & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>()
  let tail: Promise<unknown> = Promise.resolve()
  const storage: PermissionDecisionStorage & { entries: Map<string, unknown> } = {
    entries,
    get: async <T>(key: string) => entries.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { entries.set(key, value) },
    delete: async (key: string) => entries.delete(key),
    list: async <T>(options: { prefix?: string; limit?: number } = {}) => {
      const prefix = options.prefix ?? ""
      const rows = [...entries.entries()].filter(([key]) => key.startsWith(prefix))
      return new Map(rows.slice(0, options.limit ?? 1000)) as unknown as Map<string, T>
    },
    transaction: async <T>(task: (transaction: PermissionDecisionTransactionStorage) => Promise<T>): Promise<T> => {
      const run = tail.then(() => task(storage))
      tail = run.then(() => undefined, () => undefined)
      return run
    },
  }
  return storage
}

function receiptInput(requestID: string, overrides: Partial<PermissionDecisionReceiptInput> = {}): PermissionDecisionReceiptInput {
  return {
    conversationID: ACCOUNTABILITY_ID,
    requestID,
    turnID: "turn_1",
    sessionID: "ses_1",
    decision: "allow_once",
    outcome: "sent",
    reasonCode: "operator_allow_once",
    action: "shell",
    actor: { kind: "unknown", id: null },
    route: "unknown",
    policyRevision: { settingsVersion: 7, policyDigest: null },
    ...overrides,
  }
}

test("permission receipt writer is idempotent per request and records unknown actor or route honestly", async () => {
  const storage = memoryStorage()
  const first = await recordPermissionDecision(storage, receiptInput("req-1"), { now: ACCOUNTABILITY_T0 })
  expect(first.receiptID).toMatch(/^pd_[0-9a-f]{32}$/)
  expect(first.actor).toEqual({ kind: "unknown", id: null })
  expect(first.route).toBe("unknown")
  expect(first.policyRevision).toEqual({ settingsVersion: 7, policyDigest: null })
  const replay = await recordPermissionDecision(storage, receiptInput("req-1", { decision: "deny", outcome: "blocked" }), { now: ACCOUNTABILITY_T0 + 1 })
  expect(replay).toEqual(first)
  expect((await listPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 1 })).length).toBe(1)
  const blocked = await recordPermissionDecision(storage, receiptInput("req-2", {
    decision: "deny", outcome: "blocked", reasonCode: "runtime_upgrade_pending", route: "browser",
    actor: { kind: "session", id: null },
  }), { now: ACCOUNTABILITY_T0 + 2 })
  expect(blocked.outcome).toBe("blocked")
  expect(blocked.route).toBe("browser")
})

test("permission receipts enforce the bounded count, retention and strict schema", async () => {
  const storage = memoryStorage()
  for (let index = 0; index < 5; index++) {
    await recordPermissionDecision(storage, receiptInput("req-" + index), {
      now: ACCOUNTABILITY_T0 + index, limit: 3, retentionMs: 1000,
    })
  }
  const retained = await listPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 10, limit: 3, retentionMs: 1000 })
  expect(retained.map((row) => row.requestID)).toEqual(["req-2", "req-3", "req-4"])
  const expired = await listPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 5000, limit: 3, retentionMs: 1000 })
  expect(expired).toEqual([])
  await expect(recordPermissionDecision(storage, receiptInput("bad-1", { action: "shell\nrm -rf" }), { now: ACCOUNTABILITY_T0 })).rejects.toThrow()
  await expect(recordPermissionDecision(storage, receiptInput("bad-2", { reasonCode: "" }), { now: ACCOUNTABILITY_T0 })).rejects.toThrow()
  await expect(recordPermissionDecision(storage, receiptInput("bad-3", { action: "cat /etc/passwd" }), { now: ACCOUNTABILITY_T0 })).rejects.toThrow()
  const parsed = permissionDecisionReceiptSchema.safeParse({ ...retained[0], extra: true })
  expect(parsed.success).toBe(false)
})

test("permission receipt writes are transactional, idempotent under concurrency and prune malformed rows", async () => {
  const storage = memoryStorage()
  storage.entries.set("permissionDecision:0000000000000000:broken", { schemaVersion: 1, bad: true })
  expect(await scanPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 })).toMatchObject({ invalid: 1, truncated: 0 })
  const [first, second] = await Promise.all([
    recordPermissionDecision(storage, receiptInput("same-request"), { now: ACCOUNTABILITY_T0 }),
    recordPermissionDecision(storage, receiptInput("same-request"), { now: ACCOUNTABILITY_T0 + 1 }),
  ])
  expect(first).toEqual(second)
  expect(storage.entries.size).toBe(1)
  expect((await scanPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 1 })).invalid).toBe(0)
  const storedSnapshot = new Map(storage.entries)
  await expect(recordPermissionDecision(storage, receiptInput("older", {}), { now: ACCOUNTABILITY_T0 - 10, limit: 1 })).rejects.toThrow(
    PERMISSION_RECEIPT_OUTSIDE_WINDOW,
  )
  expect(storage.entries).toEqual(storedSnapshot)
  await expect(recordPermissionDecision(storage, receiptInput("invalid", { action: "cat /etc/passwd" }), { now: ACCOUNTABILITY_T0 + 2 })).rejects.toThrow()
  expect(storage.entries).toEqual(storedSnapshot)
  const retained = await prunePermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 1, limit: 1 })
  expect(retained.length).toBe(1)
  expect(storage.entries.size).toBe(1)
})

test("permission receipt defaults cap at 64 receipts and 30 days", async () => {
  expect(PERMISSION_DECISION_RECEIPT_LIMIT).toBe(64)
  expect(PERMISSION_DECISION_RECEIPT_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000)
  const storage = memoryStorage()
  for (let index = 0; index < 65; index++) {
    await recordPermissionDecision(storage, receiptInput("default-" + index), { now: ACCOUNTABILITY_T0 + index })
  }
  const retained = await listPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(retained.length).toBe(64)
  expect(retained[0]?.requestID).toBe("default-1")
  expect(retained[63]?.requestID).toBe("default-64")
  expect(storage.entries.size).toBe(64)
  const day = 24 * 60 * 60 * 1000
  expect((await listPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 64 + 30 * day })).length).toBe(1)
  expect(await listPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0 + 64 + 30 * day + 1 })).toEqual([])
})

function firstOf<T>(values: readonly T[] | undefined, name: string): T {
  const value = values?.[0]
  if (!value) throw new Error("fixture missing " + name)
  return value
}

function scopedSettingsStorage() {
  const fixture = accountabilityFixture()
  const entries = new Map<string, unknown>()
  const sourceRow = firstOf(fixture.settings.usageSources, "usage source").row
  entries.set("settings", fixture.settings.policy)
  entries.set("usage:2026-12-18:" + ACCOUNTABILITY_ID, { costUSD: 1.25, input: 100, output: 200, sourced: true, updatedAt: ACCOUNTABILITY_T0 })
  entries.set("usage:2026-12-18:other-conversation", { costUSD: 99, input: 1, output: 1 })
  entries.set("usage-source:" + JSON.stringify([ACCOUNTABILITY_ID, "ses_1", "source-1"]), sourceRow)
  entries.set("usage-source:" + JSON.stringify(["other-conversation", "ses_2", "source-2"]), sourceRow)
  entries.set("reservation:" + ACCOUNTABILITY_ID, { conversationID: ACCOUNTABILITY_ID, reservationID: "res-1", date: "2026-12-18", costUSD: 0.5 })
  entries.set("reservation-retired:" + JSON.stringify([ACCOUNTABILITY_ID, "res-old"]), firstOf(fixture.settings.retirements, "retirement"))
  entries.set("usage-cutover:" + ACCOUNTABILITY_ID, fixture.settings.cutover)
  const reconciliation = firstOf(fixture.settings.reconciliations, "reconciliation")
  entries.set("operator-reconciliation:receipt:" + reconciliation.receiptID, reconciliation)
  const storage = {
    get: async <T>(key: string) => entries.get(key) as T | undefined,
    list: async <T>(options: { prefix?: string; limit?: number } = {}) => {
      const prefix = options.prefix ?? ""
      const rows = [...entries.entries()].filter(([key]) => key.startsWith(prefix))
      return new Map(rows.slice(0, options.limit ?? 1000)) as unknown as Map<string, T>
    },
  }
  return { entries, storage }
}

test("settings reader projects only the scoped conversation and refuses an over-limit inventory", async () => {
  const { entries, storage } = scopedSettingsStorage()
  const snapshot = await readSettingsAccountabilitySource(storage, {
    conversationID: ACCOUNTABILITY_ID, now: ACCOUNTABILITY_T0 + 300_000,
  })
  expect(snapshot.policy?.version).toBe(7)
  expect(snapshot.usageRows?.map((row) => row.date)).toEqual(["2026-12-18"])
  expect(snapshot.usageSources?.length).toBe(1)
  expect(snapshot.hold?.reservationID).toBe("res-1")
  expect(snapshot.retirements?.map((row) => row.reservationID)).toEqual(["res-old"])
  expect(snapshot.cutover?.cutoverID).toBe("cut-1")
  expect(snapshot.reconciliations?.length).toBe(1)
  expect(snapshot.invalidRecords).toBeUndefined()
  for (let index = 0; index < 1000; index++) entries.set("usage:2026-12-18:row-" + index, { costUSD: 0 })
  await expect(readSettingsAccountabilitySource(storage, {
    conversationID: ACCOUNTABILITY_ID, now: ACCOUNTABILITY_T0 + 300_000,
  })).rejects.toBeInstanceOf(AccountabilityExportError)
})

test("conversation reader collects source-owned receipts and reports unavailable optional storage", async () => {
  const storage = memoryStorage()
  await recordPermissionDecision(storage, receiptInput("req-reader"), { now: ACCOUNTABILITY_T0 })
  const state = accountabilityFixture().conversation.state
  const snapshot = await readConversationAccountabilitySource(storage, state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(snapshot.decisionReceipts?.map((receipt) => receipt.requestID)).toEqual(["req-reader"])
  expect(snapshot.unavailable).toBeUndefined()
  expect(snapshot.invalidRecords).toBeUndefined()
  const broken = {
    get: storage.get,
    list: async () => { throw new Error("unavailable") },
  }
  const degraded = await readConversationAccountabilitySource(broken, state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(degraded.unavailable?.map((entry) => entry.reasonCode)).toContain("checks_unavailable")
})

test("conversation reader counts over-limit check intents, executions and review evidence", async () => {
  const fixture = accountabilityFixture()
  const state = fixture.conversation.state
  const baseCheck = firstOf(fixture.conversation.checks, "check")
  const intent = baseCheck.intent
  const execution = baseCheck.execution
  if (!intent || !execution) throw new Error("fixture missing check records")
  const intentStorage = memoryStorage()
  for (let index = 0; index < 11; index++) {
    const requestID = crypto.randomUUID()
    intentStorage.entries.set("workspaceCheck:" + requestID, { ...intent, requestID })
  }
  const intentSnapshot = await readConversationAccountabilitySource(intentStorage, state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(intentSnapshot.checks?.length).toBe(10)
  expect(intentSnapshot.invalidRecords).toBeUndefined()
  expect(intentSnapshot.truncated).toContain("check_rows_truncated")
  const exported = accountabilityFixture()
  exported.conversation = intentSnapshot
  const bundle = await exportAccountabilityBundle(exported)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.some((gap) => gap.kind === "truncated" && gap.reasonCode === "check_rows_truncated")).toBe(true)
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
  const executionStorage = memoryStorage()
  for (let index = 0; index < 11; index++) {
    const requestID = crypto.randomUUID()
    const cloned = structuredClone(execution)
    cloned.requestID = requestID
    if (cloned.receipt) cloned.receipt.request.requestID = requestID
    executionStorage.entries.set("workspaceCheckExecution:" + requestID, cloned)
  }
  const executionSnapshot = await readConversationAccountabilitySource(executionStorage, state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(executionSnapshot.checks?.length).toBe(10)
  expect(executionSnapshot.invalidRecords).toBeUndefined()
  expect(executionSnapshot.truncated).toContain("check_rows_truncated")
  const reviewStorage = memoryStorage()
  const review = firstOf(fixture.conversation.reviewEvidence, "review evidence")
  reviewStorage.entries.set("workspaceReviewEvidence", Array.from({ length: 9 }, () => structuredClone(review)))
  const reviewSnapshot = await readConversationAccountabilitySource(reviewStorage, state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(reviewSnapshot.reviewEvidence?.length).toBe(8)
  expect(reviewSnapshot.invalidRecords).toBeUndefined()
  expect(reviewSnapshot.truncated).toContain("review_evidence_truncated")
})

test("conversation reader keeps authoritative latest publication over full history", async () => {
  const storage = memoryStorage()
  const fixture = accountabilityFixture()
  const publication = firstOf(fixture.conversation.publications, "publication")
  const latestID = crypto.randomUUID()
  storage.entries.set("workspacePublication", { ...publication, requestID: latestID })
  storage.entries.set("workspacePublicationJournal", Array.from({ length: 8 }, () => ({
    stage: "completed", receipt: { ...publication, requestID: crypto.randomUUID() },
  })))
  const snapshot = await readConversationAccountabilitySource(storage, fixture.conversation.state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(snapshot.publications?.length).toBe(8)
  expect(snapshot.publications?.[0]?.requestID).toBe(latestID)
  expect(snapshot.truncated).toContain("publication_history_truncated")
  expect(snapshot.invalidRecords).toBeUndefined()
})

test("permission receipt scan reports truncation separately", async () => {
  const storage = memoryStorage()
  for (let index = 0; index < 65; index++) {
    storage.entries.set("permissionDecision:" + String(index).padStart(16, "0") + ":broken", { invalid: true })
  }
  const scan = await scanPermissionDecisionReceipts(storage, { now: ACCOUNTABILITY_T0, limit: 1 })
  expect(scan.truncated).toBe(1)
  expect(scan.invalid).toBe(65)
  expect(scan.receipts).toEqual([])
})

test("conversation reader counts malformed records and over-limit publication history", async () => {
  const storage = memoryStorage()
  storage.entries.set("permissionDecision:0000000000000001:broken", { schemaVersion: 1, bad: true })
  storage.entries.set("workspacePublication", { schemaVersion: 1, bad: true })
  storage.entries.set("workspaceReviewEvidence", [{ schemaVersion: 1, bad: true }])
  storage.entries.set("workspaceCheck:bad", { schemaVersion: 1, bad: true })
  const fixture = accountabilityFixture()
  const snapshot = await readConversationAccountabilitySource(storage, fixture.conversation.state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(snapshot.invalidRecords ?? 0).toBeGreaterThanOrEqual(4)
  fixture.conversation = snapshot
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)

  const history = memoryStorage()
  const publication = firstOf(accountabilityFixture().conversation.publications, "publication")
  history.entries.set("workspacePublicationJournal", Array.from({ length: 9 }, () => ({
    stage: "completed", receipt: { ...publication, requestID: crypto.randomUUID() },
  })))
  const historic = await readConversationAccountabilitySource(history, fixture.conversation.state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(historic.invalidRecords).toBeUndefined()
  expect(historic.truncated).toContain("publication_history_truncated")
  expect(historic.publications?.length).toBe(8)
})
