import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import type { ConversationJobKind } from "../src/conversation/job-descriptors"
import { sessionJobCapabilities, standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { conversationKey } from "../src/tenancy"
import { OBSERVE_RETRY_MS, prepareObservation, providerDispatch } from "../scripts/standalone-session-recovery"
import { SESSION_OWNER_KEY, verifySessionOwner } from "../src/conversation/session-owner"
import { newTurn } from "../src/turns"
import { ConversationStore } from "../src/state"

const start = Date.parse("2026-12-16T12:00:00Z")

async function seedDispatch(directory: string, key: string) {
  const opened = await openStandaloneConversationStorage(directory, key)
  await verifySessionOwner(opened, true)
  const storage = { ...opened.storage, transaction: opened.transaction }
  const store = new ConversationStore(storage)
  const jobs = standaloneSessionJobs(storage)
  const sessionID = "ses_fixture"
  const reservationID = "operation-" + key
  const turn = newTurn({ delivery: "queue", digest: "synthetic", state: "dispatched" })
  const hold = { reservationID, date: "2026-12-17", dispatched: true }
  await store.patch({
    phase: "admitting", sessionID, turnID: turn.id, runStartedAt: start, budgetReservation: hold,
    turns: [{ ...turn, startedAt: start, sessionID, reservationID, runtimeGeneration: "original" }],
  })
  await jobs.observe(0, { sessionID, reservationID, reservationDate: hold.date })
  const wake = await jobs.next()
  if (!wake) throw new Error("missing observation")
  const receipt = { type: "user", sessionID, id: `msg_${reservationID}` }
  return { opened, storage, store, jobs, turn, hold, wake, receipt }
}

type Dispatch = Awaited<ReturnType<typeof seedDispatch>>

async function withDispatch(check: (dispatch: Dispatch, directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "receipt-race-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const dispatch = await seedDispatch(directory, "first")
    try { await check(dispatch, directory) }
    finally { await dispatch.opened.close() }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("the one-shot provider grant refuses a redated hold even when the operation is unchanged", () =>
  withDispatch(async ({ opened, store, hold, receipt }) => {
    const principal = { tenantID: "first", agentID: "default" }
    const conversationID = conversationKey(principal, "first")
    const provider = providerDispatch(conversationID, 1, () => true,
      (read, active) => opened.transaction(read, active))
    provider.issued(receipt.sessionID, hold.reservationID, hold.date)
    const grant = provider.current()
    if (!grant) throw new Error("Missing grant")
    const scope = { principal, conversationID, operationID: hold.reservationID, revision: 1,
      audience: "provider" as const, model: "portable" }
    await store.patch({ budgetReservation: { ...hold, date: "2026-12-18" } })
    expect(await grant.claim(scope)).toBe(false)
    await store.patch({ budgetReservation: hold })
    expect(await grant.claim(scope)).toBe(false)
  }))

const races: Record<string, (dispatch: Dispatch) => Promise<unknown>> = {
  generation: ({ store, turn }) => store.transitionTurn(turn.id, { runtimeGeneration: "next" }),
  sealed: ({ storage }) => storage.put("lifecycleJobsSealed", true),
  marker: ({ storage }) => storage.delete(SESSION_OWNER_KEY),
  epoch: ({ storage }) => storage.put("conversationJobEpoch", 2),
  revision: ({ store, turn }) => store.transitionTurn(turn.id, { revision: {
    bindingID: crypto.randomUUID(), base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40),
    remoteHead: null, sessionID: "ses_fixture",
  } }),
  operation: ({ store, hold }) => store.patch({ budgetReservation: { ...hold, reservationID: "next" } }),
  token: ({ jobs, wake }) => jobs.observe(Date.now() + 60_000, wake.payload),
  cancellation: ({ store, turn }) => store.transitionTurn(turn.id, {
    cancellation: { requested: true, observedStop: false, settled: false },
  }),
  removed: ({ jobs, wake }) => jobs.acknowledge(wake.kind, wake.token),
}

for (const [field, change] of Object.entries(races)) {
  test(`a late receipt cannot commit after a change to ${field}`, () => withDispatch(async dispatch => {
    const { storage, wake, jobs, store, receipt } = dispatch
    let expectedWake = await jobs.next()
    let expectedState = await store.get()
    const result = await prepareObservation(storage, wake, async () => {
      await change(dispatch)
      expectedWake = await jobs.next()
      expectedState = await store.get()
      return [receipt]
    }, new AbortController().signal)
    expect(result).toBe("stale")
    expect(await jobs.next()).toEqual(expectedWake)
    expect(await store.get()).toEqual(expectedState)
  }))
}

test("a slow lookup leaves another key responsive and only one same-key completion commits", () =>
  withDispatch(async (first, directory) => {
    const other = await seedDispatch(directory, "other")
    const signal = new AbortController().signal
    try {
      const winner = await prepareObservation(first.storage, first.wake, async () => {
        expect(await prepareObservation(other.storage, other.wake, async () => [other.receipt], signal)).toBe("reconciled")
        expect(await prepareObservation(first.storage, first.wake, async () => [first.receipt], signal)).toBe("reconciled")
        return [first.receipt]
      }, signal)
      expect(winner).toBe("stale")
      expect((await first.store.get()).phase).toBe("running")
      expect((await other.store.get()).phase).toBe("running")
    } finally {
      await other.opened.close()
    }
  }))

test("receipt recovery requires one exact prompt after the assistant baseline", () => withDispatch(async dispatch => {
  const { storage, store, jobs, receipt, hold } = dispatch
  const baseline = { type: "assistant", id: "before" }
  const other = { ...receipt, id: "msg_other" }
  await store.patch({ turnBaseline: baseline.id })
  async function observe(history: unknown[]) {
    await jobs.observe(0, dispatch.wake.payload)
    const due = await jobs.next()
    if (!due) throw new Error("missing observation")
    return prepareObservation(storage, due, async () => history, new AbortController().signal)
  }
  for (const history of [
    [receipt, baseline], [receipt], [baseline, receipt, other], [baseline, other, receipt],
    [baseline, receipt, null], [baseline, receipt, { ...baseline, sessionID: "foreign" }],
  ]) {
    expect(await observe(history)).toBe("unknown")
    expect(await store.get()).toMatchObject({ phase: "admitting", budgetReservation: hold })
  }
  const history = [other, baseline, { type: "user", id: receipt.id }, { type: "assistant", id: "after" }]
  expect(await observe(history)).toBe("reconciled")
}))

test("unrelated receipts and unavailable history cannot confirm a prompt", () => withDispatch(async dispatch => {
  const { storage, store, jobs, receipt, hold } = dispatch
  for (const response of [[{ ...receipt, type: "assistant" }], [{ ...receipt, id: "msg_other" }],
    [{ ...receipt, sessionID: "other" }], [receipt, receipt], null]) {
    const pending = await jobs.next()
    if (!pending) throw new Error("lost observation")
    await jobs.observe(0, pending.payload)
    const wake = await jobs.next()
    if (!wake) throw new Error("missing observation")
    const result = await prepareObservation(storage, wake, async () => {
      if (!response) throw new Error("unavailable")
      return response
    }, new AbortController().signal)
    expect(result).toBe("unknown")
    expect(await store.get()).toMatchObject({ phase: "admitting", budgetReservation: hold })
  }
}))

test("shutdown cancels a stalled receipt read without consuming its wake", () => withDispatch(async dispatch => {
  const { storage, store, jobs, hold, wake } = dispatch
  const shutdown = new AbortController()
  const result = await prepareObservation(storage, wake, async () => {
    shutdown.abort()
    return new Promise<never>(() => {})
  }, shutdown.signal)
  expect(result).toBe("stale")
  expect(await jobs.next()).toEqual(wake)
  expect((await store.get()).budgetReservation).toEqual(hold)
}))

test("future observations and unsupported descriptors do not dispatch", () => withDispatch(async dispatch => {
  const { storage, jobs, wake } = dispatch
  await jobs.observe(Date.now() + 60_000, wake.payload)
  const future = await jobs.next()
  if (!future) throw new Error("missing future wake")
  let reads = 0
  expect(await prepareObservation(storage, future, async () => {
    reads++
    return []
  }, new AbortController().signal)).toBe("stale")
  expect(reads).toBe(0)
  for (const kind of Object.keys(sessionJobCapabilities) as ConversationJobKind[]) {
    if (!sessionJobCapabilities[kind]) await expect(jobs.schedule(kind, 0)).rejects.toThrow("Unsupported standalone session job")
  }
  expect(await jobs.next()).toEqual(future)
}))

test("unknown observation receipt renewal stays at the bounded retry cadence", () => withDispatch(async dispatch => {
  const { storage, store, jobs } = dispatch
  const before = Date.now()
  const pendingWake = await jobs.next()
  if (!pendingWake) throw new Error("missing observation")
  await jobs.observe(0, pendingWake.payload)
  const due = await jobs.next()
  if (!due) throw new Error("missing due observation")
  const result = await prepareObservation(storage, due, async () => [], new AbortController().signal)
  expect(result).toBe("unknown")
  const next = await jobs.next()
  if (!next) throw new Error("missing renewal")
  expect(next.kind).toBe("turn:observe")
  expect(next.time).toBeGreaterThanOrEqual(before + OBSERVE_RETRY_MS)
  expect(next.time).toBeLessThanOrEqual(Date.now() + OBSERVE_RETRY_MS)
  expect((await store.get()).budgetReservation).toEqual(dispatch.hold)
}))
