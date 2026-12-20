import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../migrations/0006_quota_integration.sql?raw"
import type { Conversation } from "../src/conversation"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import type { ConversationLease } from "../src/conversation/lease"
import type { ConversationMessagePipelineOptions } from "../src/conversation/message-pipeline"
import type { ConversationRuntimeAccess } from "../src/conversation/runtime-access"
import type { ConversationReadiness } from "../src/conversation/readiness"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import type { ConversationTurnExecution } from "../src/conversation/turn-execution"
import { ConversationStore, type BudgetReservation, type ConversationState } from "../src/state"
import { acquireQuotaLease, setAccountQuotaPolicy, setTenantQuotaPolicy } from "../src/tenancy-quota"
import type { QuotaDatabase } from "../src/tenancy-quota-integration"
import { agentSettingsName } from "../src/vault"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { runtimeCache } from "./helpers/runtime-cache"
import { applyMigration } from "./helpers/tenancy-schema"
import { emptySessionResponse } from "./helpers/usage-log"
import { encodeCallerContext, CALLER_CONTEXT_HEADER } from "../src/caller-context"

const d1 = () => env.TENANCY as unknown as D1Database
const db = () => env.TENANCY as unknown as QuotaDatabase
const scope = { tenantID: "ten-a", agentID: "ag-a1" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(scope))
const stub = (name: string) => env.CONVERSATION.getByName("tenant:ten-a:agent:ag-a1:CA:admission-" + name)
const capacity = (maxContainers: number) =>
  setTenantQuotaPolicy(db(), scope.tenantID, { maxContainers, usageUSDaily: 10 }, { now: Date.now() })
const partial = "partial answer before stop"
const promptPath = "/api/session/ses_1/prompt"
type Outcome = "acknowledged" | "ambiguous"

beforeAll(async () => {
  const target = d1() as unknown as Parameters<typeof applyMigration>[0]
  await applyMigration(target, quotaMigration)
  await applyMigration(target, quotaIntegrationMigration)
})

beforeEach(async () => {
  for (const table of ["quota_usage_holds", "container_minute_intervals", "quota_leases"]) {
    await d1().prepare(`DELETE FROM ${table}`).bind().run()
  }
  const now = Date.now()
  await d1().prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES ('ten-a', 'TEAM-A', 'A', ?1)").bind(now).run()
  await d1().prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES ('ag-a1', 'ten-a', 'A1', ?1)").bind(now).run()
  await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now })
  await capacity(2)
  const configured = await settings().fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: true }) })
  expect(configured.ok).toBe(true)
})

function latch() {
  let release = () => {}
  const entered = new Promise<void>(resolve => { release = resolve })
  return { entered, release }
}

function message(idempotencyKey = "original", text = "synthetic admission", suffix = "") {
  return new Request("https://conversation/message" + suffix, {
    method: "POST", body: JSON.stringify({ text, idempotencyKey }),
  })
}

function runtimePort(outcome: Outcome, calls: string[]) {
  return {
    async fetch(input: Request | string | URL) {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname
      calls.push(path)
      const session = emptySessionResponse(path, input)
      if (session) return session
      if (path === "/api/session/ses_1/context") return Response.json({ data: [] })
      if (path === "/api/session/ses_1/model") return new Response(null, { status: 204 })
      if (path === promptPath) {
        if (outcome === "ambiguous" && calls.indexOf(path) === calls.length - 1) throw new Error("private lost acknowledgement")
        return Response.json({ data: {} })
      }
      throw new Error("unexpected SDK route " + path)
    },
  }
}

function bind(instance: Conversation, runtime: DurableObjectState, outcome: Outcome) {
  const owner = instance as unknown as {
    ctx: DurableObjectState
    admissions: ConversationAdmissions
    leases: ConversationLease
    readiness: ConversationReadiness
    runtimeAccess: ConversationRuntimeAccess
    scheduler: ConversationScheduler
    turnExecution: ConversationTurnExecution
    idleClose: { touch(): Promise<boolean> }
  }
  const container = {
    running: true, destroys: 0,
    async destroy() { this.running = false; this.destroys++ },
    async setInactivityTimeout() {},
    getTcpPort(): never { throw new Error("unexpected native runtime access") },
  }
  Object.defineProperty(owner.ctx, "container", { configurable: true, value: container })
  const calls: string[] = []
  const port = runtimePort(outcome, calls)
  runtimeCache(instance).markVerified(port, "original-generation", true)
  const ready = vi.spyOn(owner.readiness, "prepare").mockResolvedValue(port)
  const release = vi.spyOn(owner.leases, "releaseAfterStop")
  const stream = vi.spyOn(owner.turnExecution, "startStream").mockResolvedValue(undefined)
  const wake = () => owner.scheduler.capability.getPayload("turn:observe")
  const store = new ConversationStore(runtime.storage)
  const renew = () => driveConversationJobs(instance, runtime.storage, ["lease:renew"])
  return { instance, runtime, owner, container, port, calls, ready, release, stream, wake, store, renew, outcome }
}

type Fixture = ReturnType<typeof bind>

async function dispatched(run: Fixture) {
  expect(run.owner.runtimeAccess.activeUses).toBe(0)
  expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
  const state = await run.store.get()
  const { turnID: id, budgetReservation: hold } = state
  if (!id || !hold?.dispatched || !hold.date) throw new Error("missing dispatch identity")
  expect(state).toMatchObject({
    phase: "admitting", turns: [{ state: "dispatched", id, sessionID: "ses_1", reservationID: hold.reservationID }],
  })
  const wake = run.wake()
  expect(wake).toMatchObject({
    reason: "prompt-dispatched", sessionID: "ses_1", reservationID: hold.reservationID, reservationDate: hold.date, dueAt: expect.any(Number),
  })
  return { id, hold, originalWake: wake }
}

type Dispatch = Awaited<ReturnType<typeof dispatched>>
type Paused = Fixture & Dispatch & { resume(): Promise<Response>; next: ReturnType<typeof barrier> }

function barrier() {
  return { reached: latch(), proceed: latch() }
}

function delayCallbacks(run: Fixture) {
  const first = barrier(), next = barrier()
  const touch = run.owner.idleClose.touch.bind(run.owner.idleClose)
  let paused = 0
  const spy = vi.spyOn(run.owner.idleClose, "touch").mockImplementation(async () => {
    const result = await touch()
    if (run.calls.filter(path => path === promptPath).length > paused) {
      const gate = paused++ === 0 ? first : next
      gate.reached.release()
      await gate.proceed.entered
    }
    return result
  })
  return { first, next, spy }
}

// Delay the completion hook after the prompt has released the runtime gate.
// No part of the quota decision, stop or recording of the result is stubbed.
async function overlap(name: string, outcome: Outcome, check: (run: Paused) => Promise<void>) {
  return runInDurableObject(stub(name), async (instance, runtime) => {
    const run = bind(instance, runtime, outcome)
    await run.owner.leases.ensureHeld()
    const { first, next, spy } = delayCallbacks(run)
    const acceptance = instance.fetch(message())
    try {
      const early = await Promise.race([first.reached.entered, acceptance])
      if (early) throw new Error("admission returned early " + early.status + " after " + run.calls.join(","))
      const original = await dispatched(run)
      const resume = () => { first.proceed.release(); return acceptance }
      await check({ ...run, ...original, next, resume })
      return original
    } finally {
      first.proceed.release()
      next.proceed.release()
      await acceptance.catch(() => {})
      spy.mockRestore()
      run.stream.mockRestore()
      run.release.mockRestore()
      run.ready.mockRestore()
    }
  })
}

async function expectHold(runtime: DurableObjectState, hold: BudgetReservation) {
  const { reservationID } = hold
  const query = new URLSearchParams({ conversationID: runtime.id.toString(), reservationID })
  const usage = await settings().fetch("https://settings/usage/cutover?" + query)
  expect(await usage.json()).toMatchObject({ rows: [], holds: [{ reservationID, costUSD: 0.1 }] })
  expect(await d1().prepare("SELECT amount_usd FROM quota_usage_holds WHERE hold_id = ?1 AND expires_at > ?2")
    .bind(reservationID, Date.now()).first()).toEqual({ amount_usd: 0.1 })
}

async function refuseRenewal(run: Paused) {
  await run.store.appendEvent({ type: "assistant", turnID: run.id, text: partial })
  await denyLease(run)
}

async function denyLease(run: Fixture) {
  expect((await acquireQuotaLease(db(), { ...scope, leaseID: "second-slot" })).kind).toBe("granted")
  await capacity(1)
  await run.renew()
  expect(run.container).toMatchObject({ running: false, destroys: 1 })
}

async function notices(store: ConversationStore) {
  return (await store.eventsAfter(0)).filter(({ event }) => event.type === "error")
}

async function closedState(run: Paused) {
  const closed = await run.store.get()
  expect(closed).toMatchObject({
    phase: "idle", closedTurn: { reason: "quota_stopped" }, blocked: { state: "stopped" },
    settlementError: expect.stringMatching(/quota/), budgetReservation: run.hold,
    turns: [{ id: run.id, state: "failed", blocked: { code: "quota_exceeded", state: "stopped" } }],
  })
  expect(closed.turnID).toBeUndefined()
  expect(closed.runStartedAt).toBeUndefined()
  expect(await notices(run.store)).toMatchObject([{ event: { turnID: run.id, message: expect.stringMatching(/usage hold/) } }])
  expect(run.release).toHaveBeenCalledOnce()
  return closed
}

function stoppedReceipt(id: string, state: "held" | "unknown") {
  return { id, state: "failed", failureReason: "quota_stopped", accounting: { state } }
}

async function finishStopped(run: Paused, accounting: "held" | "unknown") {
  const response = await run.resume()
  expect(response.status).toBe(run.outcome === "ambiguous" ? 502 : 200)
  const body = await response.json()
  expect(body).toMatchObject({ turn: stoppedReceipt(run.id, accounting) })
  expect(JSON.stringify(body)).not.toMatch(/private lost acknowledgement|reservation retained/)
}

async function afterRestart(name: string, { id, hold }: Dispatch) {
  await expect(runInDurableObject(stub(name), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(stub(name), async (instance, runtime) => {
    const calls: number[] = []
    instance.transport = port => { calls.push(port); throw new Error("unexpected runtime use") }
    const url = "https://conversation/turns/" + id
    const output = { available: true, replay: "retained" }
    const expected = stoppedReceipt(id, "held")
    const detail = await instance.fetch(new Request(url))
    expect(await detail.json()).toMatchObject({ turn: { ...expected, output } })
    const reply = await instance.fetch(new Request(url + "/reply"))
    expect(await reply.json()).toEqual({ ...output, reply: partial })
    for (const suffix of ["/replay", ""]) {
      const replay = await instance.fetch(message("original", "synthetic admission", suffix))
      expect(replay.status).toBe(200)
      expect(await replay.json()).toMatchObject({ replayed: true, duplicate: true, turn: expected })
      const conflict = await instance.fetch(message("original", "changed", suffix))
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: id })
    }
    const store = new ConversationStore(runtime.storage)
    expect(await store.get()).toMatchObject({ phase: "idle", closedTurn: { reason: "quota_stopped" }, budgetReservation: hold })
    expect(await notices(store)).toHaveLength(1)
    await expectHold(runtime, hold)
    expect(calls).toEqual([])
  })
}

it.each(["acknowledged", "ambiguous"] as const)("retains a quota stop across a late %s callback", async outcome => {
  const original = await overlap(outcome, outcome, async run => {
    await refuseRenewal(run)
    const closed = await closedState(run)
    expect(run.wake()).toEqual(run.originalWake)
    const calls = [...run.calls]
    const prepares = run.ready.mock.calls.length
    await finishStopped(run, "held")
    expect(await run.store.get()).toEqual(closed)
    expect(run.wake()).toEqual(run.originalWake)
    await driveConversationJobs(run.instance, run.runtime.storage, ["turn:observe"])
    expect(run.wake()).toBeUndefined()
    expect(await closedState(run)).toEqual(closed)
    expect(run.container.destroys).toBe(1)
    expect(run.stream).not.toHaveBeenCalled()
    expect(run.ready).toHaveBeenCalledTimes(prepares)
    expect(run.calls).toEqual(calls)
    await expectHold(run.runtime, run.hold)
  })
  await afterRestart(outcome, original)
})

async function accepted(run: Paused) {
  const response = await run.resume()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ turn: { id: run.id, state: "running" } })
  expect(await run.store.get()).toMatchObject({ phase: "running", turnID: run.id, budgetReservation: run.hold })
  expect(run.wake()).toMatchObject({ reason: "turn-started", reservationID: run.hold.reservationID })
  expect(run.stream).toHaveBeenCalledOnce()
  expect(run.release).not.toHaveBeenCalled()
  expect(run.container.destroys).toBe(0)
  await expectHold(run.runtime, run.hold)
}

it("starts an ordinary acknowledged dispatch with its original hold and observation", async () => {
  await overlap("ordinary", "acknowledged", accepted)
})

it("leaves the original dispatch wake intact if both bookkeeping writes fail", async () => {
  await overlap("rollback", "acknowledged", async run => {
    const marked = await run.store.get()
    const schedule = run.owner.scheduler.schedule.bind(run.owner.scheduler)
    const reasons: Array<string | undefined> = []
    const fault = vi.spyOn(run.owner.scheduler, "schedule").mockImplementation(async (kind, time, payload, sealed) => {
      if (kind !== "turn:observe") return schedule(kind, time, payload, sealed)
      reasons.push(payload?.reason)
      throw new Error("synthetic observation write failure")
    })
    try {
      const result = await run.resume()
      expect(result.status).toBe(200)
      expect(reasons).toEqual(["turn-started", "accepted-turn-bookkeeping-recovery"])
      expect(await run.store.get()).toEqual(marked)
      expect(run.wake()).toEqual(run.originalWake)
      expect(run.owner.admissions.active).toBe(false)
      expect(run.stream).not.toHaveBeenCalled()
      expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
      await expectHold(run.runtime, run.hold)
    } finally {
      fault.mockRestore()
    }
  })
})

async function expectUnlinked(run: Fixture, hold: BudgetReservation, wake: ReturnType<Fixture["wake"]>, stop: boolean) {
  const state = await run.store.get()
  expect(state).toMatchObject({ phase: stop ? "idle" : "running", budgetReservation: hold, queue: [] })
  expect(state.turnID).toBeUndefined()
  expect(state.turns ?? []).toEqual([])
  expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
  expect(run.stream).toHaveBeenCalledTimes(stop ? 0 : 1)
  expect(run.release).toHaveBeenCalledTimes(stop ? 1 : 0)
  if (stop) {
    expect(state.closedTurn?.reason).toBe("quota_stopped")
    expect(run.wake()).toEqual(wake)
  } else expect(run.wake()?.reason).toBe("turn-started")
  await expectHold(run.runtime, hold)
}

// Restore the queue shape from before tracked turns. Drive the drain directly
// so the test can await the lease job without also waiting for the paused drain.
it.each([false, true])("keeps a legacy queue dispatch unlinked (quota stop=%s)", async stop => {
  await runInDurableObject(stub("legacy-" + stop), async (instance, runtime) => {
    const run = bind(instance, runtime, "acknowledged")
    await run.owner.leases.ensureHeld()
    expect((await instance.fetch(new Request("https://conversation/health"))).ok).toBe(true)
    await runtime.storage.put("state", {
      phase: "queued", seen: [], pending: {},
      queue: [{ id: "queue-1", enqueuedAt: 1, source: "http", text: "legacy work", attempts: 0 }],
    } satisfies ConversationState)
    const { first, next, spy } = delayCallbacks(run)
    const drain = run.owner.admissions.drainQueue()
    try {
      expect(await Promise.race([first.reached.entered, drain])).toBeUndefined()
      const marked = await run.store.get()
      const hold = marked.budgetReservation
      if (!hold?.dispatched) throw new Error("missing legacy dispatch")
      expect(marked).toMatchObject({ phase: "admitting", sessionID: "ses_1", queue: [] })
      expect(marked.turnID).toBeUndefined()
      const wake = run.wake()
      expect(wake).toMatchObject({ reservationID: hold.reservationID, reason: "queued-prompt-dispatched" })
      if (stop) await denyLease(run)
      first.proceed.release()
      await drain
      await expectUnlinked(run, hold, wake, stop)
    } finally {
      first.proceed.release()
      next.proceed.release()
      await drain.catch(() => {})
      spy.mockRestore()
      run.stream.mockRestore()
      run.release.mockRestore()
      run.ready.mockRestore()
    }
  })
})

it("checks ownership again if the stop lands during the streaming settings read", async () => {
  await overlap("settings", "acknowledged", async run => {
    const pipeline = Reflect.get(run.instance, "messagePipeline") as { options: ConversationMessagePipelineOptions }
    const gate = barrier()
    const read = pipeline.options.settings
    const delay = vi.spyOn(pipeline.options, "settings").mockImplementationOnce(async () => {
      const value = await read()
      gate.reached.release()
      await gate.proceed.entered
      return value
    })
    const result = run.resume()
    try {
      expect(await Promise.race([gate.reached.entered, result])).toBeUndefined()
      expect(await run.store.get()).toMatchObject({ phase: "running", turnID: run.id })
      const wake = run.wake()
      expect(wake).toMatchObject({ reason: "turn-started" })
      await refuseRenewal(run)
      const stopped = await closedState(run)
      gate.proceed.release()
      await finishStopped(run, "held")
      expect(run.stream).not.toHaveBeenCalled()
      expect(await run.store.get()).toEqual(stopped)
      expect(run.wake()).toEqual(wake)
    } finally {
      gate.proceed.release()
      delay.mockRestore()
    }
  })
})

// Roll back the closure transaction once, leaving the prior confirmed stop
// proof and lease retry in place. Never simulate the stop by setting the key.
async function failClosure(run: Paused) {
  const { ctx } = run.owner
  const descriptor = Object.getOwnPropertyDescriptor(ctx, "storage")
  let injected = false
  const storage = new Proxy(ctx.storage, { get(target, key) {
    if (key === "transaction") return (write: (txn: DurableObjectTransaction) => Promise<unknown>) =>
      target.transaction(async txn => {
        const result = await write(txn)
        const state = await txn.get<ConversationState>("state")
        if (!injected && state?.closedTurn?.reason === "quota_stopped") {
          injected = true
          throw new Error("synthetic quota closure rollback")
        }
        return result
      })
    const value = Reflect.get(target, key, target)
    return typeof value === "function" ? value.bind(target) : value
  } })
  Object.defineProperty(ctx, "storage", { configurable: true, value: storage })
  try {
    await refuseRenewal(run)
    expect(injected).toBe(true)
  } finally {
    if (descriptor) Object.defineProperty(ctx, "storage", descriptor)
    else Reflect.deleteProperty(ctx, "storage")
  }
}

it("preserves a pending stop proof until the lease job can finish the closure", async () => {
  await overlap("pending", "acknowledged", async run => {
    await failClosure(run)
    const proof = await run.runtime.storage.get("quotaStopPending")
    expect(proof).toBeDefined()
    const pending = await run.store.get()
    expect(pending).toMatchObject({ phase: "admitting", turnID: run.id, budgetReservation: run.hold })
    const receipt = await run.resume()
    expect(receipt.status).toBe(200)
    expect(await receipt.json()).toMatchObject({ turn: { id: run.id, state: "dispatched", accounting: { state: "held" } } })
    expect(await run.store.get()).toEqual(pending)
    expect(await run.runtime.storage.get("quotaStopPending")).toEqual(proof)
    expect(run.wake()).toEqual(run.originalWake)
    expect(run.release).not.toHaveBeenCalled()
    expect(run.stream).not.toHaveBeenCalled()
    expect(await notices(run.store)).toEqual([])
    await run.renew()
    await closedState(run)
    expect(await run.runtime.storage.get("quotaStopPending")).toBeUndefined()
    expect(run.container.destroys).toBe(1)
    expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
    await expectHold(run.runtime, run.hold)
  })
})

// Simulate reconciliation and a replacement runtime. The hold release itself
// must be acknowledged by Settings before admitting a real same-session B.
async function replaceStoppedRuntime(run: Paused) {
  await refuseRenewal(run)
  await closedState(run)
  expect(await run.instance.releaseBudgetReservation(run.hold)).toBe(true)
  await run.store.patch({ settlementError: undefined })
  await capacity(2)
  run.container.running = true
  runtimeCache(run.instance).markVerified(run.port, "successor-generation", true)
}

async function pendingSuccessor(run: Paused) {
  const pending = await run.store.get()
  const { turnID, budgetReservation } = pending
  if (!turnID || !budgetReservation?.dispatched) throw new Error("successor dispatch missing")
  expect(turnID).not.toBe(run.id)
  expect(budgetReservation.reservationID).not.toBe(run.hold.reservationID)
  expect(pending).toMatchObject({ phase: "admitting", sessionID: "ses_1" })
  expect(run.owner.admissions.active).toBe(true)
  const wake = run.wake()
  expect(wake).toMatchObject({ reservationID: budgetReservation.reservationID, reason: "prompt-dispatched" })
  return { pending, turnID, hold: budgetReservation, wake }
}

async function checkSuccessor(run: Paused, finishOriginal = true) {
  const successor = await pendingSuccessor(run)
  if (finishOriginal) await finishStopped(run, "unknown")
  expect(run.owner.admissions.active).toBe(true)
  expect(await run.store.get()).toEqual(successor.pending)
  expect(run.wake()).toEqual(successor.wake)
  expect(run.stream).not.toHaveBeenCalled()
  expect(await notices(run.store)).toHaveLength(1)
  await expectHold(run.runtime, successor.hold)
  return successor
}

it.each(["acknowledged", "ambiguous"] as const)("keeps B in control when A's %s callback arrives during B's admission", async outcome => {
  await overlap("successor-" + outcome, outcome, async run => {
    await replaceStoppedRuntime(run)
    const next = run.instance.fetch(message("successor", "different work"))
    try {
      const early = await Promise.race([run.next.reached.entered, next])
      if (early) throw new Error("successor returned before its prompt callback: " + early.status)
      const { turnID } = await checkSuccessor(run)
      run.next.proceed.release()
      const response = await next
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ turn: { id: turnID, state: "running" } })
      const running = await run.store.get()
      expect(running).toMatchObject({ phase: "running", turnID })
      expect(running.closedTurn).toBeUndefined()
      expect(run.owner.admissions.active).toBe(false)
      expect(run.calls.filter(path => path === promptPath)).toHaveLength(2)
      expect(run.container).toMatchObject({ running: true, destroys: 1 })
      expect(run.stream).toHaveBeenCalledOnce()
      expect(run.release).toHaveBeenCalledOnce()
      const replay = await run.instance.fetch(message())
      expect(await replay.json()).toMatchObject({ replayed: true, turn: stoppedReceipt(run.id, "unknown") })
      expect(await run.store.get()).toEqual(running)
    } finally {
      run.next.proceed.release()
      await next.catch(() => {})
    }
  })
})

it("closes a second dispatch stopped before its own callback in the same session", async () => {
  await overlap("two-stops", "acknowledged", async run => {
    await accepted(run)
    run.stream.mockClear()
    await replaceStoppedRuntime(run)
    const original = await run.store.getTurn(run.id)
    const next = run.instance.fetch(message("successor", "different work"))
    try {
      expect(await Promise.race([run.next.reached.entered, next])).toBeUndefined()
      const { turnID, hold, wake, pending } = await checkSuccessor(run, false)
      expect(pending.closedTurn).toBeUndefined()
      // The other slot from the first refusal remains occupied.
      await capacity(1)
      await run.renew()
      expect(run.container).toMatchObject({ running: false, destroys: 2 })
      await expectHold(run.runtime, hold)
      const closed = await run.store.get()
      expect(closed).toMatchObject({
        phase: "idle", closedTurn: { reason: "quota_stopped" }, budgetReservation: hold,
        turns: [run.id, turnID].map(id => ({ id, state: "failed", blocked: { state: "stopped" } })),
      })
      expect(closed.turnID).toBeUndefined()
      expect(await run.store.getTurn(run.id)).toEqual(original)
      expect(run.stream).not.toHaveBeenCalled()
      run.next.proceed.release()
      const response = await next
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ turn: stoppedReceipt(turnID, "held") })
      expect(await run.store.get()).toEqual(closed)
      expect(run.wake()).toEqual(wake)
      expect(await notices(run.store)).toMatchObject([run.id, turnID].map(id => ({ event: { turnID: id } })))
      expect(run.calls.filter(path => path === promptPath)).toHaveLength(2)
      expect(run.release).toHaveBeenCalledTimes(2)
      expect(run.stream).not.toHaveBeenCalled()
      await expectHold(run.runtime, hold)
    } finally {
      run.next.proceed.release()
      await next.catch(() => {})
    }
  })
})

it("preserves A's closure when B's dispatch transaction rolls back", async () => {
  await overlap("refused", "acknowledged", async run => {
    await accepted(run)
    await replaceStoppedRuntime(run)
    const prior = await run.store.get()
    expect(prior.closedTurn?.reason).toBe("quota_stopped")
    const wake = run.wake()
    const schedule = run.owner.scheduler.schedule.bind(run.owner.scheduler)
    let rejected = 0
    const fault = vi.spyOn(run.owner.scheduler, "schedule").mockImplementation(async (kind, time, payload, sealed) => {
      if (kind === "turn:observe" && payload?.reason === "prompt-dispatched") {
        rejected++
        throw new Error("synthetic dispatch write failure")
      }
      return schedule(kind, time, payload, sealed)
    })
    try {
      run.next.proceed.release()
      const response = await run.instance.fetch(message("refused", "not dispatched"))
      expect(rejected).toBe(1)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ ok: false, reservation: "unavailable" })
    } finally {
      fault.mockRestore()
    }
    const after = await run.store.get()
    expect(after.closedTurn).toEqual(prior.closedTurn)
    expect(after.turns).toEqual(prior.turns)
    expect(after.turnID).toBeUndefined()
    expect(after.budgetReservation?.dispatched).not.toBe(true)
    expect(run.wake()).toEqual(wake)
    expect(await notices(run.store)).toMatchObject([{ event: { turnID: run.id } }])
    expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
    expect(run.stream).toHaveBeenCalledOnce()
    expect(run.release).toHaveBeenCalledOnce()
    const replay = await run.instance.fetch(message())
    expect(await replay.json()).toMatchObject({ replayed: true, turn: stoppedReceipt(run.id, "unknown") })
  })
})

it.each(["ambiguous", "cancel", "lost-release"])("keeps the original delegation through %s at dispatch", async outcome => {
  await runInDurableObject(stub("delegation-" + outcome), async (instance, runtime) => {
    const run = bind(instance, runtime, "ambiguous")
    await run.owner.leases.ensureHeld()
    const goal = "Prepare the delegation fixture"
    const caller = {
      schemaVersion: 1 as const, kind: "api_key" as const, route: "mcp" as const,
      id: "0123456789abcdef01234567", createdBy: "operator:test",
      scope: { kind: "tenant" as const, tenantID: "ten-a", agentID: null, channelID: null },
    }
    const body = {
      text: goal, idempotencyKey: "delegation-ambiguous",
      delegation: {
        version: 1, goal, constraints: ["No network"], acceptanceCriteria: ["One report"],
        workspace: { class: "disposable" },
      },
    }
    const request = () => new Request("https://conversation/message", {
      method: "POST", headers: { [CALLER_CONTEXT_HEADER]: encodeCallerContext(caller) }, body: JSON.stringify(body),
    })
    const receipt = await instance.fetch(request())
    expect(receipt.status).toBe(202)
    const queued = await receipt.json() as { turn: { id: string }; handle: { state: string } }
    expect(queued).toMatchObject({ handle: { state: "queued" } })
    expect(run.calls.filter(path => path === promptPath)).toHaveLength(0)
    expect(run.owner.runtimeAccess.activeUses).toBe(0)
    const before = await run.store.get()
    expect(before).toMatchObject({ phase: "queued", queue: [{ turnID: queued.turn.id }] })
    expect(before.budgetReservation).toBeUndefined()
    expect(before.sessionID).toBeUndefined()

    const head = (await run.store.get()).queue?.[0]
    expect(head).toBeDefined()
    if (!head) throw new Error("missing queued head")
    await run.store.updateQueueHead(head.id, { nextAttemptAt: 0 })
    if (outcome !== "ambiguous") {
      const gate = barrier()
      const budget = Reflect.get(instance, "budgetReservations") as {
        options: { beforeDispatch(): Promise<void> }
        release(hold: BudgetReservation): Promise<boolean>
        acquire(): Promise<{ kind: string }>
      }
      const prepare = budget.options.beforeDispatch.bind(budget.options)
      const delayed = vi.spyOn(budget.options, "beforeDispatch").mockImplementation(async () => {
        await prepare()
        gate.reached.release()
        await gate.proceed.entered
      })
      const release = vi.spyOn(budget, "release")
      if (outcome === "lost-release") release.mockResolvedValue(false)
      const drain = run.owner.admissions.drainQueue()
      try {
        await Promise.race([gate.reached.entered, drain.then(() => { throw new Error("dispatch gate missed") })])
        const hold = (await run.store.get()).budgetReservation
        expect(hold).toMatchObject({ date: expect.any(String), dispatched: false })
        const url = "https://conversation/turns/" + queued.turn.id
        const cancel = await instance.fetch(new Request(url + "/cancel", {
          method: "POST", headers: { [CALLER_CONTEXT_HEADER]: encodeCallerContext(caller) },
        }))
        expect(cancel.status).toBe(202)
        expect(await cancel.json()).toMatchObject({ cancellation: { queuedCleared: true, observedStop: false } })
        expect(await (await instance.fetch(new Request(url))).json()).toMatchObject({
          turn: { state: "cancelled", accounting: { state: "held" } },
        })
        gate.proceed.release()
        expect(await drain).toBe(false)
        if (outcome === "lost-release") {
          expect(await budget.acquire()).toMatchObject({ kind: "unavailable" })
          expect((await run.store.get()).budgetReservation).toMatchObject({ ...hold, cancelled: true })
        } else expect((await run.store.get()).budgetReservation).toBeUndefined()
        expect(await (await instance.fetch(request())).json()).toMatchObject({
          replayed: true, handle: { turnID: queued.turn.id },
          turn: { id: queued.turn.id, state: "cancelled", accounting: { state: outcome === "cancel" ? "settled" : "held" } },
        })
        expect(await run.owner.admissions.drainQueue()).toBe(false)
        expect(run.calls).not.toContain(promptPath)
        expect(run.wake()).toBeUndefined()
      } finally {
        gate.proceed.release()
        await drain
        delayed.mockRestore()
        release.mockRestore()
      }
      return
    }
    await run.owner.admissions.drainQueue()
    expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
    const after = await run.store.get()
    expect(after.queue).toEqual([])
    expect(after.budgetReservation).toMatchObject({ dispatched: true })
    expect(after.turns?.filter(turn => turn.id === queued.turn.id)).toHaveLength(1)
    const status = await instance.fetch(new Request("https://conversation/turns/" + queued.turn.id))
    expect(await status.json()).toMatchObject({
      turn: { id: queued.turn.id, accounting: { state: "held" } },
      handle: { state: expect.any(String), retention: { permanent: false } },
    })
    await run.owner.admissions.drainQueue()
    const replay = await instance.fetch(request())
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({
      replayed: true, duplicate: true, turn: { id: queued.turn.id },
      handle: { turnID: queued.turn.id },
    })
    expect((await run.store.get()).turns?.filter(turn => turn.id === queued.turn.id)).toHaveLength(1)
    expect(run.calls.filter(path => path === promptPath)).toHaveLength(1)
  })
})
