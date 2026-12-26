import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { conversationJobDescriptor, type ConversationJobKind } from "../src/conversation/job-descriptors"
import { sessionJobCapabilities, sessionJobPolicies, standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { conversationKey } from "../src/tenancy"
import { OBSERVE_RETRY_MS, prepareObservation, providerDispatch, retryAdmission } from "../scripts/standalone-session-recovery"
import { SESSION_OWNER_KEY, verifySessionOwner } from "../src/conversation/session-owner"
import { newTurn } from "../src/turns"
import { ConversationStore } from "../src/state"

test("standalone admission wake commits with state, survives reopen and fences a late acknowledgement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-wake-"))
  let opened
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const deadline = Date.now() + 60_000
    const owner = { sessionID: "session", reservationID: "first" }
    await expect(opened.transaction(async tx => {
      await new ConversationStore(tx).patch({ sessionID: owner.sessionID })
      await standaloneSessionJobs(tx).observe(deadline, owner)
      throw new Error("wake publication interrupted")
    })).rejects.toThrow("wake publication interrupted")
    expect((await new ConversationStore(opened.storage).get()).sessionID).toBeUndefined()
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).next())).toBeUndefined()
    await opened.transaction(async tx => {
      await new ConversationStore(tx).patch({ sessionID: owner.sessionID })
      await standaloneSessionJobs(tx).observe(deadline, owner)
    })
    await opened.close()
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction })
    expect((await new ConversationStore(opened.storage).get()).sessionID).toBe(owner.sessionID)
    const first = await jobs.next()
    if (!first) throw new Error("committed wake missing")
    expect(first).toMatchObject({ kind: "turn:observe", time: deadline, payload: { ...owner, dueAt: deadline } })
    await Promise.all([jobs.observe(deadline + 5000, owner), jobs.observe(deadline + 1000, owner)])
    expect((await jobs.next())?.time).toBe(deadline)
    expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)
    await jobs.observe(deadline + 5000, { ...owner, reservationID: "next" })
    const next = await jobs.next()
    if (!next) throw new Error("replacement wake missing")
    expect(next).toMatchObject({ time: deadline + 5000, payload: { reservationID: "next" } })
    expect(await jobs.acknowledge(next.kind, next.token)).toBe(true)
    expect(await jobs.next()).toBeUndefined()
    await expect(jobs.schedule("container:idle", 0)).rejects.toThrow("Unsupported standalone session job")
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("standalone session jobs refuse every unclassified descriptor and ignore foreign wake rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-policy-"))
  let opened
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const storage = { ...opened.storage, transaction: opened.transaction }
    const jobs = standaloneSessionJobs(storage)
    const kinds = Object.keys(sessionJobPolicies) as ConversationJobKind[]
    expect(kinds.filter(kind => sessionJobCapabilities[kind])).toEqual(["turn:observe", "admission:retry", "recovery:wake"])
    const time = Date.now() + 60_000
    for (const kind of kinds) {
      const policy = sessionJobPolicies[kind]
      if (policy.supported) {
        expect(policy).toEqual({ supported: true })
        continue
      }
      await expect(jobs.schedule(kind, time)).rejects.toThrow(
        `Unsupported standalone session job: ${kind} (${policy.code}: ${policy.requires})`,
      )
      // A structurally valid legacy or foreign wake is inert even when present.
      await opened.storage.put("sessionJob:" + kind, {
        version: 1, kind, fn: conversationJobDescriptor(kind).fn, token: crypto.randomUUID(), time, payload: { dueAt: time },
      })
    }
    expect(await jobs.pending()).toEqual([])
    expect(await jobs.next()).toBeUndefined()
    expect((await opened.transaction(tx => tx.list({ prefix: "sessionJob:" }))).size).toBe(10)
    await jobs.schedule("turn:observe", time, { sessionID: "session" })
    const wake = await jobs.next()
    if (!wake) throw new Error("missing observation wake")
    expect(wake).toMatchObject({ kind: "turn:observe", time, payload: { sessionID: "session", dueAt: time } })
    expect((await jobs.pending()).map(row => row.kind)).toEqual(["turn:observe"])
    expect(await jobs.acknowledge(wake.kind, wake.token)).toBe(true)
    expect(await jobs.next()).toBeUndefined()
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

const conversationID = "restart-fixture"
const start = Date.parse("2026-12-16T12:00:00Z")

type FixtureMode = "commit" | "accept" | "offline" | "tick" | "receipt" | "maintenance" | "activation" | "cleanup" | "no-observer"
  | "prepare-create" | "prepare-context" | "reserve" | "reserve-immediate"
  | `reserved-${"restart" | "unknown" | "retired" | "cancel" | "generation" | "epoch" | "replace" | "late" | "lost"}`

async function runFixture(directory: string, mode: FixtureMode, now = start): Promise<unknown> {
  const fixture = join(import.meta.dir, "../bench/hybrid/standalone/standalone-session-jobs.fixture.ts")
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", fixture, mode, directory, String(now)], {
    env: {}, stderr: "inherit", stdout: "pipe",
  })
  const timeout = setTimeout(() => child.kill("SIGTERM"), 5000)
  try {
    const code = await child.exited
    if (mode === "commit" || mode === "accept" || mode === "reserve" || mode === "reserve-immediate") {
      expect(child.signalCode).toBe("SIGKILL")
      return
    }
    expect(code).toBe(0)
    // A successful drain emits lifecycle events before the fixture result.
    const output = await new Response(child.stdout).text()
    return JSON.parse(output.trim().split("\n").at(-1) ?? "")
  } finally {
    clearTimeout(timeout)
  }
}

async function readCommittedRetry(directory: string) {
  const opened = await openStandaloneConversationStorage(directory, conversationID)
  try {
    const original = await opened.transaction(tx => standaloneSessionJobs(tx).next())
    if (original?.kind !== "admission:retry") throw new Error("missing admission wake")
    const queued = (await new ConversationStore(opened.storage).get()).queue?.[0]
    if (!queued?.turnID) throw new Error("missing queued turn")
    expect(original.payload.queueID).toBe(queued.id)
    return { original, turnID: queued.turnID }
  } finally {
    await opened.close()
  }
}

async function openJobView(directory: string, key = conversationID) {
  const opened = await openStandaloneConversationStorage(directory, key)
  return {
    opened,
    store: new ConversationStore(opened.storage),
    jobs: standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction }),
  }
}

async function expectPendingObservation(store: ConversationStore, jobs: ReturnType<typeof standaloneSessionJobs>,
  turnID: string, accepted: string) {
  const state = await store.get()
  const hold = state.budgetReservation
  if (!hold?.dispatched || !state.turnID) throw new Error("missing dispatched hold")
  expect(state.turnID).toBe(turnID)
  expect(await readFile(accepted, "utf8")).toBe(`msg_${hold.reservationID}\n`)
  const observation = await jobs.next()
  if (observation?.kind !== "turn:observe") throw new Error("missing observation wake")
  expect(observation.time).toBeGreaterThan(start + 1)
  expect(observation.payload.reservationID).toBe(hold.reservationID)
  return { hold, observation }
}

test("no-client restart drains a committed retry once and holds an unconfirmed prompt after SIGKILL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-restart-"))
  const accepted = join(directory, "accepted")
  let view: Awaited<ReturnType<typeof openJobView>> | undefined
  try {
    await runFixture(directory, "commit")
    expect(await Bun.file(accepted).exists()).toBe(false)
    const { original, turnID } = await readCommittedRetry(directory)

    await runFixture(directory, "accept", start + 1)
    view = await openJobView(directory)
    const { hold, observation } = await expectPendingObservation(view.store, view.jobs, turnID, accepted)

    // Deliver the original envelope again, including its token.
    await view.opened.storage.put("sessionJob:admission:retry", original)
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick", start + 1)).toMatchObject({ progressed: true })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toEqual(observation)
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick", observation.time - 1)).toMatchObject({ progressed: false })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toEqual(observation)
    expect((await view.store.get()).budgetReservation).toEqual(hold)
    expect(await view.store.getTurn(turnID)).toMatchObject({ state: "dispatched", reservationID: hold.reservationID })
    await view.opened.close()
    view = undefined

    const dispatch = { outcome: "unknown", operationID: hold.reservationID, action: "reconcile-before-retry" }
    expect(await runFixture(directory, "tick", observation.time)).toMatchObject({ progressed: true, dispatch })
    view = await openJobView(directory)
    const retry = await view.jobs.next()
    if (!retry) throw new Error("lost ambiguous dispatch wake")
    expect(retry).toMatchObject({
      kind: "turn:observe", payload: { reservationID: hold.reservationID, reason: "dispatch-outcome-unknown" },
    })
    expect(retry.time).toBeGreaterThan(observation.time)
    expect(await view.jobs.acknowledge(observation.kind, observation.token)).toBe(false)
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick", retry.time - 1)).toMatchObject({ progressed: false, dispatch })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toEqual(retry)
    expect((await view.store.get()).budgetReservation).toEqual(hold)
    expect(await readFile(accepted, "utf8")).toBe(`msg_${hold.reservationID}\n`)
  } finally {
    await view?.opened.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("a stale observation cannot renew itself against another dispatched operation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-stale-"))
  let view: Awaited<ReturnType<typeof openJobView>> | undefined
  try {
    await runFixture(directory, "commit")
    await runFixture(directory, "accept", start + 1)
    view = await openJobView(directory)
    const before = await view.store.get()
    const wake = await view.jobs.next()
    if (!wake || !before.budgetReservation) throw new Error("missing dispatched owner")
    await view.jobs.observe(wake.time, { ...wake.payload, reservationID: "previous-operation" })
    await view.opened.close()
    view = undefined

    expect(await runFixture(directory, "tick", wake.time)).toMatchObject({
      progressed: false,
      dispatch: { outcome: "unknown", operationID: before.budgetReservation.reservationID },
    })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toBeUndefined()
    expect(await view.store.get()).toEqual(before)
    expect(await readFile(join(directory, "accepted"), "utf8")).toBe(`msg_${before.budgetReservation.reservationID}\n`)
  } finally {
    await view?.opened.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("startup finds the exact accepted user message without a client or another prompt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-receipt-"))
  let view: Awaited<ReturnType<typeof openJobView>> | undefined
  try {
    await runFixture(directory, "commit")
    await runFixture(directory, "accept", start + 1)
    view = await openJobView(directory)
    const { turnID, budgetReservation: hold } = await view.store.get()
    const due = await view.jobs.next()
    if (!turnID || !hold || !due) throw new Error("missing dispatch")

    // An earlier stale retry must not hide the overdue receipt from the startup sweep.
    await view.jobs.schedule("admission:retry", 0, { queueID: "obsolete" })
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "receipt", due.time)).toEqual({ progressed: true })
    view = await openJobView(directory)
    expect(await view.store.get()).toMatchObject({ phase: "running", turnID, budgetReservation: hold })
    expect(await view.store.getTurn(turnID)).toMatchObject({ state: "running", reservationID: hold.reservationID })
    const next = await view.jobs.next()
    expect(next).toMatchObject({ kind: "turn:observe", payload: { reason: "dispatch-reconciled", reservationID: hold.reservationID } })
    expect(await view.jobs.acknowledge(due.kind, due.token)).toBe(false)
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "receipt", due.time)).toEqual({ progressed: false })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toEqual(next)
    expect(await readFile(join(directory, "accepted"), "utf8")).toBe(`msg_${hold.reservationID}\n`)
  } finally {
    await view?.opened.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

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

test("startup skips an unowned queue and a cancelled retry cannot dispatch on reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "queue-cancel-"))
  let view: Awaited<ReturnType<typeof openJobView>> | undefined
  try {
    await runFixture(directory, "commit")
    view = await openJobView(directory)
    const marker = await view.opened.storage.get(SESSION_OWNER_KEY)
    await view.opened.storage.delete(SESSION_OWNER_KEY)
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick")).toEqual({ progressed: false })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toMatchObject({ kind: "admission:retry" })
    await view.opened.storage.put(SESSION_OWNER_KEY, marker)
    await view.jobs.cancelQueuedAdmission()
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick")).toEqual({ progressed: false })
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
  } finally {
    await view?.opened.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("maintenance defers the due head until one eligible startup drains it exactly once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "queue-maintenance-"))
  let view: Awaited<ReturnType<typeof openJobView>> | undefined
  try {
    await runFixture(directory, "commit")
    const { original, turnID } = await readCommittedRetry(directory)
    expect(await runFixture(directory, "maintenance", start)).toEqual({ progressed: false })
    view = await openJobView(directory)
    const retry = await view.jobs.next()
    if (retry?.kind !== "admission:retry") throw new Error("maintenance lost the queued retry")
    expect(retry.payload.queueID).toBe(original.payload.queueID)
    expect(retry.time).toBeGreaterThan(start)
    expect(retry.time).toBeLessThanOrEqual(start + 30_000)
    expect(await view.jobs.acknowledge(original.kind, original.token)).toBe(false)
    expect((await view.store.get()).queue?.[0]).toMatchObject({ turnID, attempts: 0 })
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick", retry.time - 1)).toEqual({ progressed: false })
    view = await openJobView(directory)
    expect(await view.jobs.next()).toEqual(retry)
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
    await view.opened.close()
    view = undefined

    expect(await runFixture(directory, "tick", retry.time)).toEqual({ progressed: true })
    view = await openJobView(directory)
    const { budgetReservation, queue } = await view.store.get()
    expect(queue).toEqual([])
    expect((await view.store.getTurn(turnID))?.state).toBe("running")
    const observation = await view.jobs.next()
    expect(observation?.kind).toBe("turn:observe")
    await view.opened.close()
    view = undefined
    expect(await runFixture(directory, "tick", retry.time)).toEqual({ progressed: false })
    expect(await readFile(join(directory, "accepted"), "utf8")).toBe(`msg_${budgetReservation?.reservationID}\n`)
  } finally {
    await view?.opened.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("a blocked drain cannot overwrite a domain retry or revive a cancelled head", async () => {
  const directory = await mkdtemp(join(tmpdir(), "queue-race-"))
  let opened
  try {
    await runFixture(directory, "commit")
    const { original, turnID } = await readCommittedRetry(directory)
    opened = await openStandaloneConversationStorage(directory, conversationID)
    const storage = { ...opened.storage, transaction: opened.transaction }
    const jobs = standaloneSessionJobs(storage)
    const store = new ConversationStore(storage)
    await jobs.schedule("admission:retry", 0, original.payload)
    const first = await jobs.next()
    if (!first) throw new Error("missing first retry")
    const deadline = Date.now() + 60_000
    await retryAdmission(storage, first, async () => {
      await jobs.schedule("admission:retry", deadline, original.payload)
      return false
    })
    const replacement = await jobs.next()
    expect(replacement?.time).toBe(deadline)
    expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)

    // Bring the same head due again, then cancel it while the drain is blocked.
    await jobs.schedule("admission:retry", 0, original.payload)
    const due = await jobs.next()
    if (!due) throw new Error("missing retry")
    await retryAdmission(storage, due, async () => {
      expect(await store.cancelQueuedTurn(turnID)).toBe("removed_head")
      return false
    })
    expect(await jobs.next()).toBeUndefined()
    expect((await store.getTurn(turnID))?.state).toBe("cancelled")
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("two first callers share the overdue wake while a different key stays responsive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-activation-"))
  try {
    await runFixture(directory, "commit")
    const { turnID } = await readCommittedRetry(directory)
    const result = await runFixture(directory, "activation", start + 1)
    expect(result).toMatchObject({
      shared: true, fresh: true, otherStatus: 200, otherPrompts: 1,
      receipts: [0, 1].map(() => ({ replayed: true, turn: { id: turnID } })),
      staleProgress: false, staleRequest: 503, staleAck: false, sharedReplacement: true, lateDeliveries: 0,
      status: { turnID, queuedCount: 0, dispatch: { outcome: "unknown" } },
    })
    const accepted = await readFile(join(directory, "accepted"), "utf8")
    expect(accepted).toMatch(/^msg_[\w-]+\n$/)
    expect(result).toMatchObject({ status: { dispatch: { operationID: accepted.trim().slice(4) } } })
    const view = await openJobView(directory)
    try {
      const { observation } = await expectPendingObservation(view.store, view.jobs, turnID, join(directory, "accepted"))
      expect(observation.time).toBe(start + 1_001)
      expect(result).toMatchObject({ replaced: true, replacement: observation })
    } finally { await view.opened.close() }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

test("failed opens and startup sweeps release the key, and retired hosts cannot evict a replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-cleanup-"))
  try {
    expect(await runFixture(directory, "cleanup")).toEqual({
      missing: true, failed: true, conflict: true, shared: true, retired: 503, idle: "idle",
      failedLive: false, suspendedLive: true, closingLive: false,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const stage of ["prepare-create", "prepare-context"] as const) {
  test(`reopen resumes the queued claim interrupted at ${stage} exactly once`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "session-preparation-"))
    try {
      await runFixture(directory, "commit")
      const { turnID } = await readCommittedRetry(directory)
      expect(await runFixture(directory, stage, start + 1)).toMatchObject({
        before: { phase: "admitting", queuedCount: 1 },
        progressed: true, staleProgress: false,
        after: { phase: "running", queuedCount: 0, sessionID: "ses_fixture", turnID },
      })
      expect(await runFixture(directory, "tick", start + 2)).toEqual({ progressed: false })
      expect(await readFile(join(directory, "accepted"), "utf8")).toMatch(/^msg_[\w-]+\n$/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 10000)
}

test("SIGKILL after reservation: restart and simultaneous keyed replay dispatch the original hold once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserved-restart-"))
  try {
    await runFixture(directory, "commit")
    const { turnID } = await readCommittedRetry(directory)
    await runFixture(directory, "reserve", start + 1)
    const id = (await readFile(join(directory, "reserved"), "utf8")).trim()
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
    expect(await runFixture(directory, "reserved-restart", start + 2)).toMatchObject({
      shared: true, duplicate: false, progressed: true, lookups: 1,
      receipt: { replayed: true, turn: { id: turnID } },
      status: { phase: "running", queuedCount: 0, turnID },
    })
    expect(await readFile(join(directory, "requests"), "utf8")).toBe("GET\n")
    expect(await runFixture(directory, "tick", start + 3)).toEqual({ progressed: false })
    const handle = await openStandaloneConversationStorage(directory, conversationID)
    try {
      const jobs = standaloneSessionJobs({ ...handle.storage, transaction: handle.transaction })
      const { hold } = await expectPendingObservation(new ConversationStore(handle.storage), jobs, turnID, join(directory, "accepted"))
      expect(hold.reservationID).toBe(id)
    } finally {
      await handle.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

for (const stage of ["unknown", "retired", "cancel", "generation", "epoch", "replace", "late", "lost"] as const) {
  test(`reserved recovery preserves ownership across ${stage}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserved-owner-"))
    try {
      await runFixture(directory, "commit")
      await runFixture(directory, "reserve", start + 1)
      const id = (await readFile(join(directory, "reserved"), "utf8")).trim()
      const result = await runFixture(directory, `reserved-${stage}`, start + 2)
      const sent = stage === "late" || stage === "lost"
      expect(result).toMatchObject({
        lookups: 1, progressed: false, status: {
          phase: "admitting", queuedCount: sent ? 0 : 1,
          dispatch: { outcome: "unknown", operationID: id, action: sent ? "reconcile-before-retry" : "verify-reservation" },
        },
      })
      const handle = await openStandaloneConversationStorage(directory, conversationID)
      try {
        const next = await handle.transaction(tx => standaloneSessionJobs(tx).next())
        expect(next?.kind).toBe(sent ? "turn:observe" : "admission:retry")
        if (stage !== "lost") expect(result).toMatchObject({ replacement: next?.token })
        const state = await new ConversationStore(handle.storage).get()
        expect(state.budgetReservation).toMatchObject({ reservationID: id, dispatched: sent })
      } finally {
        await handle.close()
      }
      if (stage === "unknown") {
        expect(await runFixture(directory, "reserved-restart", start + 5_002)).toMatchObject({ progressed: true })
        expect(await readFile(join(directory, "accepted"), "utf8")).toBe(`msg_${id}\n`)
        return
      }
      const accepted = join(directory, "accepted")
      if (sent) expect(await readFile(accepted, "utf8")).toBe(`msg_${id}\n`)
      else expect(await Bun.file(accepted).exists()).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 10000)
}

test("an immediate reserved turn has no persisted queue body and remains explicitly unresolved", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserved-immediate-"))
  try {
    await runFixture(directory, "reserve-immediate")
    const id = (await readFile(join(directory, "reserved"), "utf8")).trim()
    expect(await runFixture(directory, "reserved-restart", start + 5_000)).toMatchObject({
      progressed: false, lookups: 0, receipt: { error: "admission_in_progress" },
      status: { queuedCount: 0, dispatch: { operationID: id, outcome: "unknown", action: "verify-reservation" } },
    })
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("an unbound legacy hold cannot be assigned to the waiting head on restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserved-legacy-"))
  try {
    await runFixture(directory, "commit")
    const { original } = await readCommittedRetry(directory)
    const handle = await openStandaloneConversationStorage(directory, conversationID)
    try {
      await new ConversationStore(handle.storage).patch({
        phase: "admitting", sessionID: "ses_fixture",
        budgetReservation: { reservationID: "unbound", dispatched: false, date: "2026-12-16" },
      })
    } finally {
      await handle.close()
    }
    expect(await runFixture(directory, "tick", start + 1)).toEqual({
      progressed: false, dispatch: { operationID: "unbound", outcome: "unknown", action: "verify-reservation" },
    })
    expect((await readCommittedRetry(directory)).original).toEqual(original)
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a host without observation still drains a committed admission retry wake", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-no-observer-"))
  try {
    await runFixture(directory, "commit")
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
    const result = await runFixture(directory, "no-observer", start + 1)
    expect(result).toMatchObject({ progressed: true })
    const accepted = await readFile(join(directory, "accepted"), "utf8")
    expect(accepted).toMatch(/^msg_[\w-]+\n$/)
    const view = await openJobView(directory)
    try {
      const state = await view.store.get()
      expect(state.phase).toBe("running")
      expect(state.queue).toEqual([])
      expect(state.budgetReservation?.reservationID).toBe(accepted.trim().slice(4))
      expect((await view.jobs.next())?.kind).toBe("turn:observe")
    } finally {
      await view.opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("corrupt supported wake rows refuse reads and acknowledgements without mutating durable state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-corrupt-wake-"))
  let opened
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction })
    const deadline = Date.now() + 60_000
    await jobs.observe(deadline, { sessionID: "session", reservationID: "operation" })
    const valid = await jobs.next()
    if (!valid) throw new Error("missing observation wake")
    const before = await opened.transaction(tx => tx.list())
    for (const corrupted of [
      { ...valid, token: "not-a-token" },
      { ...valid, kind: "admission:retry" },
      { ...valid, payload: { ...valid.payload, dueAt: deadline + 1 } },
      { ...valid, payload: { ...valid.payload, unexpected: true } },
    ]) {
      await opened.storage.put("sessionJob:turn:observe", corrupted)
      await expect(jobs.next()).rejects.toThrow(/Invalid standalone session job/)
      await expect(jobs.pending()).rejects.toThrow(/Invalid standalone session job/)
      await expect(jobs.acknowledge(valid.kind, valid.token)).rejects.toThrow(/Invalid standalone session job/)
    }
    await opened.storage.put("sessionJob:turn:observe", valid)
    expect(await opened.transaction(tx => tx.list())).toEqual(before)
    expect(await jobs.next()).toEqual(valid)
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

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

test("five cold session failures exhaust only the original admission and never dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "queue-cap-"))
  try {
    await runFixture(directory, "commit")
    const { original, turnID } = await readCommittedRetry(directory)
    let now = original.time
    async function runAttempt(attempt: number) {
      await runFixture(directory, "offline", now)
      const { opened, store, jobs } = await openJobView(directory)
      try {
        const head = (await store.get()).queue?.[0]
        expect((await store.get()).budgetReservation).toBeUndefined()
        if (attempt < 5) {
          now += 5_000 * attempt
          expect(head).toMatchObject({ turnID, id: original.payload.queueID, attempts: attempt, nextAttemptAt: now })
          expect(await jobs.next()).toMatchObject({ kind: "admission:retry", time: now, payload: { queueID: head?.id } })
        } else {
          expect(head).toBeUndefined()
          expect(await store.getTurn(turnID)).toMatchObject({ state: "failed", admissionFailure: "session_start_retry_limit" })
          expect((await jobs.pending()).some(wake => wake.kind === "admission:retry")).toBe(false)
          now += 60_000
        }
      } finally { await opened.close() }
    }
    for (let attempt = 1; attempt <= 6; attempt++) await runAttempt(attempt)
    expect(await readFile(join(directory, "starts"), "utf8")).toBe("start\n".repeat(5))
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30000)
