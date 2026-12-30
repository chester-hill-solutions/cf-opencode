import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, onTestFinished, vi } from "vitest"
import type { Conversation } from "../src/conversation"
import type { ConversationAdmissions, ConversationAdmissionsOptions } from "../src/conversation/admissions"
import type { ConversationScheduler, ConversationSchedulerOptions } from "../src/conversation/scheduler"
import { stateBinding, TURN_DEADLINE_CLOCK_KEY, type TurnDeadlineClock } from "../src/conversation/turn-deadline-clock"
import { conversationKey, type AgentRef } from "../src/tenancy"
import { newTurn, turnDigest } from "../src/turns"
import { agentSettingsName, DEFAULT_AGENT, type SettingsHandle } from "../src/vault"
import { accountingRuntime } from "./helpers/accounting-policy"
import { clearAlarm } from "./helpers/alarms"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { A1, browserLogin, prepareIsolationMatrix, type BrowserLogin } from "./helpers/isolation-matrix"
import { assertNoAccountingWrite, qualificationLedger, scopedAccountingRows } from "./helpers/qualification-ledger"
import { applyQuotaMigrations, seedTestTenantQuota } from "./helpers/quota-schema"
import { usageLogResponse } from "./helpers/usage-log"
import { prepareWorkProposal, stubWorkQuestions } from "./helpers/work-extension"

const minute = 60_000
const settings = (agent: AgentRef) => env.SETTINGS.getByName(agentSettingsName(agent))
const restored = { enabled: true, maxActiveMs: 75 * minute, maxWallMs: 120 * minute, stopAfterMs: 50 * minute }
type Prompt = ConversationAdmissionsOptions["prompt"]
type Transport = { sessionID: string; prompt: Prompt }

async function configure(turnDeadline: typeof restored, agent: AgentRef) {
  const response = await settings(agent).fetch("https://settings/put", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ streaming: false, turnDeadline }),
  })
  await response.arrayBuffer()
  expect(response.status).toBe(200)
}

function refusePolicyRead(instance: Conversation) {
  const real = Reflect.get(instance, "settingsDO") as SettingsHandle
  const refusal = vi.fn(() => new Response(null, { status: 503 }))
  const proxy: SettingsHandle = {
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      return url.pathname === "/get" ? refusal() : real.fetch(input, init)
    },
  }
  Object.defineProperty(instance, "settingsDO", { configurable: true, value: proxy })
  return refusal
}

function controls(instance: Conversation) {
  const admissions = Reflect.get(instance, "admissions") as ConversationAdmissions
  const options = Reflect.get(admissions, "options") as ConversationAdmissionsOptions
  const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
  const { work } = Reflect.get(scheduler, "options") as ConversationSchedulerOptions
  return { admissions, options, store: options.store, scheduler, work, retry: () => scheduler.capability.getPayload("admission:retry") }
}

async function open(instance: Conversation, { sessionID, prompt }: Transport, runtime?: Conversation["transport"]) {
  const opened = controls(instance)
  const { options } = opened
  if (runtime) {
    instance.transport = runtime
    const submit = options.prompt
    options.prompt = async (...args) => {
      await submit(...args)
      await prompt(...args)
    }
  } else {
    options.session.ensure = async () => {
      await options.store.patch({ sessionID })
      return sessionID
    }
    options.session.baseline = async () => undefined
    options.prompt = prompt
  }
  await (await instance.fetch(new Request("https://conversation/health"))).arrayBuffer()
  return opened
}

async function enqueue(admissions: ConversationAdmissions, text: string) {
  const digest = await turnDigest({ text, delivery: "queue" })
  const turn = newTurn({ state: "queued", delivery: "queue", digest })
  const idempotencyKey = "queued-" + text
  const receipt = await admissions.enqueue(text, undefined, { turn, idempotencyKey })
  if (receipt.kind !== "enqueued") throw new Error("Expected queued turn")
  return { entry: { id: receipt.id, text, idempotencyKey, turnID: turn.id }, key: { turnID: turn.id, digest } }
}

async function refuseHead(instance: Conversation, storage: DurableObjectStorage, transport: Transport) {
  const { admissions, store, retry } = await open(instance, transport)
  const refused = refusePolicyRead(instance)
  const a = await enqueue(admissions, "A")
  await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
  expect(refused).toHaveBeenCalled()
  const wake = retry()
  const hold = (await store.get()).budgetReservation
  if (!wake || !hold?.date) throw new Error("Expected a dated hold and retry")
  expect(hold).toMatchObject({ dispatched: false, queueID: a.entry.id, date: new Date().toISOString().slice(0, 10) })
  expect(wake).toMatchObject({ queueID: a.entry.id, reason: "queue-session-retry" })
  expect(wake.dueAt).toBeGreaterThan(Date.now())
  const b = await enqueue(admissions, "B")
  const c = await enqueue(admissions, "C")
  const { queue, turnKeys, budgetReservation, phase } = await store.get()
  expect(phase).toBe("queued")
  expect(budgetReservation).toEqual(hold)
  expect(queue).toMatchObject([{ ...a.entry, attempts: 1, nextAttemptAt: wake.dueAt }, b.entry, c.entry])
  expect(turnKeys).toMatchObject({ "queued-A": a.key, "queued-B": b.key, "queued-C": c.key })
  expect(retry()).toEqual(wake)
  expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toBeUndefined()
  return { a: a.entry, b: b.entry, queue, turnKeys, hold, wake, date: hold.date }
}

async function recoverQueue(acknowledgement: "received" | "lost", runtime?: Conversation["transport"], agent = DEFAULT_AGENT) {
  onTestFinished(() => { vi.useRealTimers() })
  // Keep all samples in one UTC second and the successor's native alarms ahead of the host clock.
  const enqueuedAt = Math.ceil(vi.getRealSystemTime() / 1000) * 1000 + (runtime ? 5_000 : 0)
  const dispatchedAt = enqueuedAt + 500
  vi.setSystemTime(enqueuedAt)
  const name = conversationKey(agent, "C1:deadline-retry-" + crypto.randomUUID())
  const fresh = () => env.CONVERSATION.getByName(name)
  const conversationID = fresh().id.toString()
  const ledger = () => runInDurableObject(settings(agent), async (_, { storage }) =>
    scopedAccountingRows(await storage.list({ limit: 1000 }), conversationID))
  const prompts: Parameters<Prompt>[] = []
  const prompt: Prompt = async (...args) => {
    prompts.push(args)
    if (acknowledgement === "lost" && args[1] === "A") throw new Error("connection reset after dispatch")
  }
  const sessionID = runtime ? "ses_1" : acknowledgement === "received" ? "ses_retry" : "ses_retry_lost"
  const transport = { sessionID, prompt }
  await configure({ enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute, stopAfterMs: 40 * minute }, agent)
  const saved = await runInDurableObject(fresh(), (instance, { storage }) => refuseHead(instance, storage, transport))
  const { a, b, queue, turnKeys, hold, date, wake } = saved
  const [savedA, savedB, savedC] = queue ?? []
  if (!savedA || !savedB || !savedC) throw new Error("Missing saved queue head or successor")
  expect(savedA.enqueuedAt).toBe(enqueuedAt)
  const { reservationID } = hold
  const before = await ledger()
  qualificationLedger(before, { conversationID, reservationID, date }, "held")
  expect(prompts).toEqual([])
  await expect(runInDurableObject(fresh(), (_, state) => state.abort())).rejects.toThrow(/called abort/i)
  await configure(restored, agent)
  assertNoAccountingWrite(before, await ledger())

  const verifyDispatch = async (opened: Awaited<ReturnType<typeof open>>, storage: DurableObjectStorage) => {
    const { store, scheduler, work, retry } = opened
    const state = await store.get()
    expect(state).toMatchObject({
      phase: "running", turnID: a.turnID, runStartedAt: dispatchedAt, turnKeys, queue: queue?.slice(1),
      budgetReservation: { reservationID, date, dispatched: true },
    })
    const turn = await store.getTurn(a.turnID)
    expect(turn).toMatchObject({ state: "running", reservationID, sessionID, id: a.turnID })
    expect(turn?.finishedAt).toBeUndefined()
    expect(state.turnCompletion).toBeUndefined()
    expect(state.closedTurn).toBeUndefined()
    const clock = await storage.get(TURN_DEADLINE_CLOCK_KEY)
    expect(clock).toMatchObject({
      turnID: a.turnID, reservationID, reservationDate: date, runStartedAt: state.runStartedAt,
      maxActiveMs: restored.maxActiveMs,
      policy: { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: restored.stopAfterMs, wallAfterMs: restored.maxWallMs },
    })
    const next = retry()
    if (!next) throw new Error("Missing next admission wake")
    expect(next.queueID).toBe(b.id)
    const observer = scheduler.capability.getPayload("turn:observe")
    expect(observer).toMatchObject({
      epoch: wake.epoch, sessionID, reservationID, reservationDate: date, dueAt: expect.any(Number),
    })
    const events = await store.eventsAfter(0)
    const errors = events.filter(({ event }) => event.type === "error")
    expect(errors).toMatchObject(acknowledgement === "lost" ? [{ event: {
      type: "error", turnID: a.turnID,
      message: "queued prompt dispatch outcome is unknown; reservation retained: connection reset after dispatch",
    } }] : [])
    expect(prompts).toEqual([[sessionID, a.text, reservationID, "http", date]])
    // Replay at the domain handler without replacing B's durable job. Only B is eligible for rescheduling.
    expect(await scheduler.isCurrent(wake)).toBe(true)
    const later = { rescheduleAt: savedB.nextAttemptAt }
    expect(await work.admissionRetry(next)).toEqual(later)
    expect(await work.admissionRetry({ ...wake, queueID: b.id })).toEqual(later)
    expect(await work.admissionRetry(wake)).toBeUndefined()
    expect(retry()).toEqual(next)
    expect(scheduler.capability.getPayload("turn:observe")).toEqual(observer)
    expect(await store.eventsAfter(0)).toEqual(events)
    expect(await store.get()).toEqual(state)
    expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toEqual(clock)
    expect(prompts).toEqual([[sessionID, a.text, reservationID, "http", date]])
    return { state, clock, observer, next, events }
  }

  const dispatched = await runInDurableObject(fresh(), async (instance, { storage }) => {
    const opened = await open(instance, transport, runtime)
    expect(await opened.store.get()).toMatchObject({ phase: "queued", queue, turnKeys, budgetReservation: hold })
    expect(opened.retry()).toEqual(wake)
    expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toBeUndefined()
    expect(prompts).toEqual([])
    vi.setSystemTime(dispatchedAt)
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
    return verifyDispatch(opened, storage)
  })
  assertNoAccountingWrite(before, await ledger())
  if (acknowledgement === "received") return

  await expect(runInDurableObject(fresh(), (_, state) => state.abort())).rejects.toThrow(/called abort/i)
  vi.setSystemTime(dispatchedAt + 250)
  const reopened = await runInDurableObject(fresh(), async (instance, { storage }) =>
    verifyDispatch(await open(instance, transport, runtime), storage))
  expect(reopened).toEqual(dispatched)
  assertNoAccountingWrite(before, await ledger())
  return { name, fresh, ledger, before, a, b, savedB, savedC, turnKeys, prompts, sessionID, dispatchedAt, dispatched,
    owner: { conversationID, reservationID, date } }
}

it("recovers a queued deadline read failure after restart on the original hold and ignores the old head's retry", async () => {
  await recoverQueue("received")
})

it("preserves the unresolved queued dispatch across a second restart after a lost prompt acknowledgement", async () => {
  await recoverQueue("lost")
})

type Recovery = NonNullable<Awaited<ReturnType<typeof recoverQueue>>>

function successorRuntime() {
  let priced = false
  let completed: number | undefined
  const requests: string[] = []
  const sdk = accountingRuntime(id => {
    completed ??= Date.now()
    return [
      { id, type: "user", content: [{ type: "text", text: "A" }] },
      { id: "answer", type: "assistant", finish: "stop", content: [{ type: "text", text: "A finished" }],
        time: { completed }, tokens: { input: 2, output: 1 }, ...(priced ? { cost: 0.01 } : {}) },
    ]
  })
  const transport: NonNullable<Conversation["transport"]> = port => ({
    async fetch(input, init) {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname
      requests.push(path)
      // The terminal context arrives first. Append the priced step and terminal together later.
      if (!priced && path === "/api/experimental/session/ses_1/log") return usageLogResponse(input, "ses_1", [])
      return sdk.transport(port).fetch(input, init)
    },
  })
  return { transport, requests, prompts: sdk.prompts, restorePrice: () => { priced = true } }
}

async function blockedSuccessor(run: Recovery) {
  const { fresh, owner, a, b, savedB, savedC, turnKeys, dispatched } = run
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    const { store, retry } = controls(instance)
    await driveConversationJobs(instance, storage, ["turn:observe"])
    const paused = await store.get()
    expect(paused).toMatchObject({
      phase: "settling", turnID: a.turnID, budgetReservation: dispatched.state.budgetReservation,
      turnCompletion: { turnID: a.turnID, outcome: "completed", assistantMessageID: "answer" },
      queue: [savedB, savedC], turnKeys,
    })
    expect(paused.settlementError).toContain("current-turn assistant usage is unavailable")
    expect(retry()?.queueID).toBe(b.id)
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
    const blocked = await store.get()
    expect(blocked).toMatchObject({
      phase: "settling", turnID: a.turnID, turnKeys, turnCompletion: paused.turnCompletion,
      budgetReservation: { reservationID: owner.reservationID, date: owner.date, dispatched: true },
    })
    expect(blocked.queue).toEqual([{ ...savedB, nextAttemptAt: Date.now() }, savedC])
    expect(blocked.usageTerminal).toBeUndefined()
    const rearmed = retry()
    expect(rearmed?.queueID).toBe(b.id)
    expect(rearmed?.dueAt).toBeGreaterThan(Date.now())
    expect(storage.sql.exec(
      "SELECT time, running FROM cf_agents_jobs WHERE capability = ? AND id = ?", "conversation-jobs", "admission:retry",
    ).toArray()).toEqual([{ time: rearmed?.dueAt, running: 0 }])
    expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toEqual(dispatched.clock)
  })
  assertNoAccountingWrite(run.before, await run.ledger())
}

async function settleHead(run: Recovery) {
  await runInDurableObject(run.fresh(), async (instance, { storage }) => {
    const { store, retry } = controls(instance)
    await driveConversationJobs(instance, storage, ["turn:observe"])
    const state = await store.get()
    expect(state.phase).toBe("idle")
    expect(state.budgetReservation).toBeUndefined()
    expect(state.settlementError).toBeUndefined()
    expect(state.usageTerminal).toMatchObject({ sessionID: run.sessionID, assistantMessageID: "answer", seq: 2 })
    expect(state.usageExecution).toMatchObject({ terminalSeq: 3, terminalOutcome: "succeeded" })
    expect(await store.getTurn(run.a.turnID)).toMatchObject({ state: "completed", reservationID: run.owner.reservationID })
    expect(retry()?.queueID).toBe(run.b.id)
  })
  const settled = await run.ledger()
  qualificationLedger(settled, run.owner, "settled", run.sessionID)
  return settled
}

async function dispatchSuccessor(run: Recovery, settled: Map<string, unknown>) {
  const { a, b, sessionID, owner, turnKeys, savedC } = run
  vi.setSystemTime(run.dispatchedAt + 400)
  const reservationID = await runInDurableObject(run.fresh(), async (instance, { storage }) => {
    const { store, scheduler, retry } = controls(instance)
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
    const state = await store.get()
    const hold = state.budgetReservation
    if (!hold?.dispatched) throw new Error("Missing dispatched successor hold")
    expect(hold.reservationID).not.toBe(owner.reservationID)
    expect(hold.date).toBe(owner.date)
    expect(state).toMatchObject({
      phase: "running", turnID: b.turnID, turnBaseline: "answer", sessionID,
      runStartedAt: Date.now(), turnKeys, queue: [savedC],
    })
    expect(await store.getTurn(a.turnID)).toMatchObject({ state: "completed", reservationID: owner.reservationID })
    expect(await store.getTurn(b.turnID)).toMatchObject({ state: "running", reservationID: hold.reservationID })
    expect(retry()?.queueID).toBe(savedC.id)
    const binding = { reservationID: hold.reservationID, reservationDate: owner.date }
    expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toMatchObject({
      ...binding, turnID: b.turnID, runStartedAt: state.runStartedAt, version: 0,
      policy: { stopAfterMs: restored.stopAfterMs, wallAfterMs: restored.maxWallMs },
    })
    expect(scheduler.capability.getPayload("turn:observe")).toMatchObject({
      ...binding, epoch: run.dispatched.observer?.epoch, sessionID,
    })
    return hold.reservationID
  })
  const active = await run.ledger()
  const prior = new Map(active)
  const key = "reservation:" + owner.conversationID
  prior.delete(key)
  assertNoAccountingWrite(settled, prior)
  qualificationLedger(new Map([[key, active.get(key)]]), { ...owner, reservationID }, "held")
  return { active, reservationID }
}

it("fences a late observation after unpriced A settles and B dispatches on the same session", async () => {
  const runtime = successorRuntime()
  const run = await recoverQueue("lost", runtime.transport)
  const stale = run?.dispatched.observer
  if (!run || !stale) throw new Error("Missing original dispatch observation")
  await blockedSuccessor(run)
  expect(run.prompts).toHaveLength(1)
  expect(runtime.prompts).toEqual(["msg_" + run.owner.reservationID])
  runtime.restorePrice()
  const settled = await settleHead(run)
  expect(runtime.prompts).toHaveLength(1)
  const { active, reservationID } = await dispatchSuccessor(run, settled)
  expect(runtime.prompts).toEqual(["msg_" + run.owner.reservationID, "msg_" + reservationID])
  expect(run.prompts).toEqual([
    [run.sessionID, run.a.text, run.owner.reservationID, "http", run.owner.date],
    [run.sessionID, run.b.text, reservationID, "http", run.owner.date],
  ])
  await runInDurableObject(run.fresh(), async (instance, { storage }) => {
    const { store, scheduler, retry, work } = controls(instance)
    const snapshot = async () => ({
      state: await store.get(), clock: await storage.get(TURN_DEADLINE_CLOCK_KEY), events: await store.eventsAfter(0),
      observer: scheduler.capability.getPayload("turn:observe"), retry: retry(),
      requests: runtime.requests.length, prompts: runtime.prompts.length, attempts: run.prompts.length,
    })
    const before = await snapshot()
    expect(runtime.requests).toContain("/api/session/ses_1/context")
    expect(stale.dueAt).toBeGreaterThan(Date.now())
    expect(before.observer?.dueAt).toBeGreaterThan(Date.now())
    expect(await scheduler.isCurrent(stale)).toBe(true)
    expect(await work.turnObserve(stale)).toBeUndefined()
    expect(await snapshot()).toEqual(before)
  })
  assertNoAccountingWrite(active, await run.ledger())
})

async function proposeFor(run: Recovery, owner: BrowserLogin, turnID: string) {
  const dispatch = await runInDurableObject(run.fresh(), async instance => {
    const { store } = controls(instance)
    const binding = stateBinding(await store.get())
    const turn = await store.getTurn(turnID)
    if (binding?.turnID !== turnID || !turn?.runtimeGeneration || turn.sessionID !== run.sessionID) {
      throw new Error("Missing current extension dispatch")
    }
    const proposal = {
      requestID: crypto.randomUUID(), sessionID: run.sessionID, runtimeGeneration: turn.runtimeGeneration, minutes: 15,
    }
    return { binding, proposal }
  })
  return prepareWorkProposal(run.name, { ...dispatch, owner }, false, {
    activeLimitMs: restored.stopAfterMs, wallLimitMs: restored.maxWallMs,
  })
}

async function successorSnapshot(run: Recovery) {
  return runInDurableObject(run.fresh(), async (instance, { storage }) => {
    const { store, scheduler, retry } = controls(instance)
    const clock = await storage.get<TurnDeadlineClock>(TURN_DEADLINE_CLOCK_KEY)
    if (!clock?.extension) throw new Error("Missing successor extension")
    const observer = scheduler.capability.getPayload("turn:observe")
    if (!observer) throw new Error("Missing successor observation")
    expect(observer.dueAt).toBeGreaterThan(Date.now())
    expect(storage.sql.exec(
      "SELECT time, running FROM cf_agents_jobs WHERE capability = ? AND id = ?", "conversation-jobs", "turn:observe",
    ).toArray()).toEqual([{ time: observer.dueAt, running: 0 }])
    return { state: await store.get(), clock, observer, retry: retry() }
  })
}

it("refuses both stale Work extension decisions before and after restarting a same-session successor", async () => {
  await prepareIsolationMatrix()
  await applyQuotaMigrations(env.TENANCY)
  await seedTestTenantQuota(env.TENANCY, A1.tenantID)
  const owner = await browserLogin(A1.tenantID, A1.agentID)
  const runtime = successorRuntime()
  const run = await recoverQueue("lost", runtime.transport, A1)
  if (!run) throw new Error("Missing original dispatch")
  onTestFinished(() => clearAlarm(run.fresh(), { beforeClear: instance => controls(instance).scheduler.reset() }))
  const a = await proposeFor(run, owner, run.a.turnID)
  assertNoAccountingWrite(run.before, await run.ledger())

  // Force just A's observation and B's admission retry through the real handlers.
  runtime.restorePrice()
  const settled = await settleHead(run)
  const { active, reservationID } = await dispatchSuccessor(run, settled)
  const b = await proposeFor(run, owner, run.b.turnID)
  expect(b.pending.id).not.toBe(a.pending.id)
  const saved = await successorSnapshot(run)
  expect(saved.clock).toMatchObject({ turnID: run.b.turnID, reservationID })
  expect(saved.observer).toMatchObject({ sessionID: run.sessionID, reservationID })
  expect(saved.retry?.queueID).toBe(run.savedC.id)

  const checkPending = async () => {
    expect(await b.read()).toEqual(b.pending)
    expect(await successorSnapshot(run)).toEqual(saved)
    assertNoAccountingWrite(active, await run.ledger())
  }
  const refuseStale = async () => {
    for (const action of ["grant", "decline"]) {
      const response = await a.post(action)
      expect(response.status).toBe(409)
      expect(await response.text()).toBe("")
      await checkPending()
    }
  }
  await refuseStale()
  await expect(runInDurableObject(run.fresh(), (_, state) => state.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(run.fresh(), instance => {
    instance.transport = runtime.transport
    stubWorkQuestions(instance)
  })
  await checkPending()
  await refuseStale()

  const grant = await b.post("grant")
  expect(grant.status).toBe(200)
  expect(await grant.json()).toEqual({ status: "granted" })
  const activeLimitMs = restored.stopAfterMs + 15 * minute
  expect(await b.read()).toEqual({ ...b.pending, status: "granted", activeLimitMs })
  const granted = await successorSnapshot(run)
  expect(granted).toEqual({
    ...saved,
    clock: {
      ...saved.clock,
      policy: { ...saved.clock.policy, stopAfterMs: activeLimitMs },
      extension: { ...saved.clock.extension, grant: {
        owner: expect.stringMatching(/^[0-9a-f]{64}$/), at: expect.any(Number), originalStopMs: restored.stopAfterMs,
      } },
    },
  })
  const replay = await b.post("grant")
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual({ status: "replayed" })
  expect(await successorSnapshot(run)).toEqual(granted)
  assertNoAccountingWrite(active, await run.ledger())
  expect(runtime.prompts).toEqual(["msg_" + run.owner.reservationID, "msg_" + reservationID])
})
