import { describe, expect, it, vi } from "vitest"
import { baseBackend as backend } from "../src/blood/api-base"
import { ConversationRecoveryActions, type RecoveryActionsOptions } from "../src/conversation/recovery-actions"

async function inspectedSnapshot(recovery: ConversationRecoveryActions, action: string) {
  const response = await recovery.inspect()
  expect(response.status).toBe(200)
  const preview = await response.json<{ snapshotID: string; actions: string[] }>()
  expect(preview.actions).toContain(action)
  expect(preview.snapshotID).toMatch(/^[a-f0-9]{64}$/)
  return preview.snapshotID
}

function ledger(conversationID: string, retirement?: unknown) {
  return { conversationID, snapshotID: "a".repeat(64), holds: [], legacyRows: [], blockers: [], retirement }
}

describe("recovery action fences", () => {
  it("samples status only until the first matching telemetry probe", () => {
    const statuses = [409, 0, 202, 0, 0, 400]
    const response = { get status() { return statuses.shift() ?? NaN } }
    expect(backend.recoveryResponseTelemetry(response)).toEqual({ event: "recovery.blocked", result: "blocked" })
    expect(backend.recoveryResponseTelemetry(response)).toEqual({ event: "recovery.scheduled", result: "scheduled" })
    expect(backend.recoveryResponseTelemetry(response)).toEqual({ event: "recovery.settled", result: "failed" })
    expect(statuses).toEqual([])
  })

  for (const drift of ["epoch", "owner"] as const) {
    it(`refuses ${drift} drift before reopening or scheduling, and releases the lock`, async () => {
      const calls: string[] = []
      const current = { sessionID: "s", budgetReservation: { reservationID: "r", dispatched: true, date: "2026-01-01" } }
      const txn = {
        async get(key: string) {
          calls.push(key)
          if (key === "conversationJobEpoch") return drift === "epoch" ? 8 : 7
          return {
            budgetReservation: {
              dispatched: true, reservationID: "other",
              get date() { throw new Error("read date after owner changed") },
            },
            get sessionID() { throw new Error("read session after owner changed") },
          }
        },
        async delete() { calls.push("delete") },
      }
      const recovery = new ConversationRecoveryActions({
        conversationID: "conversation",
        live: () => ({ admitting: false, pumping: false, activeJobs: 0 }),
        withAdmissionLock: async (task: () => Promise<Response>) => {
          calls.push("lock")
          try { return await task() } finally { calls.push("unlock") }
        },
        store: { get: async () => current, recoveryState: async () => current },
        usage: { ledger: async () => {
          calls.push("ledger")
          return ledger("conversation")
        } },
        storage: { transaction: (fn: (t: typeof txn) => Promise<void>) => fn(txn) },
        jobs: { evidence: async () => ({ sealed: false }), epoch: async () => 7, scheduleRecovery: async () => { calls.push("schedule") } },
      } as unknown as RecoveryActionsOptions)
      const snapshot = await inspectedSnapshot(recovery, "retry")
      expect(calls).toEqual(["ledger"])
      calls.length = 0
      const check = backend.recoveryActionFence
      const fence = vi.spyOn(backend, "recoveryActionFence").mockImplementation(input => {
        calls.push(input.stage)
        return check(input)
      })
      const response = await recovery.act("retry", snapshot).finally(() => fence.mockRestore())
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: `recovery ${drift} changed`, retryable: true })
      expect(calls).toEqual([
        "lock", "ledger", "entry", "ledger", "retry", "conversationJobEpoch",
        ...(drift === "owner" ? ["state"] : []), "unlock",
      ])
      expect(recovery.active).toBe(false)
    })
  }
})


async function cancellation(calls: string[], result: unknown, retirement?: unknown) {
  const budgetReservation = {
    reservationID: "r", dispatched: false,
    get date() { calls.push("captured"); return "2026-99-88" },
  }
  const run = (task: () => Promise<Response>) => task()
  const recovery = new ConversationRecoveryActions({
    conversationID: "c",
    live: () => ({ admitting: false, pumping: false, activeJobs: 0 }),
    withAdmissionLock: run,
    usage: { serialize: run, ledger: async () => ledger("c", retirement) },
    jobs: { evidence: async () => ({ sealed: false }) },
    store: {
      // Snapshot reads use persisted data; only the captured proposal probes the date getter.
      recoveryState: async () => ({
        phase: "admitting", budgetReservation: { reservationID: "r", dispatched: false, date: "2026-99-88" },
      }),
      get: async () => ({ budgetReservation }),
      clearUndispatchedBudgetProposal: async () => { calls.push("clear"); return true },
    },
    settings: { fetch: async () => {
      calls.push("fetch")
      return { ok: true, json: async () => result }
    } },
  } as unknown as RecoveryActionsOptions)
  const snapshot = await inspectedSnapshot(recovery, "cancel_before_dispatch")
  return recovery.act("cancel_before_dispatch", snapshot)
}

it("checks receipt getters in order and preserves shape-only date validation", async () => {
  const calls: string[] = []
  const retirement = {
    conversationID: "c", reservationID: "r", reason: "released", retiredAt: 5, date: "2026-99-88",
  }
  const observed = new Proxy(retirement, {
    get(target, key, receiver) { calls.push(String(key)); return Reflect.get(target, key, receiver) },
  })
  const response = await cancellation(calls, {
    ok: true, released: false,
    get retirement() {
      calls.push("read")
      return calls.includes("clear") ? retirement : observed
    },
  })
  expect(response.status).toBe(200)
  expect(calls).toEqual([
    "fetch", "read", "read", "conversationID", "read", "reservationID", "read", "reason", "read", "reason",
    "read", "retiredAt", "read", "retiredAt", "read", "date", "read", "date", "read", "date",
    "captured", "read", "date", "read", "date", "captured", "clear", "read",
  ])
})

it("stops at a wrong receipt owner without sampling reason or clearing", async () => {
  const calls: string[] = []
  const response = await cancellation(calls, {
    ok: true, released: true,
    retirement: { conversationID: "c", reservationID: "other", get reason() { throw new Error("too early") } },
  })
  expect(response.status).toBe(502)
  expect(calls).toEqual(["fetch"])
})

it("reuses a matching retirement without requiring a receipt timestamp or fetching", async () => {
  const calls: string[] = []
  const response = await cancellation(calls, undefined, {
    conversationID: "c", reservationID: "r", reason: "cancelled_before_dispatch",
  })
  expect(response.status).toBe(200)
  expect(calls).toEqual(["clear"])
})
