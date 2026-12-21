import { slackDeadline } from "./helpers/slack-deadline"
import { browserRequest } from "./helpers/agent-switch"
import type { WorkExtension } from "../src/questions"
import { agentToolRoute, isAgentToolRoute } from "../src/agent-tool-route"
import { agentToolToken } from "../src/agent-tool-token"
import { grantTurnExtension, requestTurnExtension } from "../src/conversation/turn-deadline-extension"
import { projectStoredTurnObservation } from "../src/conversation/turn-deadline-observation"
import { acceptedPatch } from "../src/conversation/admission-bookkeeping"
import { A1, B1, AUTH_ORIGIN, browserEnv, browserLogin, conversation, matrixDb, prepareIsolationMatrix } from "./helpers/isolation-matrix"
import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, expect, it } from "vitest"
import type { Conversation } from "../src/conversation"
import { ConversationBudgetReservations, type ConversationBudgetReservationsOptions } from "../src/conversation/budget-reservations"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import {
  advanceTurnDeadlineClock as advance, bindTurnDeadlineClock as bind, loadTurnDeadlineClock as load,
  recordTurnWait, resolveDispatchDeadline, TURN_DEADLINE_CLOCK_KEY as key,
  type TurnDeadlineBinding, type TurnDeadlineSample,
} from "../src/conversation/turn-deadline-clock"
import { ConversationStore, type ConversationState } from "../src/state"
import { resolveTurnDeadline } from "../src/turn-deadline"
import { newTurn, turnDigest, type TurnRecord } from "../src/turns"
import { clearAlarm } from "./helpers/alarms"

const reservation = { reservationID: "hold-a", date: "2026-12-14", dispatched: false }
const deadlinePolicy = {
  admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200, warnAfterMs: 30, steerAfterMs: 60, stopAfterMs: 90 },
  agent: { warnAfterMs: 20, stopAfterMs: 80 }, workOrder: { warnAfterMs: null, wallAfterMs: 150 },
}
const expectedPolicy = { warnAfterMs: null, steerAfterMs: 60, stopAfterMs: 80, wallAfterMs: 150 }
const fresh = () => env.CONVERSATION.getByName(name)
const scheduler = (instance: Conversation) => Reflect.get(instance, "scheduler") as ConversationScheduler
const reservations = (instance: Conversation) => Reflect.get(instance, "budgetReservations") as ConversationBudgetReservations
let name: string

afterEach(async () => {
  await clearAlarm(fresh(), { beforeClear: instance => scheduler(instance).reset() })
})

function fixture() {
  name = "deadline-" + crypto.randomUUID()
  return fresh()
}

async function setup(instance: Conversation, storage: DurableObjectStorage) {
  expect((await instance.fetch(new Request("https://conversation/health"))).status).toBe(200)
  const store = new ConversationStore(storage)
  await store.patch({ phase: "admitting", budgetReservation: reservation })
  return store
}

async function start(instance: Conversation, storage: DurableObjectStorage, tracked = true) {
  const store = await setup(instance, storage)
  const turn = tracked ? newTurn({ state: "accepted", delivery: "queue", digest: "tracked" }) : undefined
  const budget = reservations(instance)
  expect(await budget.markDispatched(reservation, "initial", { turn }, deadlinePolicy)).toBe(true)
  const { runStartedAt } = await store.get()
  if (runStartedAt === undefined) throw new Error("Dispatch was not recorded")
  const binding: TurnDeadlineBinding = {
    runStartedAt, reservationID: reservation.reservationID, reservationDate: reservation.date,
    ...(turn ? { turnID: turn.id } : {}),
  }
  await store.patch({ phase: "running" })
  const sample = (version: number, offset: number, openQuestions = 0, openApprovals = 0): TurnDeadlineSample =>
    ({ version, atMs: runStartedAt + offset, complete: true, openQuestions, openApprovals })
  return { budget, store, binding, sample }
}

function jobs(storage: DurableObjectStorage) {
  return storage.sql.exec<{ id: string; payload: string }>(
    "SELECT id, payload FROM cf_agents_jobs WHERE capability = 'conversation-jobs' AND id IN ('admission:retry', 'turn:observe')",
  ).toArray()
}

// Faults bracket the real transaction. Keep the fixture's scheduler and storage intact.
function interrupted(instance: Conversation, fault: "rollback" | "lost-ack") {
  const options = Reflect.get(reservations(instance), "options") as ConversationBudgetReservationsOptions
  const original = options.storage
  let staged: unknown
  const storage: ConversationBudgetReservationsOptions["storage"] = {
    get: k => original.get(k), put: (k, v) => original.put(k, v), delete: k => original.delete(k),
    async transaction(run) {
      await original.transaction(async txn => {
        await run(txn)
        staged = await txn.get(key)
        if (fault === "rollback") throw new Error("synthetic rollback")
      })
      throw new Error("synthetic lost acknowledgement")
    },
  }
  const budget = new ConversationBudgetReservations({ ...options, storage })
  return { budget, storage, staged: () => staged }
}

it("accepts only plain trusted dispatch policy fields before binding", () => {
  expect(resolveDispatchDeadline()).toBeNull()
  expect(resolveDispatchDeadline({ admin: { enabled: false } })).toBeNull()
  expect(resolveDispatchDeadline(deadlinePolicy)).toStrictEqual(expectedPolicy)
  const symbolKey = Symbol("extensionMs")
  const hidden = Object.defineProperty(
    { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200 } }, "extensionMs", { value: 60_000 },
  )
  const invalid: unknown[] = [
    null, "deadline", 1, [], new Date(), {},
    { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200 }, unknown: true },
    { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200 }, [symbolKey]: true },
    hidden,
    { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200, extensionMs: 60_000 } },
    { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200 }, agent: { grantedExtensionMs: 60_000 } },
    { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200 }, workOrder: { spendLimitUSD: 1 } },
  ]
  for (const input of invalid) {
    expect(() => resolveDispatchDeadline(input as never)).toThrow(RangeError)
  }
})

it("refuses invalid dispatch policy before marking dispatch or writing a clock", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const store = await setup(instance, storage)
    const turn = newTurn({ state: "accepted", delivery: "queue", digest: "policy-first" })
    const before = await store.get()
    const budget = reservations(instance)
    const invalid = [
      null,
      { admin: { enabled: true, maxActiveMs: 100, maxWallMs: 200, extra: 1 } },
      { workOrder: { stopAfterMs: 1 } },
    ]
    for (const policy of invalid) {
      expect(await budget.markDispatched(reservation, "initial", { turn }, policy as never)).toBe(false)
      expect(await storage.get(key)).toBeUndefined()
      expect(await store.get()).toEqual(before)
    }
    expect(await budget.markDispatched(reservation, "initial", { turn }, deadlinePolicy)).toBe(true)
    expect(await storage.get(key)).toMatchObject({ turnID: turn.id, policy: expectedPolicy })
  })
})

it("commits the frozen policy with the FIFO head, dispatched hold and observation job exactly once", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const store = await setup(instance, storage)
    const turn = newTurn({ delivery: "queue", state: "queued", digest: "first" })
    const tail = { id: "tail", enqueuedAt: 2, source: "http" as const, attempts: 0, text: "second" }
    await store.patch({ turns: [turn], queue: [{ ...tail, id: "head", text: "first", turnID: turn.id }, tail] })
    await scheduler(instance).schedule("admission:retry", Date.now() + 60_000, { queueID: "head" })
    const before = await store.get(), retry = jobs(storage)
    expect(retry.map(row => row.id)).toEqual(["admission:retry"])
    const budget = reservations(instance)
    const dispatch = { queueID: "head" }
    expect(await budget.markDispatched(reservation, undefined, { queueID: "tail" }, deadlinePolicy)).toBe(false)
    expect(await budget.markDispatched(reservation, undefined, dispatch, {
      ...deadlinePolicy, workOrder: { maxWallMs: 10_000 },
    })).toBe(false)
    const rollback = interrupted(instance, "rollback")
    expect(await rollback.budget.markDispatched(reservation, undefined, dispatch, deadlinePolicy)).toBe(false)
    expect(rollback.staged()).toMatchObject({ turnID: turn.id, policy: expectedPolicy })
    expect(await storage.get(key)).toBeUndefined()
    expect(await store.get()).toEqual(before)
    expect(jobs(storage)).toEqual(retry)

    const lost = interrupted(instance, "lost-ack")
    expect(await lost.budget.markDispatched(reservation, undefined, dispatch, deadlinePolicy)).toBe(false)
    const committed = await store.get(), observed = jobs(storage)
    expect(committed).toMatchObject({
      queue: [tail], turnID: turn.id, budgetReservation: { ...reservation, dispatched: true },
      turns: [{ id: turn.id, state: "dispatched", startedAt: committed.runStartedAt }],
    })
    expect(observed.map(row => row.id)).toEqual(["turn:observe"])
    expect(JSON.parse(observed[0]?.payload ?? "{}")).toMatchObject({ reservationID: reservation.reservationID })
    expect(lost.staged()).toMatchObject({ runStartedAt: committed.runStartedAt, turnID: turn.id, policy: expectedPolicy })
    expect(await budget.markDispatched(reservation, "changed", {}, { admin: { enabled: false } })).toBe(false)
    expect(await storage.get(key)).toEqual(lost.staged())
    expect(await store.get()).toEqual(committed)
    expect(jobs(storage)).toEqual(observed)
  })
})

it("refuses to bind a tracked FIFO head whose turn record is missing", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const store = await setup(instance, storage)
    await store.patch({ queue: [{ id: "head", enqueuedAt: 1, source: "http", attempts: 0, text: "first", turnID: "missing" }] })
    await scheduler(instance).schedule("admission:retry", Date.now() + 60_000, { queueID: "head" })
    const before = await store.get(), retry = jobs(storage)
    expect(await reservations(instance).markDispatched(reservation, undefined, { queueID: "head" }, deadlinePolicy)).toBe(false)
    expect(await storage.get(key)).toBeUndefined()
    expect(await store.get()).toEqual(before)
    expect(jobs(storage)).toEqual(retry)
  })
})

it.each([true, false])("keeps the clock private across eviction and passive reads (tracked=%s)", async tracked => {
  const first = await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage, tracked)
    expect(await load(storage, binding)).toMatchObject({
      ...binding, schemaVersion: 1, version: 0, previousNowMs: binding.runStartedAt,
      policy: expectedPolicy, completedWaitMs: 0, openQuestions: 0, openApprovals: 0,
    })
    const opening = sample(1, 0, 1)
    const clock = await advance(storage, binding, opening)
    expect(clock?.waiting).toEqual({ kind: "question", sinceMs: opening.atMs })
    return { binding, clock, opening }
  })
  await expect(runInDurableObject(fresh(), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    const { binding, clock, opening } = first
    expect(await load(storage, binding)).toEqual(clock)
    expect(await advance(storage, binding, opening)).toEqual(clock)
    const paths = ["state", "debug", "turns"]
    if (binding.turnID) paths.push("turns/" + binding.turnID, "turns/" + binding.turnID + "/reply")
    for (const path of paths) {
      const response = await instance.fetch(new Request("https://conversation/" + path))
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(/turnDeadlineClock|warnAfterMs|steerAfterMs|stopAfterMs|wallAfterMs|completedWaitMs|openQuestions|openApprovals|previousNowMs|reservationDate|extensionMs|grantedExtensionMs/.test(body)).toBe(false)
      if (path === "state" || path === "debug") {
        const parsed = JSON.parse(body) as { turnObservation?: { deadlinePreview?: Record<string, unknown> } }
        const preview = parsed.turnObservation?.deadlinePreview
        expect(preview).toBeDefined()
        expect(preview?.enforced).toBe(false)
        expect(Object.keys(preview ?? {}).sort()).toEqual([
          "activeElapsedMs", "asOfMs", "due", "enforced", "remainingActiveMs",
          "remainingMs", "remainingWallMs", "stopReason", "wallElapsedMs",
        ])
      } else {
        expect(body).not.toContain("deadlinePreview")
      }
    }
    expect(await storage.get(key)).toEqual(clock)
  })
})

it("resumes sequential wait observations after eviction and refuses a missing event without repairing history", async () => {
  const first = await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    const opened = sample(1, 10, 1)
    const clock = await advance(storage, binding, opened)
    expect(clock?.waiting).toEqual({ kind: "question", sinceMs: opened.atMs })
    return { binding, opened, clock, close: sample(2, 20), skipped: sample(3, 30) }
  })
  await expect(runInDurableObject(fresh(), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(fresh(), async (_instance, { storage }) => {
    const { binding, opened, clock, close, skipped } = first
    expect(await load(storage, binding)).toEqual(clock)
    expect(await advance(storage, binding, opened)).toEqual(clock)
    await expect(advance(storage, binding, skipped)).rejects.toThrow(RangeError)
    expect(await storage.get(key)).toEqual(clock)
    expect(await advance(storage, binding, close)).toMatchObject({
      version: 2, previousNowMs: close.atMs, completedWaitMs: 10,
    })
  })
})

it("projects read-only status previews with pauses, remaining time and stop reason without private fields", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const store = new ConversationStore(storage)
    const runStartedAt = Date.now() - 50 * 60_000
    const reservation = { reservationID: "hold-status", date: "2026-12-14", dispatched: true }
    const turn: TurnRecord = {
      ...newTurn({ state: "running", delivery: "queue", digest: "status-preview" }),
      sessionID: "session-status", reservationID: reservation.reservationID, startedAt: runStartedAt,
    }
    const admitting: ConversationState = {
      phase: "admitting", sessionID: "session-status", runStartedAt, turnID: turn.id,
      budgetReservation: reservation, turns: [turn], seen: [], pending: {},
    }
    const policy = resolveTurnDeadline({ enabled: true, maxActiveMs: 60 * 60_000, maxWallMs: 90 * 60_000 })
    if (!policy) throw new Error("missing policy")
    await storage.transaction(tx => bind(tx, admitting, policy))
    await store.patch({ ...admitting, phase: "running" })
    const binding: TurnDeadlineBinding = {
      reservationID: reservation.reservationID, reservationDate: reservation.date,
      runStartedAt, turnID: turn.id,
    }
    const read = async (path: string) => {
      const response = await instance.fetch(new Request("https://conversation/" + path))
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(/turnDeadlineClock|warnAfterMs|steerAfterMs|stopAfterMs|wallAfterMs|completedWaitMs|openQuestions|openApprovals|previousNowMs|reservationDate|extensionMs|grantedExtensionMs/.test(body)).toBe(false)
      return (JSON.parse(body) as { turnObservation: { deadlinePreview: Record<string, unknown> } }).turnObservation.deadlinePreview
    }
    const stopped = await read("state")
    expect(stopped).toMatchObject({
      enforced: false, due: "stop", stopReason: "active", remainingActiveMs: 0,
      activeElapsedMs: expect.any(Number), wallElapsedMs: expect.any(Number),
    })
    expect(Number(stopped.activeElapsedMs)).toBeGreaterThanOrEqual(50 * 60_000)
    expect(Number(stopped.remainingWallMs)).toBeGreaterThan(39 * 60_000)
    expect(await read("debug")).toMatchObject({ due: "stop", stopReason: "active", enforced: false })

    const waitingAt = runStartedAt + 25 * 60_000
    const before = await storage.get(key)
    await expect(advance(storage, binding, {
      version: 1, atMs: waitingAt, complete: true, openQuestions: 1, openApprovals: 0,
    })).rejects.toThrow("Expected ordered wait receipts")
    expect(await storage.get(key)).toEqual(before)
    expect((await recordTurnWait(storage, {
      dispatch: binding, sessionID: turn.sessionID, sequence: 1, atMs: waitingAt,
      requestID: "question-a", kind: "question", action: "open",
    }))?.waiting).toEqual({ kind: "question", sinceMs: waitingAt })
    const paused = await read("state")
    expect(paused).toMatchObject({
      enforced: false, due: null, stopReason: null,
      activeElapsedMs: 25 * 60_000, remainingActiveMs: 15 * 60_000,
    })
    expect(Math.abs(Number(paused.remainingWallMs) - 40 * 60_000)).toBeLessThan(1_000)
    expect(Number(paused.wallElapsedMs)).toBeGreaterThanOrEqual(50 * 60_000)
  })
})

it("refuses forged or extension-like clock records without repairing them", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    const initial = await load(storage, binding)
    if (!initial) throw new Error("missing initial clock")
    const base = { ...initial, version: 1, previousNowMs: binding.runStartedAt + 100 }
    const forged = [
      { ...base, schemaVersion: 2 },
      { ...base, extensionMs: 60_000 },
      { ...base, extensions: [{ grantedMs: 60_000 }] },
      { ...base, policy: { ...base.policy, extensionMs: 60_000 } },
      { ...base, grantedBy: "untrusted-approver" },
    ]
    for (const record of forged) {
      await storage.put(key, record)
      expect(await load(storage, binding)).toBeUndefined()
      expect(await advance(storage, binding, sample(2, 110))).toBeUndefined()
      expect(await storage.get(key)).toEqual(record)
    }
  })
})

it("credits the union of explicit question and approval waits once and resumes on the final close", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    const sinceMs = binding.runStartedAt + 10
    for (const entry of [sample(1, 10, 2), sample(2, 20, 1, 2), sample(3, 30, 0, 1)]) {
      expect(await advance(storage, binding, entry)).toMatchObject({
        version: entry.version, previousNowMs: entry.atMs, completedWaitMs: 0,
        openQuestions: entry.openQuestions, openApprovals: entry.openApprovals, waiting: { sinceMs },
      })
    }
    const close = sample(4, 40)
    const resumed = await advance(storage, binding, close)
    expect(resumed?.waiting).toBeUndefined()
    expect(resumed?.completedWaitMs).toBe(30)
    expect(await advance(storage, binding, close)).toEqual(resumed)
    await advance(storage, binding, sample(5, 50, 0, 1))
    expect(await advance(storage, binding, sample(6, 60))).toMatchObject({ completedWaitMs: 40 })
  })
})

it("rejects incomplete, conflicting, skipped and reversed samples without saving content or changing the clock", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    const clock = await advance(storage, binding, sample(1, 20, 1))
    const invalid = [
      sample(0, 20), sample(1, 20), sample(3, 30), sample(2, 19), sample(2, 21, -1), sample(2, 21, 0, 0.5),
      { version: 2, atMs: binding.runStartedAt + 21, openQuestions: 0, openApprovals: 0 },
      { ...sample(2, 21), complete: false }, { ...sample(2, 21), answer: "private-answer" },
    ]
    for (const entry of invalid) {
      await expect(advance(storage, binding, entry)).rejects.toThrow(RangeError)
    }
    expect(await storage.get(key)).toEqual(clock)
    expect(JSON.stringify([...(await storage.list())]).includes("private-answer")).toBe(false)
  })
})

it("never starts a pause at active expiry or credits a wait beyond wall expiry", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    const expired = await advance(storage, binding, sample(1, 80, 1))
    expect(expired).toMatchObject({ version: 1, completedWaitMs: 0 })
    expect(expired?.waiting).toBeUndefined()
    expect(await advance(storage, binding, sample(2, 120))).toMatchObject({ completedWaitMs: 0 })
  })
})

it("closes an outstanding approval at wall expiry even if the next sample arrives much later", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    await advance(storage, binding, sample(1, 10, 0, 1))
    const late = await advance(storage, binding, sample(2, 190, 0, 1))
    expect(late).toMatchObject({ version: 2, completedWaitMs: 140 })
    expect(late?.waiting).toBeUndefined()
  })
})

it("rejects stale identities and terminal dispatches, and ignores policy injected through ordinary options", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { store, binding, sample } = await start(instance, storage)
    if (!binding.turnID) throw new Error("Missing tracked dispatch")
    const original = await load(storage, binding)
    expect(original).toBeDefined()
    for (const stale of [
      { ...binding, reservationID: "other" }, { ...binding, reservationDate: "2026-12-15" },
      { ...binding, runStartedAt: binding.runStartedAt + 1 }, { ...binding, turnID: "other" }, { ...binding, turnID: undefined },
    ]) {
      expect(await load(storage, stale)).toBeUndefined()
      expect(await advance(storage, stale, sample(1, 1))).toBeUndefined()
    }
    await store.transitionTurn(binding.turnID, { state: "failed", finishedAt: binding.runStartedAt + 1 })
    expect((await store.get()).turnID).toBeUndefined()
    expect(await load(storage, binding)).toBeUndefined()
    expect(await advance(storage, binding, sample(1, 1))).toBeUndefined()
    expect(await storage.get(key)).toEqual(original)

    const successor = { ...reservation, reservationID: "hold-b" }
    await store.patch({ phase: "admitting", budgetReservation: successor })
    const injected = { turn: newTurn({ state: "accepted", delivery: "queue", digest: "next" }), deadlinePolicy }
    expect(await instance.markBudgetReservationDispatched(successor, "later", injected)).toBe(true)
    expect(await storage.get(key)).toBeUndefined()
    expect(await advance(storage, binding, sample(1, 1))).toBeUndefined()
    expect(await storage.get(key)).toBeUndefined()
  })
})

it("does not repair missing or malformed private history from a later sample", async () => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, sample } = await start(instance, storage)
    const initial = await load(storage, binding)
    const first = { ...initial, version: 1, previousNowMs: binding.runStartedAt + 80 }
    for (const invalid of [
      { ...initial, version: -1 },
      { ...first, completedWaitMs: 20 },
      { ...first, openQuestions: 1, waiting: { kind: "question", sinceMs: binding.runStartedAt + 20 } },
    ]) {
      await storage.put(key, invalid)
      expect(await load(storage, binding)).toBeUndefined()
      expect(await advance(storage, binding, sample(2, 85))).toBeUndefined()
      expect(await storage.get(key)).toEqual(invalid)
    }
    await storage.delete(key)
    expect(await advance(storage, binding, sample(1, 5))).toBeUndefined()
    expect(await storage.get(key)).toBeUndefined()
  })
})

async function cleanupRequest(instance: Conversation, action: string) {
  if (action !== "discard") {
    const method = action === "reset" ? "POST" : "DELETE"
    return () => instance.fetch(new Request("https://conversation/" + action, { method }))
  }
  const url = "https://conversation/workspace/profile"
  type Profile = { workspace: { profileID: string; revision: number } }
  const profile = async () => (await (await instance.fetch(new Request(url))).json<Profile>()).workspace
  const initial = await profile()
  const response = await instance.fetch(new Request(url, {
    method: "PUT", body: JSON.stringify({ expectedProfileID: initial.profileID, expectedRevision: initial.revision, retention: "disposable" }),
  }))
  expect(response.status).toBe(200)
  const current = await profile()
  const body = JSON.stringify({ expectedProfileID: current.profileID, expectedRevision: current.revision, requestID: crypto.randomUUID() })
  return () => instance.fetch(new Request("https://conversation/workspace/discard", { method: "POST", body }))
}

it.each(["reset", "delete", "discard"])("%s keeps unresolved evidence and clears only the exact key once settled", async action => {
  await runInDurableObject(fixture(), async (instance, { storage }) => {
    const cleanup = await cleanupRequest(instance, action)
    const { store, binding } = await start(instance, storage, false)
    const original = await load(storage, binding)
    expect(original).toBeDefined()
    await storage.put(key + ":other", "unrelated")
    await store.patch({ phase: "idle", runStartedAt: undefined })
    expect((await cleanup()).status).toBe(409)
    expect(await storage.get(key)).toEqual(original)
    expect(await store.clearBudgetReservation(reservation.reservationID, reservation.date)).toBe(true)
    expect((await cleanup()).status).toBe(200)
    expect(await storage.get(key)).toBeUndefined()
    expect(await storage.get(key + ":other")).toBe("unrelated")
  })
})

it("records only ordered dispatch receipts and recovers overlapping waits after eviction", async () => {
  const first = await runInDurableObject(fixture(), async (instance, { storage }) => {
    const { binding, store } = await start(instance, storage)
    await store.patch({ sessionID: "session-a" })
    const event = {
      dispatch: binding, sessionID: "session-a", sequence: 1, atMs: binding.runStartedAt + 5,
      requestID: "permission", kind: "approval", action: "open",
    }
    expect(await recordTurnWait(storage, { ...event, sessionID: "session-b" })).toBeUndefined()
    expect(await recordTurnWait(storage, { ...event, dispatch: { ...binding, reservationID: "old" } })).toBeUndefined()
    expect(await recordTurnWait(storage, event)).toMatchObject({ version: 1, openApprovals: 1 })
    const question = { ...event, requestID: "form", kind: "question", sequence: 2, atMs: event.atMs + 2 }
    expect(await recordTurnWait(storage, question)).toMatchObject({ version: 2, openQuestions: 1 })
    return { event, question }
  })
  await expect(runInDurableObject(fresh(), (_, state) => state.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(fresh(), async (_, { storage }) => {
    const { event, question } = first
    const close = { ...event, sequence: 3, action: "close", atMs: event.atMs + 4 }
    const before = await load(storage, event.dispatch)
    await storage.put(key, { ...before, history: { sessionID: event.sessionID, changes: before?.history?.changes.slice(1) } })
    expect(await load(storage, event.dispatch)).toBeUndefined()
    expect(await recordTurnWait(storage, close)).toBeUndefined()
    await storage.put(key, { ...before, waiting: { ...before?.waiting, sinceMs: question.atMs } })
    expect(await load(storage, event.dispatch)).toBeUndefined()
    await storage.put(key, before)
    expect(await recordTurnWait(storage, event)).toEqual(before)
    for (const bad of [{ sequence: 4 }, { sequence: 2 }, { action: "open" }, { requestID: "missing" },
      { kind: "question" }, { atMs: event.atMs }]) {
      await expect(recordTurnWait(storage, { ...close, ...bad })).rejects.toThrow()
    }
    expect(await load(storage, event.dispatch)).toEqual(before)
    expect(await recordTurnWait(storage, close)).toMatchObject({ completedWaitMs: 0, openApprovals: 0 })
    const finish = { ...question, sequence: 4, action: "close", atMs: event.atMs + 9 }
    const done = await recordTurnWait(storage, finish)
    expect(done).toMatchObject({ completedWaitMs: 9, version: 4, openQuestions: 0 })
    if (!done) throw new Error("Missing completed wait clock")
    expect(await recordTurnWait(storage, finish)).toEqual(done)
    await expect(recordTurnWait(storage, { ...event, sequence: 5, atMs: finish.atMs })).rejects.toThrow()

    for (const completedWaitMs of [8, 10]) {
      await storage.put(key, { ...done, completedWaitMs })
      expect(await load(storage, event.dispatch)).toBeUndefined()
      expect(await recordTurnWait(storage, finish)).toBeUndefined()
    }
    const { history: _lost, ...incomplete } = done
    await storage.put(key, incomplete)
    expect(await load(storage, event.dispatch)).toBeUndefined()
    expect(await advance(storage, event.dispatch, {
      version: incomplete.version + 1, atMs: finish.atMs + 1, complete: true,
      openQuestions: 0, openApprovals: 0,
    })).toBeUndefined()
    expect(await recordTurnWait(storage, { ...finish, sequence: 5, atMs: finish.atMs + 1 })).toBeUndefined()
    expect(await storage.get(key)).toEqual(incomplete)
  })
})

it("keeps ordered wait receipts atomic across rollback and replays a lost acknowledgement after restart", async () => {
  const { binding, sessionID } = await runInDurableObject(fixture(), async (instance, { storage }) => {
    const started = await start(instance, storage)
    await started.store.patch({ sessionID: "session-atomic-wait" })
    return { binding: started.binding, sessionID: "session-atomic-wait" }
  })
  const firstReceipt = {
    dispatch: binding, sessionID, sequence: 1, atMs: binding.runStartedAt + 5,
    requestID: "approval-atomic", kind: "approval", action: "open",
  } as const
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    const before = await load(storage, binding)
    const rollback = interrupted(instance, "rollback")
    await expect(recordTurnWait(rollback.storage, firstReceipt)).rejects.toThrow("synthetic rollback")
    expect(rollback.staged()).toMatchObject({ version: 1, openApprovals: 1 })
    expect(await load(storage, binding)).toEqual(before)
    await expect(recordTurnWait(interrupted(instance, "lost-ack").storage, firstReceipt)).rejects.toThrow("lost acknowledgement")
  })

  await expect(runInDurableObject(fresh(), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(fresh(), async (_, { storage }) => {
    const committed = await load(storage, binding)
    expect(committed).toMatchObject({
      version: 1, openApprovals: 1, waiting: { kind: "approval", sinceMs: firstReceipt.atMs },
      history: { sessionID, changes: [{ requestID: "approval-atomic", kind: "approval", action: "open", atMs: firstReceipt.atMs }] },
    })
    expect(await recordTurnWait(storage, firstReceipt)).toEqual(committed)
    expect(await load(storage, binding)).toEqual(committed)
  })
})

const minute = 60_000

async function extensionFixture(maxMinutes: number, suffix = "deadline-" + crypto.randomUUID()) {
  await prepareIsolationMatrix()
  const owner = await browserLogin(A1.tenantID, A1.agentID)
  const headers = await owner.headers()
  name = conversation(A1, suffix)
  const request = (extra = {}) => new Request(AUTH_ORIGIN + "/deadline", {
    method: "POST", headers: { ...headers, ...extra },
  })
  const proposal = { requestID: crypto.randomUUID(), sessionID: "ses_fixture", runtimeGeneration: "generation-a", minutes: 15 }
  const binding = await runInDurableObject(fresh(), async (instance, { storage }) => {
    const store = await setup(instance, storage)
    await store.patch({ sessionID: proposal.sessionID })
    const turn = newTurn({ state: "accepted", delivery: "queue", digest: await turnDigest({ text: "extension", delivery: "queue" }) })
    const admin = { enabled: true, maxActiveMs: maxMinutes * minute, maxWallMs: 90 * minute }
    expect(await reservations(instance).markDispatched(reservation, "initial", { turn }, { admin })).toBe(true)
    const state = await store.get()
    await store.patch(acceptedPatch(state, "initial", false, proposal.runtimeGeneration))
    if (!state.runStartedAt) throw new Error("Missing dispatch")
    return { reservationID: reservation.reservationID, reservationDate: reservation.date, turnID: turn.id, runStartedAt: state.runStartedAt }
  })
  return { owner, request, proposal, binding, now: () => binding.runStartedAt + minute }
}

it.each([15, 30])("only a verified owner extends a persisted dispatch by %i minutes once across eviction", async minutes => {
  const { request, proposal, binding, now } = await extensionFixture(70)
  const input = { ...proposal, minutes }
  const host = browserEnv()
  const before = await runInDurableObject(fresh(), async (_, ctx) => {
    const state = await ctx.storage.get<ConversationState>("state")
    const preview = () => projectStoredTurnObservation(new ConversationStore(ctx.storage), ctx.storage, now())
    const original = await preview()
    expect(await grantTurnExtension(ctx, host, request(), { binding, input, now })).toBeUndefined()
    expect(await requestTurnExtension(ctx.storage, { binding, input, now })).toBe("pending")
    expect(await preview()).toEqual(original)
    for (const denied of [{ "x-csrf-token": "bad" }, { authorization: "Bearer " + host.OPERATOR_TOKEN }]) {
      expect(await grantTurnExtension(ctx, host, request(denied), { binding, input, now })).toBeUndefined()
    }
    expect(await grantTurnExtension(ctx, host, request(), { binding, input: { ...input, minutes: minutes === 15 ? 30 : 15 }, now })).toBeUndefined()
    const grant = () => grantTurnExtension(ctx, host, request(), { binding, input, now })
    expect((await Promise.all([grant(), grant()])).sort()).toEqual(["granted", "replayed"])
    expect((await preview()).deadlinePreview).toMatchObject({
      enforced: false, remainingActiveMs: (39 + minutes) * minute, remainingWallMs: 89 * minute,
    })
    expect(await ctx.storage.get("state")).toEqual(state)
    return load(ctx.storage, binding)
  })
  await expect(runInDurableObject(fresh(), (_, ctx) => ctx.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(fresh(), async (_, ctx) => {
    expect(await grantTurnExtension(ctx, host, request(), { binding, input, now })).toBe("replayed")
    expect(await load(ctx.storage, binding)).toEqual(before)
    const oldStop = binding.runStartedAt + 40 * minute
    const observation = await projectStoredTurnObservation(new ConversationStore(ctx.storage), ctx.storage, oldStop)
    expect(observation.deadlinePreview).toMatchObject({ enforced: false, remainingMs: minutes * minute })
    expect(observation.deadlinePreview?.due).not.toBe("stop")
    await matrixDb().prepare("UPDATE tenants SET owner_user_id = NULL WHERE id = ?1").bind(A1.tenantID).run()
    expect(await grantTurnExtension(ctx, host, request(), { binding, input, now })).toBeUndefined()
  })
})

it("refuses stale, expired, over-cap and spend-bearing extensions without moving the clock", async () => {
  const { request, proposal, binding, now } = await extensionFixture(55)
  await runInDurableObject(fresh(), async (_, ctx) => {
    const { storage } = ctx
    const propose = (input: object) => requestTurnExtension(storage, { binding, input, now })
    expect(await propose({ ...proposal, minutes: 30 })).toBeUndefined()
    await expect(propose({ ...proposal, minutes: 16 })).rejects.toThrow()
    await expect(propose({ ...proposal, budget: 1 })).rejects.toThrow()
    expect(await propose(proposal)).toBe("pending")
    const saved = await storage.get(key)
    const grant = (at = now()) => grantTurnExtension(ctx, browserEnv(), request(), { binding, input: proposal, now: () => at })
    expect(await grant(binding.runStartedAt + 40 * minute)).toBeUndefined()
    const store = new ConversationStore(storage)
    const state = await store.get()
    await store.patch({ turns: state.turns?.map(turn => ({ ...turn, runtimeGeneration: "generation-b" })) })
    expect(await grant()).toBeUndefined()
    expect(await storage.get(key)).toEqual(saved)
  })
})

it("keeps a pending extension across eviction but never borrows from the wall deadline", async () => {
  const { request, proposal, binding, now } = await extensionFixture(70)
  const input = { ...proposal, minutes: 30 }
  await runInDurableObject(fresh(), async (_, { storage }) => {
    expect(await requestTurnExtension(storage, { binding, input, now })).toBe("pending")
    await recordTurnWait(storage, {
      dispatch: binding, sessionID: input.sessionID, sequence: 1, atMs: now(),
      requestID: "approval", kind: "approval", action: "open",
    })
  })
  await expect(runInDurableObject(fresh(), (_, ctx) => ctx.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(fresh(), async (_, ctx) => {
    const pending = await load(ctx.storage, binding)
    expect(pending).toMatchObject({ extension: input, version: 1, policy: { stopAfterMs: 40 * minute } })
    const late = () => now() + 21 * minute
    expect(await grantTurnExtension(ctx, browserEnv(), request(), { binding, input, now: late })).toBeUndefined()
    expect(await load(ctx.storage, binding)).toEqual(pending)
  })
})

function extensionLog(sessionID: string) {
  const types = ["inbox.enqueued", "execution.started", "inbox.delivered", "step.started",
    "tool.input.started", "tool.input.ended", "tool.called"]
  return [...types.map((type, index) => ({
    id: "event-" + index, type: "session." + type, durable: { aggregateID: sessionID, seq: index + 1 },
    data: { sessionID, inboxID: "msg_" + reservation.reservationID, assistantMessageID: "assistant",
      item: { type: "user", delivery: "queue", payload: { text: "extension" } },
      id: "call", name: "request_turn_extension", input: { minutes: 15 }, executed: false },
  })), { type: "log.synced", aggregateID: sessionID, seq: types.length }]
}

it("scoped tool proposes only for the original active call; retries cannot move the deadline or budget", async () => {
  const { binding, proposal, now } = await extensionFixture(70)
  const { sessionID, runtimeGeneration, minutes } = proposal
  const call = { sessionID, messageID: "assistant", callID: "call", minutes }
  const token = crypto.randomUUID()
  const url = "https://tools.example.com/api/agent/turn-extension"
  expect(isAgentToolRoute(new URL(url).pathname)).toBe(true)
  const post = (extra = {}, bearer = agentToolToken(token)) => agentToolRoute(new Request(url, {
    method: "POST", headers: { authorization: "Bearer " + bearer, "x-aboiteau-conversation": name },
    body: JSON.stringify({ ...call, ...extra }),
  }), env)
  const before = await runInDurableObject(fresh(), async (instance, { storage }) => {
    await storage.put("controlToken", token)
    await Reflect.get(instance, "controlPlane").token()
    Reflect.set(instance, "env", { ...env, AGENT_TOOLS_ORIGIN: new URL(url).origin, AGENT_TOOLS_CONVERSATIONS: name })
    Reflect.get(instance, "runtime").recordGeneration(runtimeGeneration)
    Reflect.get(instance, "host").warm = (use: (client: unknown) => unknown) =>
      use({ experimental: { session: { log: () => extensionLog(sessionID) } } })
    const store = new ConversationStore(storage)
    return { state: await store.get(), preview: await projectStoredTurnObservation(store, storage, now()) }
  })
  expect((await post({}, agentToolToken("foreign"))).status).toBe(401)
  for (const extra of [{ grant: true }, { budget: 2 }, { turnID: binding.turnID }, { minutes: 30 },
    { sessionID: "foreign" }, { messageID: "stale" }, { callID: "foreign" }]) {
    expect((await post(extra)).status).toBe(409)
  }
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    expect((await load(storage, binding))?.extension).toBeUndefined()
    Reflect.get(instance, "runtime").recordGeneration("successor")
  })
  expect((await post()).status).toBe(409)
  await runInDurableObject(fresh(), instance => { Reflect.get(instance, "runtime").recordGeneration(runtimeGeneration) })
  const response = await post()
  expect(response.status).toBe(202)
  expect(await response.json()).toEqual({ status: "pending" })
  const saved = await runInDurableObject(fresh(), (_, { storage }) => load(storage, binding))
  expect(saved?.extension).toMatchObject({ sessionID, runtimeGeneration, minutes })
  expect(saved?.extension?.grant).toBeUndefined()
  expect((await post()).status).toBe(202)
  await runInDurableObject(fresh(), async (_, { storage }) => {
    const store = new ConversationStore(storage)
    expect(await load(storage, binding)).toEqual(saved)
    expect(await store.get()).toEqual(before.state)
    expect(await projectStoredTurnObservation(store, storage, now())).toEqual(before.preview)
  })
})

async function workProposal() {
  const { owner, proposal, binding } = await extensionFixture(70)
  const host = browserEnv()
  const path = AUTH_ORIGIN + "/api/conversations/" + encodeURIComponent(name) + "/questions"
  const read = async () => {
    const response = await browserRequest(host, new Request(path, { headers: await owner.headers() }))
    expect(response.status).toBe(200)
    return (await response.json<{ extension: WorkExtension }>()).extension
  }
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    const options = Reflect.get(Reflect.get(instance, "controlPlane"), "options")
    options.withWarmClient = (use: (client: unknown) => unknown) => use({
      permission: { list: () => [] }, session: { form: { list: () => [] } },
    })
    expect(await requestTurnExtension(storage, { binding, input: proposal })).toBe("pending")
  })
  const pending = await read()
  expect(pending).toEqual({ id: expect.stringMatching(/^turn-time-[0-9a-f]{64}$/), turnID: binding.turnID,
    minutes: 15, status: "pending", activeLimitMs: 40 * minute, wallLimitMs: 90 * minute })
  const post = async (decision: string, extra = {}, { login = owner, headers = {}, id = pending.id } = {}) =>
    browserRequest(host, new Request(path + "/" + id, {
      method: "POST", headers: await login.headers({ "content-type": "application/json", ...headers }),
      body: JSON.stringify({ turnID: pending.turnID, minutes: pending.minutes, decision, ...extra }),
    }))
  const snapshot = () => runInDurableObject(fresh(), async (_, { storage }) =>
    ({ clock: await load(storage, binding), state: await storage.get("state") }))
  return { owner, read, post, snapshot, path, host }
}

it.each(["grant", "decline"])("Work owners can %s only the reviewed time request and replay across eviction", async decision => {
  const { owner, read, post, snapshot } = await workProposal()
  const before = await snapshot()
  expect((await post(decision, { minutes: 30 })).status).toBe(409)
  expect((await post(decision, { turnID: "foreign" })).status).toBe(409)
  expect((await post(decision, { budget: 1 })).status).toBe(400)
  expect((await post(decision, {}, { id: "turn-time-" + "0".repeat(64) })).status).toBe(409)
  expect(await snapshot()).toEqual(before)
  const status = decision === "grant" ? "granted" : "declined"
  expect(await (await post(decision)).json()).toEqual({ status })
  expect(await read()).toMatchObject({ status, activeLimitMs: (decision === "grant" ? 55 : 40) * minute,
    wallLimitMs: 90 * minute })
  const saved = await snapshot()
  expect(saved.state).toEqual(before.state)
  expect((await post(decision === "grant" ? "decline" : "grant")).status).toBe(409)
  await expect(runInDurableObject(fresh(), (_, ctx) => ctx.abort())).rejects.toThrow(/called abort/i)
  expect(await (await post(decision)).json()).toEqual({ status: "replayed" })
  expect(await snapshot()).toEqual(saved)
  await matrixDb().prepare("DELETE FROM session WHERE id = ?1").bind(owner.sessionID).run()
  expect((await post(decision)).status).toBe(401)
  expect(await snapshot()).toEqual(saved)
})

it("Work refuses foreign sessions, stale selection, forged scope, CSRF failure and revoked ownership", async () => {
  const { owner, post, snapshot, host, path } = await workProposal()
  const foreign = await browserLogin(B1.tenantID, B1.agentID)
  const before = await snapshot()
  const forged = { "x-aboiteau-extension-owner": "a".repeat(64), "x-aboiteau-browser-questions": "manager" }
  const response = await browserRequest(host, new Request(path, { headers: await foreign.headers(forged) }))
  expect(response.ok).toBe(false)
  expect((await post("grant", {}, { login: foreign, headers: forged })).ok).toBe(false)
  expect((await post("grant", {}, { headers: { "x-csrf-token": "bad" } })).status).toBe(403)
  expect((await post("grant", {}, { headers: { "x-aboiteau-agent-scope": "old" } })).ok).toBe(false)
  await matrixDb().prepare("UPDATE tenants SET owner_user_id = NULL WHERE id = ?1").bind(A1.tenantID).run()
  const revoked = await browserRequest(host, new Request(path, { headers: await owner.headers(forged) }))
  expect(await revoked.text()).not.toContain("turn-time-")
  expect((await post("grant", {}, { headers: forged })).ok).toBe(false)
  expect(await snapshot()).toEqual(before)
})

it("Slack !status shows only this dispatch's saved time decision and explicit wait without acting", async () => {
  const target = { channel: "C123", replyTs: "123.1" }
  const { request, proposal, binding } = await extensionFixture(70, "C123:123.1")
  await runInDurableObject(fresh(), async (instance, ctx) => {
    const { storage } = ctx
    const store = new ConversationStore(storage)
    await store.patch({ transport: "slack", slack: target, modelOverride: "fixture" })
    const { status, source } = slackDeadline(instance, name, target)
    const runtime = Reflect.get(instance, "runtime")
    runtime.recordGeneration(proposal.runtimeGeneration)
    const decision = { binding, input: proposal }
    expect(await requestTurnExtension(storage, decision)).toBe("pending")
    const before = await load(storage, binding)
    expect(await status()).not.toMatch(/Deadline preview|Time extension/)
    await store.patch({ turns: (await store.get()).turns?.map(turn => ({ ...turn, slackHistorySource: source })) })
    let reply = await status()
    expect(reply).toContain("15 min pending; no time added")
    expect(reply).toContain("effective active 40m")
    expect(await status("123.2")).not.toMatch(/Deadline preview|Time extension/)
    expect(await status(target.replyTs, "T999")).not.toMatch(/Deadline preview|Time extension/)
    expect(await load(storage, binding)).toEqual(before)
    expect(await grantTurnExtension(ctx, browserEnv(), request(), decision)).toBe("granted")
    const saved = await recordTurnWait(storage, { dispatch: binding, sessionID: proposal.sessionID,
      sequence: 1, requestID: "private-wait", action: "open", kind: "approval", atMs: Date.now() })
    reply = await status()
    expect(reply).toContain("15 min granted; included in the active limit")
    expect(reply).toContain("effective active 55m")
    expect(reply).toContain("Active time paused for approval")
    expect(reply).toContain("not automatically stopped")
    for (const hidden of [proposal.requestID, proposal.runtimeGeneration, "private-wait", reservation.reservationID,
      saved?.extension?.grant?.owner ?? ""]) expect(reply).not.toContain(hidden)
    runtime.recordGeneration("other")
    expect(await status()).not.toMatch(/Deadline preview|Time extension/)
    expect(await load(storage, binding)).toEqual(saved)
    runtime.recordGeneration(proposal.runtimeGeneration)
    const cancellation = { requested: true, observedStop: false, settled: false }
    await store.patch({ turns: (await store.get()).turns?.map(turn => ({ ...turn, cancellation })) })
    expect(await status()).toContain("Stop requested; termination has not been verified.")
    await store.patch({ turns: (await store.get()).turns?.map(turn => ({ ...turn, cancellation: undefined })) })
    await storage.delete(key)
    expect(await status()).not.toMatch(/Deadline preview|Time extension|termination has not been verified/)
  })
})
