import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { retryWork } from "../src/conversation/scheduler"
import { newTurn } from "../src/turns"
import { quotaRefusal } from "../src/tenancy-quota-contract"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import type { KeyValueStorage } from "../src/state"
import { ConversationAdmissions, type ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationBudgetReservations } from "../src/conversation/budget-reservations"
import { ConversationStore, type BudgetReservation } from "../src/state"

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
const runID = "11111111-1111-4111-8111-111111111111"

async function clearSettings(): Promise<void> {
  await runInDurableObject(settings(), async (_instance, state) => state.storage.deleteAll())
  await settings().fetch("https://settings/put", {
    method: "POST",
    body: JSON.stringify({ dailyBudgetUSD: 0 }),
  })
}

function stub(key: string) {
  return env.CONVERSATION.getByName(`C1:${key}`)
}

async function reserve(conversationID: string, reservationID: string): Promise<{ reservationID: string; date: string }> {
  const response = await settings().fetch("https://settings/usage/reserve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationID, reservationID, costUSD: 0.1 }),
  })
  const body = await response.json() as Record<string, unknown>
  if (!response.ok) throw new Error(`reserve failed: ${JSON.stringify(body)}`)
  return body as { reservationID: string; date: string }
}

function release(conversationID: string, reservationID: string, date: string): Promise<Response> {
  return settings().fetch("https://settings/usage/release", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationID, reservationID, date }),
  })
}

async function cancel(conversationID: string, reservationID: string): Promise<Response> {
  const cutover = await settings().fetch(
    `https://settings/usage/cutover?conversationID=${encodeURIComponent(conversationID)}&reservationID=${encodeURIComponent(reservationID)}`,
  )
  const { snapshotID } = await cutover.json() as { snapshotID: string }
  return settings().fetch("https://settings/usage/cancel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationID, reservationID, expectedSnapshotID: snapshotID }),
  })
}

async function ledger(conversationID: string, reservationID: string) {
  const response = await settings().fetch(
    `https://settings/usage/cutover?conversationID=${encodeURIComponent(conversationID)}&reservationID=${encodeURIComponent(reservationID)}`,
  )
  return response.json() as Promise<{ holds: unknown[]; retirement?: { reason: string; released: boolean } }>
}

interface Scheduled {
  kind: string
  at: number
  payload?: { reason?: string }
}

interface StorageCounts {
  get: number
  put: number
  delete: number
  transactions: number
}

/** Counts this harness' DO storage boundary; Settings' own storage is excluded. */
function countStorage(storage: KeyValueStorage, counts: StorageCounts): KeyValueStorage {
  return {
    get<T>(key: string) { counts.get++; return storage.get<T>(key) },
    put(key, value) { counts.put++; return storage.put(key, value) },
    delete(key) { counts.delete++; return storage.delete(key) },
  }
}

function harness(runtime: { id: DurableObjectId; storage: DurableObjectStorage }, options: {
  failAuthority?: boolean
  quota?: ConversationAdmissionsOptions["quota"]
  failWake?: boolean
} = {}) {
  const blocked: { runID: string; reason: string }[] = []
  const scheduled: Scheduled[] = []
  const settingsCalls: string[] = []
  const storageCounts: StorageCounts = { get: 0, put: 0, delete: 0, transactions: 0 }
  const storage: ConversationTransactionStorage = {
    ...countStorage(runtime.storage, storageCounts),
    transaction(run) {
      storageCounts.transactions++
      return runtime.storage.transaction(tx => run(countStorage(tx, storageCounts)))
    },
  }
  const store = new ConversationStore(storage)
  const port = {
    async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
      const url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.toString() : input)
      settingsCalls.push(url.pathname)
      if (options.failAuthority && (url.pathname === "/usage/release" || url.pathname === "/usage/reserve")) {
        throw new Error("settings unavailable")
      }
      return settings().fetch(input, init)
    },
  }
  const budgetReservations = new ConversationBudgetReservations({
    conversationID: runtime.id.toString(),
    storage,
    store,
    settings: () => port,
    jobs: () => ({ cancelQueuedAdmission: async () => {}, observe: async () => {} }),
    beforeDispatch: async () => {},
  })
  let prompts = 0
  const admissions = new ConversationAdmissions({
    conversationID: runtime.id.toString(),
    storage,
    store,
    budgetReservations,
    quota: options.quota,
    session: { ensure: async () => "ses-attempt", baseline: async () => undefined, resumeRevision: async (id) => id },
    verifyRevision: async () => {},
    automation: {
      verify: async () => "scope_changed",
      scopeMatches: async () => true,
      blockOwned: async (ownerRunID, reason) => { blocked.push({ runID: ownerRunID, reason }) },
    },
    recovery: { active: () => false, pumping: () => false, pendingUpgrade: async () => false },
    jobs: () => ({ schedule: async (kind, at, payload) => {
      if (options.failWake) throw new Error("wake rejected")
      scheduled.push({ kind, at, payload })
    } }),
    prompt: async () => { prompts++ },
    settings: async () => ({ streaming: false }),
    delivery: { event: async () => {}, postChunked: async () => {}, count: async () => {} },
    startStream: async () => {},
    waitUntil: () => {},
  })
  return { store, admissions, blocked, scheduled, settingsCalls, storageCounts, prompts: () => prompts }
}

async function seedAutomationHead(store: ConversationStore, hold: BudgetReservation | undefined): Promise<void> {
  await store.patch({
    phase: "idle",
    queue: [{
      id: "q-attempt",
      enqueuedAt: 1,
      source: "http",
      text: "automation task",
      automation: { runID, scope: { profileID: "profile", bindingID: null } },
      attempts: 0,
      nextAttemptAt: 0,
    }],
    ...(hold ? { budgetReservation: hold } : {}),
  })
}

describe("automation hold attempt reconciliation", () => {
  beforeEach(clearSettings)

  it.each([false, true])("counts queued admission through settlement (quota retry: %s)", async retry => {
    await runInDurableObject(stub(`cost-${retry}`), async (_instance, runtime) => {
      let attempts = 0
      const h = harness(runtime, { quota: { preflight: async () => {
        attempts++
        return retry && attempts === 1
          ? { kind: "refused", refusal: quotaRefusal({ limit: "containers", scope: "account", used: 1, max: 1 }) }
          : { kind: "allowed" }
      } } })
      const cost = (label: string, get: number, put: number, transactions: number) => {
        expect(h.storageCounts, label).toEqual({ get, put, delete: 0, transactions })
        Object.assign(h.storageCounts, { get: 0, put: 0, delete: 0, transactions: 0 })
      }
      const turn = newTurn({ digest: "cost", state: "queued", delivery: "queue" })
      const enqueue = () => h.admissions.enqueue("cost", undefined, { turn, idempotencyKey: "cost" })
      const receipt = await enqueue()
      if (receipt.kind !== "enqueued") throw new Error(receipt.kind)
      cost("enqueue", 5, 2, 1)
      const duplicate = await enqueue()
      expect(duplicate.kind).toBe("replayed")
      cost("duplicate", 1, 0, 1)
      expect(h.scheduled).toHaveLength(1)
      const due = () => new ConversationStore(runtime.storage).updateQueueHead(receipt.id, { nextAttemptAt: 0 })
      expect(await due()).toBe(true)
      if (retry) {
        expect(await h.admissions.drainQueue()).toBe(false)
        cost("refusal", 4, 2, 1)
        expect(h.prompts()).toBe(0)
        expect(h.scheduled.at(-1)?.payload?.reason).toBe("queue-quota-retry")
        const scheduler = retryWork({
          store: h.store, current: async () => true, upgrade: async () => false, busy: () => false,
          drain: () => h.admissions.drainQueue(), retry: async () => false,
        })
        expect(await scheduler.admissionRetry({ queueID: receipt.id })).toEqual({ rescheduleAt: h.scheduled.at(-1)?.at })
        cost("early", 1, 0, 0)
        expect(attempts).toBe(1)
        // Move the persisted deadline into the past, outside the measured path.
        expect(await due()).toBe(true)
      }
      expect(await h.admissions.drainQueue()).toBe(true)
      expect(h.prompts()).toBe(1)
      expect(attempts).toBe(retry ? 2 : 1)
      await h.store.settleTurnRecord(turn.id, false)
      cost("dispatch and settle", 13, 5, 3)
      expect((await h.store.getTurn(turn.id))?.state).toBe("completed")
    })
  })

  it("rolls back retry state and the turn blocker when the wake fails", async () => {
    await runInDurableObject(stub("retry-rollback"), async (_instance, runtime) => {
      const h = harness(runtime, { failWake: true })
      const turn = newTurn({ digest: "rollback", state: "queued", delivery: "queue" })
      const head = { id: "head", turnID: turn.id, source: "http", attempts: 0, text: "retry", enqueuedAt: 1 } as const
      await h.store.patch({ phase: "admitting", queue: [head], turns: [turn] })
      const before = await h.store.get()
      const blocked = { code: "quota_exceeded", limit: "containers", scope: "account", used: 1, max: 1 } as const
      await expect(h.admissions.scheduleQueuedRetry(head, 5000, { blocked }, "queue-quota-retry"))
        .rejects.toThrow("wake rejected")
      expect(await h.store.get()).toEqual(before)
    })
  })

  it("retires a hold whose grant acknowledgement was lost without creating a second reservation", async () => {
    const result = await runInDurableObject(stub("attempt-lost-grant"), async (_instance, runtime) => {
      const conversationID = runtime.id.toString()
      const grant = await reserve(conversationID, "attempt-lost-grant")
      const h = harness(runtime)
      // Settings granted the hold; the local date update never landed.
      await seedAutomationHead(h.store, { reservationID: "attempt-lost-grant", dispatched: false })
      Object.assign(h.storageCounts, { get: 0, put: 0, delete: 0, transactions: 0 })
      const drained = await h.admissions.drainQueue()
      expect(h.storageCounts).toEqual({ get: 13, put: 5, delete: 0, transactions: 1 })
      expect(h.prompts()).toBe(0)
      return {
        drained,
        grant,
        hold: (await h.store.get()).budgetReservation,
        queue: (await h.store.get()).queue ?? [],
        blocked: h.blocked,
        reserveCalls: h.settingsCalls.filter((path) => path === "/usage/reserve").length,
        ledger: await ledger(conversationID, "attempt-lost-grant"),
      }
    })
    expect(result.drained).toBe(false)
    expect(result.hold).toBeUndefined()
    expect(result.queue).toEqual([])
    expect(result.blocked).toEqual([{ runID, reason: "scope_changed" }])
    // One re-issued reserve, under the persisted identity: no second reservation.
    expect(result.reserveCalls).toBe(1)
    expect(result.ledger.holds).toEqual([])
    expect(result.ledger.retirement).toMatchObject({ reason: "released", released: true, date: result.grant.date })
  })

  it("recovers a release acknowledgement that was lost after Settings retired the hold", async () => {
    const result = await runInDurableObject(stub("attempt-lost-release"), async (_instance, runtime) => {
      const conversationID = runtime.id.toString()
      const grant = await reserve(conversationID, "attempt-lost-release")
      const released = await release(conversationID, "attempt-lost-release", grant.date)
      const h = harness(runtime)
      // Settings retired the hold; the local clear never landed.
      await seedAutomationHead(h.store, { reservationID: "attempt-lost-release", date: grant.date, dispatched: false })
      const drained = await h.admissions.drainQueue()
      return {
        released: released.status,
        drained,
        hold: (await h.store.get()).budgetReservation,
        queue: (await h.store.get()).queue ?? [],
        blocked: h.blocked,
        ledger: await ledger(conversationID, "attempt-lost-release"),
      }
    })
    expect(result.released).toBe(200)
    expect(result.drained).toBe(false)
    expect(result.hold).toBeUndefined()
    expect(result.queue).toEqual([])
    expect(result.blocked).toEqual([{ runID, reason: "scope_changed" }])
    expect(result.ledger.holds).toEqual([])
    expect(result.ledger.retirement).toMatchObject({ reason: "released", released: true })
  })

  it("accepts an operator retirement that is not a release as a finished attempt", async () => {
    const result = await runInDurableObject(stub("attempt-cancelled"), async (_instance, runtime) => {
      const conversationID = runtime.id.toString()
      const grant = await reserve(conversationID, "attempt-cancelled")
      const cancelled = await cancel(conversationID, "attempt-cancelled")
      const h = harness(runtime)
      // Settings retired the hold before dispatch; the local clear never landed.
      await seedAutomationHead(h.store, { reservationID: "attempt-cancelled", date: grant.date, dispatched: false })
      const drained = await h.admissions.drainQueue()
      return {
        cancelled: cancelled.status,
        drained,
        hold: (await h.store.get()).budgetReservation,
        queue: (await h.store.get()).queue ?? [],
        blocked: h.blocked,
        ledger: await ledger(conversationID, "attempt-cancelled"),
      }
    })
    expect(result.cancelled).toBe(200)
    expect(result.drained).toBe(false)
    expect(result.hold).toBeUndefined()
    expect(result.queue).toEqual([])
    expect(result.blocked).toEqual([{ runID, reason: "scope_changed" }])
    expect(result.ledger.holds).toEqual([])
    expect(result.ledger.retirement).toMatchObject({ reason: "cancelled_before_dispatch", released: true })
  })

  it("retains the attempt and reports the boundary when budget authority is unavailable", async () => {
    const result = await runInDurableObject(stub("attempt-unknown"), async (_instance, runtime) => {
      const conversationID = runtime.id.toString()
      const grant = await reserve(conversationID, "attempt-unknown")
      const h = harness(runtime, { failAuthority: true })
      await seedAutomationHead(h.store, { reservationID: "attempt-unknown", date: grant.date, dispatched: false })
      const drained = await h.admissions.drainQueue()
      return {
        drained,
        hold: (await h.store.get()).budgetReservation,
        queue: (await h.store.get()).queue ?? [],
        blocked: h.blocked,
        scheduled: h.scheduled,
        prompts: h.prompts(),
        ledger: await ledger(conversationID, "attempt-unknown"),
      }
    })
    expect(result.drained).toBe(false)
    expect(result.hold).toMatchObject({ reservationID: "attempt-unknown", dispatched: false })
    expect(result.queue).toHaveLength(1)
    expect(result.queue[0]?.lastError).toContain("budget attempt unknown")
    expect(result.blocked).toEqual([])
    expect(result.prompts).toBe(0)
    expect(result.scheduled).toEqual([expect.objectContaining({ kind: "admission:retry", payload: expect.objectContaining({ reason: "automation-release-retry" }) })])
    expect(result.ledger.holds).toHaveLength(1)
  })

  it("classifies a definitively denied reserve as failed and blocks the run", async () => {
    const result = await runInDurableObject(stub("attempt-denied"), async (_instance, runtime) => {
      await settings().fetch("https://settings/put", {
        method: "POST",
        body: JSON.stringify({ dailyBudgetUSD: 0.01 }),
      })
      const h = harness(runtime)
      await seedAutomationHead(h.store, { reservationID: "attempt-denied", dispatched: false })
      const drained = await h.admissions.drainQueue()
      return {
        drained,
        hold: (await h.store.get()).budgetReservation,
        queue: (await h.store.get()).queue ?? [],
        blocked: h.blocked,
        prompts: h.prompts(),
      }
    })
    expect(result.drained).toBe(false)
    expect(result.hold).toBeUndefined()
    expect(result.queue).toEqual([])
    expect(result.blocked).toEqual([{ runID, reason: "scope_changed" }])
    expect(result.prompts).toBe(0)
  })

  it("classifies a dispatched attempt as committed and never releases it", async () => {
    const result = await runInDurableObject(stub("attempt-committed"), async (_instance, runtime) => {
      const conversationID = runtime.id.toString()
      const grant = await reserve(conversationID, "attempt-committed")
      const h = harness(runtime)
      await h.store.patch({
        budgetReservation: { reservationID: "attempt-committed", date: grant.date, dispatched: true },
      })
      Object.assign(h.storageCounts, { get: 0, put: 0, delete: 0, transactions: 0 })
      const reconcile = Reflect.get(h.admissions, "reconcileAutomationHold") as
        () => Promise<{ disposition: string; retained?: BudgetReservation; detail: string }>
      const attempt = await reconcile.call(h.admissions)
      const storageCounts = { ...h.storageCounts }
      return {
        attempt,
        hold: (await h.store.get()).budgetReservation,
        releaseCalls: h.settingsCalls.filter((path) => path === "/usage/release").length,
        storageCounts,
        ledger: await ledger(conversationID, "attempt-committed"),
      }
    })
    expect(result.attempt).toMatchObject({ disposition: "committed", retained: expect.objectContaining({ dispatched: true }) })
    expect(result.hold).toMatchObject({ dispatched: true })
    expect(result.releaseCalls).toBe(0)
    expect(result.ledger.holds).toHaveLength(1)
    // The committed fast path only reads the local hold: no mutation transaction,
    // state write, or deletion. Settings and the durable ledger are separate DOs.
    expect(result.storageCounts).toEqual({ get: 1, put: 0, delete: 0, transactions: 0 })
  })
})
