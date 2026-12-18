import { expect, test } from "bun:test"
import {
  listPermissionDecisionReceipts,
  permissionDecisionReceiptSchema,
  recordPermissionDecision,
  type PermissionDecisionReceiptInput,
  type PermissionDecisionStorage,
} from "../src/accountability/permission-receipts"
import { AccountabilityExportError } from "../src/accountability/errors"
import {
  readConversationAccountabilitySource,
  readSettingsAccountabilitySource,
} from "../src/accountability/sources"
import {
  accountabilityFixture, ACCOUNTABILITY_ID, ACCOUNTABILITY_T0,
} from "./accountability-fixture"

function memoryStorage(): PermissionDecisionStorage & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>()
  return {
    entries,
    get: async <T>(key: string) => entries.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { entries.set(key, value) },
    delete: async (key: string) => entries.delete(key),
    list: async <T>(options: { prefix?: string; limit?: number } = {}) => {
      const prefix = options.prefix ?? ""
      const rows = [...entries.entries()].filter(([key]) => key.startsWith(prefix))
      return new Map(rows.slice(0, options.limit ?? 1000)) as unknown as Map<string, T>
    },
  }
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
  const parsed = permissionDecisionReceiptSchema.safeParse({ ...retained[0], extra: true })
  expect(parsed.success).toBe(false)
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
  const broken = {
    get: storage.get,
    list: async () => { throw new Error("unavailable") },
  }
  const degraded = await readConversationAccountabilitySource(broken, state, { now: ACCOUNTABILITY_T0 + 1000 })
  expect(degraded.unavailable?.map((entry) => entry.reasonCode)).toContain("checks_unavailable")
})
