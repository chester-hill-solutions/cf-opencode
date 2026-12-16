import { beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import type { ConversationLease } from "../src/conversation/lease"
import type { ConversationRuntimeAccess } from "../src/conversation/runtime-access"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import { STALE_SETTLE_MS, TURN_TIMEOUT_MS } from "../src/lifecycle"
import { ConversationStore } from "../src/state"
import { newTurn, turnDigest } from "../src/turns"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs, waitForConversationJobs } from "./helpers/conversation-jobs"
import { runtimeCache } from "./helpers/runtime-cache"

const SESSION = "ses_same_dispatch"
const PARTIAL = "partial before restart"
const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
const messages = [{ id: "user-anchor", type: "user", content: [{ type: "text", text: "fixture" }] }]
const contextPath = "/api/session/" + SESSION + "/context"
const history = JSON.stringify({ sessionID: SESSION, messages })

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function barrier() {
  return { entered: deferred(), release: deferred() }
}

function missing() {
  return Response.json({ data: { message: "Session not found" } }, { status: 404 })
}

function checkpoint(url: URL) {
  const state = url.searchParams.get("part") === "state"
  return new Response(state ? history : "synthetic workspace", { headers: {
    "content-type": "application/gzip", "x-aboiteau-checkpoint": "split",
    ...(state ? { "x-state-fingerprint": "b".repeat(64) } : { "x-workspace-fingerprint": "a".repeat(64) }),
  } })
}

// Only the native container is synthetic. Each port stays bound to its original
// process, even if its buffered response arrives after that process exits.
class NativeContainer {
  readonly images = {
    base: "registry.cloudflare.com/test/runtime-base@sha256:" + "1".repeat(64),
    evented: "registry.cloudflare.com/test/runtime-evented@sha256:" + "2".repeat(64),
  }
  readonly trace: string[] = []
  readonly destroyed: string[] = []
  readonly unexpected: string[] = []
  readonly contexts: string[] = []
  readonly permissions: string[] = []
  running = true
  loseContext = false
  unavailable = false
  losePermission = false
  delayed?: ReturnType<typeof barrier>
  exitAfterResponse = true
  stopping?: ReturnType<typeof barrier>
  private initialized = true
  private restored?: string
  private ordinal = 1

  constructor(private readonly instance: Conversation) {}
  get generation() { return "G" + this.ordinal }
  start() {
    this.ordinal++
    this.trace.push("start:" + this.generation)
    this.running = true
    this.initialized = false
  }
  async destroy() {
    this.destroyed.push(this.generation)
    this.running = this.initialized = false
    this.stopping?.entered.resolve()
    await this.stopping?.release.promise
  }
  async setInactivityTimeout() {}
  getTcpPort(port: number) {
    if (port !== 4001) throw new Error("unexpected native port")
    const source = this.generation
    return { fetch: (input: Request | string | URL, init?: RequestInit) =>
      this.fetch(source, input instanceof Request ? input : new Request(input, init)) }
  }

  private async fetch(source: string, request: Request) {
    const url = new URL(request.url)
    const path = url.pathname
    if (path === "/health" || path === "/configure") return Response.json({ ok: true })
    if (path === "/status") return Response.json({ initialized: this.initialized })
    if (path === "/start") {
      this.trace.push("proof:" + source)
      this.initialized = true
      return Response.json({ ...accountingPolicyStart, opencodeGeneration: source })
    }
    if (path === "/checkpoint") return checkpoint(url)
    if (path === "/restore") {
      const part = url.searchParams.get("part") ?? "workspace"
      const bytes = await request.text()
      this.trace.push("restore:" + part)
      if (part === "state" && bytes === history) this.restored = source
      return Response.json({ ok: true })
    }
    return this.api(source, path.replace(/^\/opencode\//, "/"))
  }

  private api(source: string, path: string) {
    if (path === "/api/config") return Response.json(accountingPolicyConfig)
    if (path === "/api/session/" + SESSION + "/permission") {
      this.permissions.push(source)
      return this.losePermission ? missing() : Response.json({ data: [] })
    }
    if (path === contextPath) return this.context(source)
    this.unexpected.push(path) // Includes any attempt to prompt again.
    return Response.json({ error: "unexpected fixture path" }, { status: 404 })
  }

  private async context(source: string) {
    const verified = runtimeCache(this.instance).generation
    this.contexts.push(source)
    if (this.unavailable) return Response.json({ error: "context unavailable" }, { status: 503 })
    const response = this.loseContext ? missing() : Response.json({ data: messages })
    const gate = this.delayed
    if (!gate) {
      this.trace.push("read:" + source + ":verified=" + verified + ":restored=" + (source === this.restored))
      return response
    }
    this.delayed = undefined
    this.trace.push("poll:" + source + ":verified=" + verified)
    gate.entered.resolve()
    await gate.release.promise
    this.trace.push("response:" + source + ":" + response.status)
    if (this.exitAfterResponse) {
      this.trace.push("exit:" + source)
      this.running = this.initialized = false
    }
    return response
  }
}

async function prepareNative(instance: Conversation, state: DurableObjectState) {
  const owner = instance as unknown as {
    ctx: object
    admissions: ConversationAdmissions
    readonly consecutiveFailures: number
    runtimeAccess: ConversationRuntimeAccess
    leases: ConversationLease
    scheduler: ConversationScheduler
    checkpoints: { capture(): Promise<boolean> }
  }
  const native = new NativeContainer(instance)
  Object.defineProperty(owner.ctx, "container", { value: native, configurable: true })
  expect(instance.transport).toBeUndefined()
  expect(env.CONTAINER_URL).toBeFalsy()
  const { storage } = state
  const id = state.id.toString()
  const current = settings()
  const { version } = await (await current.fetch("https://settings/get")).json<{ version: number }>()
  const store = new ConversationStore(storage)
  await store.patch({ phase: "idle", sessionID: SESSION, settingsVersion: version, pending: {}, seen: [] })
  expect((await instance.fetch(new Request("https://conversation/health"))).ok).toBe(true)
  await owner.leases.ensureHeld()
  const lease = await owner.leases.status()
  expect(lease).toMatchObject({ desired: "held", status: "acknowledged" })
  const warm = await instance.fetch(new Request("https://conversation/context"))
  expect(warm.status).toBe(200)
  expect(await warm.json()).toEqual({ sessionID: SESSION, messages })
  expect(runtimeCache(instance).generation).toBe("G1")
  expect(await owner.checkpoints.capture()).toBe(true)
  expect((await store.get()).checkpointManifest?.state).toBeDefined()
  expect(native.contexts.splice(0)).toEqual(["G1"])
  return { owner, native, instance, storage, id, store, lease }
}

type NativeFixture = Awaited<ReturnType<typeof prepareNative>>

async function arrange(instance: Conversation, state: DurableObjectState) {
  const run = await prepareNative(instance, state)
  const { id, owner, store } = run
  const startedAt = Date.now() - 5000
  const turn = newTurn({ delivery: "queue", digest: "fixture", state: "running", acceptedAt: startedAt })
  const reservationID = "fixture-" + turn.id
  const reserve = await settings().fetch("https://settings/usage/reserve", { method: "POST",
    body: JSON.stringify({ conversationID: id, reservationID, costUSD: 0.1 }) })
  expect(reserve.status).toBe(200)
  const { date } = await reserve.json<{ date: string }>()
  const budgetReservation = { reservationID, date, dispatched: true }
  const active = { ...turn, sessionID: SESSION, startedAt, reservationID, runtimeGeneration: "G1" }
  await store.patch({ phase: "running", runStartedAt: startedAt, turnID: turn.id, turns: [active], budgetReservation })
  await owner.scheduler.schedule("turn:observe", Date.now() + 60_000, {
    sessionID: SESSION, reservationID, reservationDate: date, reason: "native-generation-regression",
  })
  return { ...run, active, budgetReservation }
}

type Fixture = Awaited<ReturnType<typeof arrange>>

// Queue the real GET while the poll still owns its runtime borrow. Once the
// writer is waiting, FIFO order puts preparation ahead of the old poll's cleanup.
async function replaceWhilePolling(run: NativeFixture, missingResponse = true) {
  const { native } = run
  const source = native.generation
  const start = native.trace.length
  const gate = barrier()
  native.delayed = gate
  native.loseContext = missingResponse
  const access = run.owner.runtimeAccess
  const observation = driveConversationJobs(run.instance, run.storage, ["turn:observe"])
  const queued = deferred()
  let read: Promise<Response>
  try {
    await Promise.race([gate.entered.promise, observation.then(() => { throw new Error("poll never entered") })])
    expect(runtimeCache(run.instance).generation).toBe(source)
    native.loseContext = false
    const prepare = access.prepare.bind(access)
    const spy = vi.spyOn(access, "prepare").mockImplementationOnce(() => {
      const pending = prepare()
      queued.resolve()
      return pending
    })
    try {
      read = run.instance.fetch(new Request("https://conversation/context"))
      await Promise.race([queued.promise, read.then(() => { throw new Error("GET skipped preparation") })])
      expect(access.exclusivePending).toBeGreaterThan(0)
      expect(access.activeUses).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  } finally {
    gate.release.resolve()
  }
  const [, response] = await Promise.all([observation, read])
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ sessionID: SESSION, messages })
  const next = native.generation
  expect(native.trace.slice(start)).toEqual([
    "poll:" + source + ":verified=" + source, "response:" + source + ":" + (missingResponse ? 404 : 200),
    "exit:" + source, "start:" + next, "restore:workspace", "restore:state", "proof:" + next,
    "read:" + next + ":verified=" + next + ":restored=true",
  ])
}

function marker(run: NativeFixture) {
  return run.storage.get("turnMissingRecheck")
}

function observations(storage: DurableObjectStorage) {
  return storage.sql.exec<{ payload: string }>(
    "SELECT payload FROM cf_agents_jobs WHERE id = ? AND capability = ?", "turn:observe", "conversation-jobs",
  ).toArray().map(row => JSON.parse(row.payload) as Record<string, unknown>)
}

async function preservedHold(run: Fixture) {
  expect(run.native.unexpected).toEqual([])
  const state = await run.store.get()
  expect(state.budgetReservation).toEqual(run.budgetReservation)
  const query = new URLSearchParams({ conversationID: run.id, reservationID: run.budgetReservation.reservationID })
  const ledger = await settings().fetch("https://settings/usage/cutover?" + query)
  expect(await ledger.json()).toMatchObject({ rows: [], holds: [{ reservationID: run.budgetReservation.reservationID, costUSD: 0.1 }] })
  return state
}

async function expectRunning(run: Fixture, generation: string) {
  expect(run.native.destroyed, "an earlier poll must not destroy a replacement generation").toEqual([])
  expect(run.native.running).toBe(true)
  expect(runtimeCache(run.instance).generation).toBe(generation)
  expect(await run.owner.leases.status()).toEqual(run.lease)
  const state = await preservedHold(run)
  expect(state).toMatchObject({ phase: "running", turnID: run.active.id, sessionID: SESSION, runStartedAt: run.active.startedAt })
  expect(state.closedTurn).toBeUndefined()
  expect(state.lastTurnError).toBeUndefined()
  expect(await run.store.getTurn(run.active.id)).toEqual(run.active)
  expect((await run.store.eventsAfter(0)).filter(({ event }) => event.type === "error")).toEqual([])
  return state
}

function expectObservation(run: Fixture, recheck = false) {
  expect(observations(run.storage)).toMatchObject([{
    ...(recheck ? { reason: "runtime-recheck" } : {}),
    sessionID: SESSION, reservationID: run.budgetReservation.reservationID, reservationDate: run.budgetReservation.date,
  }])
}

async function expectClosed(run: Fixture, generation: string) {
  expect(run.native).toMatchObject({ destroyed: [generation], running: false })
  expect(await run.owner.leases.status()).toBeUndefined()
  const state = await preservedHold(run)
  expect(state).toMatchObject({ phase: "idle", closedTurn: { reason: "session_missing", sessionID: SESSION } })
  expect(state.turnID).toBeUndefined()
  expect(await marker(run)).toBeUndefined()
  expect(await run.store.getTurn(run.active.id)).toMatchObject({ state: "failed", failureReason: "session_missing", runtimeGeneration: "G1" })
  expect((await run.store.eventsAfter(0)).filter(({ event }) => event.type === "error"))
    .toMatchObject([{ event: { turnID: run.active.id } }])
  expect(observations(run.storage)).toEqual([])
}

async function expectPaused(run: Fixture, generation: string) {
  const paused = await expectRunning(run, generation)
  expect(await marker(run)).toMatchObject({ status: "paused" })
  expect(paused.settlementProgress?.exhausted).toBe(true)
  expect(paused.settlementProgress?.nextRetryAt).toBeUndefined()
  expect(paused.settlementError).toContain("Operator review required")
  expect(observations(run.storage)).toEqual([])
}

async function expectPartial(run: Fixture, state: "running" | "failed") {
  const url = "https://conversation/turns/" + run.active.id
  const status = await run.instance.fetch(new Request(url))
  const reply = await run.instance.fetch(new Request(url + "/reply"))
  expect([status.status, reply.status]).toEqual([200, 200])
  const output = { available: true, replay: "retained" }
  expect(await status.json()).toMatchObject({ turn: {
    id: run.active.id, state, accounting: { state: "held" }, output,
    ...(state === "failed" ? { failureReason: "session_missing" } : {}),
  } })
  expect(await reply.json()).toEqual({ ...output, reply: PARTIAL })
}

const unheldCases = ["running", "settling", "legacy", "stale-session", "invalid-time", "verified-stop"] as const
type UnheldCase = typeof unheldCases[number]
const submission = { text: "unheld", delivery: "queue", idempotencyKey: "original-unheld" } as const

// Usage and completion can be durable after release but before recordTurnOutcome.
function releasedEvidence(turnID: string, now: number, mode: UnheldCase) {
  const sessionID = mode === "stale-session" ? "ses_stale" : SESSION
  const at = mode === "invalid-time" ? 0 : now - 500
  const assistantMessageID = "assistant-settled"
  return {
    turnCompletion: { turnID, sessionID, at, assistantMessageID, outcome: "completed" as const },
    usageCursor: { sessionID: SESSION, seq: 3 },
    usageTerminal: { sessionID: SESSION, assistantMessageID, seq: 2 },
    usageExecution: {
      sessionID: SESSION, startedSeq: 1, latestStepSeq: 2, terminalSeq: 3,
      terminalOutcome: mode === "verified-stop" ? "interrupted" as const : "succeeded" as const,
    },
  }
}

function unheldTiming(mode: UnheldCase, now: number) {
  const phase = mode === "running" || mode === "legacy" ? "running" : "settling"
  const duration = phase === "settling" ? STALE_SETTLE_MS : TURN_TIMEOUT_MS
  const startedAt = now - duration + 3_000
  const due = (mode === "legacy" ? now : startedAt) + duration + 1 + (mode === "running" ? 1_000 : 0)
  const finishedAt = mode === "settling" ? now - 500 : mode === "verified-stop" ? now : due
  return { phase, startedAt, due, finishedAt } as const
}

async function seedUnheld(run: NativeFixture, mode: UnheldCase, now: number) {
  const { phase, startedAt, due, finishedAt } = unheldTiming(mode, now)
  const turn = newTurn({ delivery: "queue", digest: await turnDigest(submission), state: "running", acceptedAt: startedAt })
  const active = {
    ...turn, sessionID: SESSION, runtimeGeneration: "G1",
    ...(mode === "legacy" ? {} : { startedAt }),
    ...(mode === "running" ? { lastToolActivityAt: startedAt + 1_000 } : {}),
    ...(phase === "settling" ? { reservationID: "released-" + turn.id, executionBaseline: 0 } : {}),
  }
  const evidence = {
    sessionID: SESSION, pending: { current: SESSION, other: "ses_other" },
    ...(phase === "settling" ? releasedEvidence(turn.id, now, mode) : {}),
  }
  expect((await run.store.beginTurn(active, { key: submission.idempotencyKey, active: true })).kind).toBe("created")
  await run.store.patch({ ...evidence, phase, runStartedAt: active.startedAt })
  if (mode === "verified-stop") {
    await run.store.markTurnStopRequested(turn.id)
    await run.store.observeTurnStop(turn.id)
    expect((await run.store.getTurn(turn.id))?.cancellation).toMatchObject({ verified: true, observedAt: now })
  }
  if (mode !== "legacy") await run.store.appendEvent({ type: "assistant", text: PARTIAL, turnID: turn.id })
  return { due, phase, id: turn.id, evidence, mode, finishedAt }
}

async function startUnheld(run: NativeFixture, mode: UnheldCase, now: number) {
  const turn = await seedUnheld(run, mode, now)
  await run.owner.scheduler.schedule("turn:observe", now + 60_000, { sessionID: SESSION })
  await replaceWhilePolling(run)
  expect(await marker(run)).toMatchObject({ status: "pending" })
  if (mode === "running") await replaceWhilePolling(run)
  else {
    run.native.unavailable = true
    await driveConversationJobs(run.instance, run.storage, ["turn:observe"])
  }
  return turn
}

async function expectWaiting(run: NativeFixture, turn: Awaited<ReturnType<typeof startUnheld>>) {
  const state = await run.store.get()
  expect(state).toMatchObject({ ...turn.evidence, phase: turn.phase, turnID: turn.id })
  expect(state.settlementError).toBeUndefined()
  expect(state.settlementProgress).toBeUndefined()
  expect(state.budgetReservation).toBeUndefined()
  expect(await marker(run)).toMatchObject({ status: "paused" })
  expect(observations(run.storage)).toMatchObject([{ dueAt: turn.due, reason: "runtime-recheck-expiry" }])
  expect(run.storage.sql.exec<{ time: number }>(
    "SELECT time FROM cf_agents_jobs WHERE id = ? AND capability = ?", "turn:observe", "conversation-jobs",
  ).toArray()).toEqual([{ time: turn.due }])
}

type Unheld = Awaited<ReturnType<typeof startUnheld>>

async function expectUnresolved(run: NativeFixture, entry: Unheld) {
  const { id, due, evidence, mode, finishedAt } = entry
  const state = await run.store.get()
  expect(state).toMatchObject({ ...evidence, phase: "idle" })
  expect(state.pending).toEqual(evidence.pending)
  expect(state.runStartedAt).toBeUndefined()
  expect(state.budgetReservation).toBeUndefined()
  expect(state.turnID).toBeUndefined()
  expect(state.closedTurn).toBeUndefined()
  expect(state.settlementError).toBeUndefined()
  expect(await marker(run)).toBeUndefined()
  expect(observations(run.storage)).toEqual([])
  expect(run.owner.scheduler.capability.has("admission:retry")).toBe(false)
  const observedOutcome = mode === "settling" ? "completed" : "unknown"
  expect(await run.store.getTurn(id)).toMatchObject({ state: "unknown", observedOutcome, finishedAt })
  const legacy = await run.instance.fetch(new Request("https://conversation/state"))
  expect(legacy.status).toBe(200)
  expect(await legacy.text()).not.toContain("observedOutcome")
  await expectUnheldReads(run, entry)
  // A successor clears the shared completion pointer. Replay must rely on this turn alone.
  const next = newTurn({ delivery: "queue", digest: "successor", state: "running" })
  await run.store.beginTurn({ ...next, sessionID: SESSION, startedAt: due }, { active: true })
  await run.store.patch({ phase: "running", runStartedAt: due, turnCompletion: undefined })
  await expectUnheldReads(run, entry)
  expect((await run.store.get()).turnID).toBe(next.id)
  expect(observations(run.storage)).toEqual([])
  expect(run.owner.scheduler.capability.has("admission:retry")).toBe(false)
}

async function expectUnheldReads(run: NativeFixture, { id, mode, finishedAt }: Unheld) {
  const text = mode === "legacy" ? "" : PARTIAL
  const url = "https://conversation/turns/" + id
  const status = await run.instance.fetch(new Request(url))
  const reply = await run.instance.fetch(new Request(url + "/reply"))
  expect([status.status, reply.status]).toEqual([200, 200])
  const { turn } = await status.json<{ turn: Record<string, unknown> }>()
  const output = { available: !!text, replay: text ? "retained" : "expired" }
  const stopped = mode === "verified-stop"
  const expected = {
    id, state: stopped ? "cancelled" : mode === "settling" ? "completed" : "unknown",
    finishedAt: new Date(finishedAt).toISOString(), accounting: { state: "unknown" }, cancellation: { observedStop: stopped },
  }
  expect(turn).toMatchObject({ ...expected, output, progress: { kind: stopped ? "stop_confirmed" : expected.state, observedAt: finishedAt } })
  const list = await run.instance.fetch(new Request("https://conversation/turns"))
  expect((await list.json<{ turns: unknown[] }>()).turns).toContainEqual(expect.objectContaining({
    id, state: expected.state, finishedAt: expected.finishedAt,
  }))
  const replay = await run.instance.fetch(new Request("https://conversation/message/replay", {
    method: "POST", body: JSON.stringify(submission),
  }))
  expect(replay.status).toBe(200)
  expect(await replay.json()).toMatchObject({ replayed: true, duplicate: true, turn: expected })
  expect(turn.failureReason).toBeUndefined()
  expect(await reply.json()).toEqual({ ...output, reply: text })
  expect((await run.store.eventsAfter(0)).filter(({ event }) => event.type === "error")).toEqual([])
}

// A second writer and an admission queued during destroy must both see the
// released lease. Call-through spies also check which lock cleanup requests first.
async function observeAndCompete(run: Fixture) {
  const { admissions, runtimeAccess, leases } = run.owner
  const gate = barrier()
  run.native.stopping = gate
  const admission = vi.spyOn(admissions, "withLock")
  const exclusive = vi.spyOn(runtimeAccess, "exclusive")
  const observation = driveConversationJobs(run.instance, run.storage, ["turn:observe"])
  try {
    await Promise.race([gate.entered.promise, observation.then(() => { throw new Error("stop skipped") })])
    expect(admission).toHaveBeenCalledBefore(exclusive)
    expect(runtimeAccess.activeUses).toBe(0)
    expect(await leases.status()).toEqual(run.lease)
    const writer = runtimeAccess.exclusive(() => leases.status())
    const contender = admissions.withLock(() => leases.status())
    expect(runtimeAccess.exclusivePending).toBe(1)
    gate.release.resolve()
    const [, afterWriter, afterAdmission] = await Promise.all([observation, writer, contender])
    expect(afterWriter).toBeUndefined()
    expect(afterAdmission).toBeUndefined()
  } finally {
    gate.release.resolve()
    admission.mockRestore()
    exclusive.mockRestore()
  }
}

describe("missing sessions across native runtime replacement", () => {
  beforeEach(async () => {
    const current = settings()
    await runInDurableObject(current, async (_instance, state) => state.storage.deleteAll())
    expect((await current.fetch("https://settings/put", { method: "POST",
      body: JSON.stringify({ streaming: false, dailyBudgetUSD: 0 }) })).status).toBe(200)
  })

  it("closes a genuinely missing session on its current runtime", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-single-loss"), async (instance, state) => {
      const run = await arrange(instance, state)
      run.native.loseContext = true
      await observeAndCompete(run)
      expect(run.native.contexts).toEqual(["G1"])
      await expectClosed(run, "G1")
    })
  })

  it("does not close a present session on permission-only rejection", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-permission"), async (instance, state) => {
      const run = await arrange(instance, state)
      run.native.losePermission = true
      await driveConversationJobs(instance, state.storage, ["turn:observe"])
      expect(run.native.contexts).toEqual(["G1"])
      expect(run.native.permissions).toEqual(["G1"])
      await expectRunning(run, "G1")
      expect(await marker(run)).toBeUndefined()
      expectObservation(run)
    })
  })

  it.each(unheldCases)("bounds an unheld %s dispute without another runtime read", async mode => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-unheld-" + mode), async (instance, state) => {
      const run = await prepareNative(instance, state)
      const release = vi.spyOn(run.owner.leases, "releaseAfterStop")
      const now = Date.now()
      const clock = vi.spyOn(Date, "now").mockReturnValue(now)
      try {
        const turn = await startUnheld(run, mode, now)
        await expectWaiting(run, turn)
        // An early wake at the strict boundary must rearm the same deadline.
        clock.mockReturnValue(turn.due - 1)
        await driveConversationJobs(instance, state.storage, ["turn:observe"])
        await expectWaiting(run, turn)
        clock.mockReturnValue(turn.due)
        await instance.alarm()
        await waitForConversationJobs(state.storage)
        await expectUnresolved(run, turn)
        expect(run.native.contexts).toEqual(mode === "running" ? ["G1", "G2", "G2", "G3"] : ["G1", "G2", "G2"])
        expect(run.native.permissions).toEqual(["G1"])
        expect(run.native.unexpected).toEqual([])
        expect(run.native.destroyed).toEqual([])
        expect(release).not.toHaveBeenCalled()
        expect(await run.owner.leases.status()).toMatchObject({ desired: "held", status: "acknowledged" })
      } finally {
        clock.mockRestore()
        release.mockRestore()
      }
    })
  })

  it.each(["changed", "unavailable"])("defers a loss when proof is %s on the same port", async mode => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-reused-port-" + mode), async (instance, state) => {
      const run = await arrange(instance, state)
      const gate = barrier()
      run.native.delayed = gate
      run.native.exitAfterResponse = false
      run.native.loseContext = true
      const cache = runtimeCache(instance)
      const port = cache.apiPort
      const generation = mode === "changed" ? "G2" : ""
      expect(port).toBeDefined()
      const observation = driveConversationJobs(instance, state.storage, ["turn:observe"])
      try {
        await Promise.race([gate.entered.promise, observation.then(() => { throw new Error("poll skipped") })])
        // Simulate just the verified proof changing in place, without a cold start.
        const proof = run.owner.runtimeAccess.exclusive(() => cache.recordProof(generation, false))
        expect(run.owner.runtimeAccess.exclusivePending).toBe(1)
        gate.release.resolve()
        await Promise.all([proof, observation])
      } finally {
        gate.release.resolve()
      }
      expect(cache.apiPort).toBe(port)
      await expectRunning(run, generation)
      expect(await marker(run)).toMatchObject({ status: "pending" })
      expectObservation(run, true)
    })
  })

  it("pauses on a verification 503 without recycling after a prior transient failure", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-unavailable"), async (instance, state) => {
      const run = await arrange(instance, state)
      await replaceWhilePolling(run)
      expect(await marker(run)).toMatchObject({ status: "pending" })
      expectObservation(run, true)
      // The normal reader invalidates the cache on the first failure. The
      // verification must reprove G2 without triggering the two-failure recycle.
      run.native.unavailable = true
      const prior = await instance.fetch(new Request("https://conversation/context"))
      expect(prior.status).toBe(502)
      expect(run.owner.consecutiveFailures).toBe(1)
      expect(runtimeCache(instance).ready).toBe(false)
      await driveConversationJobs(instance, state.storage, ["turn:observe"])
      expect(run.native.contexts).toEqual(["G1", "G2", "G2", "G2"])
      expect(run.native.permissions).toEqual(["G1"])
      await expectPaused(run, "G2")
      expect(run.owner.consecutiveFailures).toBe(1)
    })
  })

  it("rolls back the marker and privileged wake together if their transaction fails", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-write-fault"), async (instance, state) => {
      const run = await arrange(instance, state)
      const { scheduler } = run.owner
      const schedule = scheduler.schedule.bind(scheduler)
      let attempted: unknown
      const spy = vi.spyOn(scheduler, "schedule").mockImplementation(async (kind, at, payload, sealed) => {
        await schedule(kind, at, payload, sealed)
        if (kind === "turn:observe" && payload?.reason === "runtime-recheck") {
          attempted = observations(run.storage)
          throw new Error("synthetic write refusal after scheduling")
        }
      })
      try {
        await replaceWhilePolling(run)
      } finally {
        spy.mockRestore()
      }
      expect(attempted).toMatchObject([{ reason: "runtime-recheck" }])
      const current = await expectRunning(run, "G2")
      expect(current.lifecycleJobError?.kind).toBe("turn:observe")
      expect(await marker(run)).toBeUndefined()
      expectObservation(run)
      expect(observations(run.storage)).toMatchObject([{ reason: "native-generation-regression" }])
    })
  })

  it.each(["healthy-restart", "late-loss", "fresh-loss", "replaced-twice"] as const)("rechecks the same dispatch after %s", async mode => {
    await runInDurableObject(env.CONVERSATION.getByName("C1:native-" + mode), async (instance, state) => {
      const run = await arrange(instance, state)
      const recheck = mode !== "healthy-restart"
      if (recheck) await run.store.appendEvent({ type: "assistant", text: PARTIAL, turnID: run.active.id })
      await replaceWhilePolling(run, recheck)
      expect(run.native.contexts).toEqual(["G1", "G2"])
      await expectRunning(run, "G2")
      expectObservation(run, recheck)
      if (recheck) {
        expect(await marker(run)).toMatchObject({ status: "pending" })
        await expectPartial(run, "running")
      } else expect(await marker(run)).toBeUndefined()
      if (mode === "replaced-twice") {
        await replaceWhilePolling(run)
        expect(run.native.contexts).toEqual(["G1", "G2", "G2", "G3"])
        expect(run.native.permissions).toEqual(["G1"])
        await expectPaused(run, "G3")
        await expectPartial(run, "running")
        return
      }
      run.native.loseContext = mode === "fresh-loss"
      await driveConversationJobs(instance, state.storage, ["turn:observe"])
      expect(run.native.contexts).toEqual(["G1", "G2", "G2"])
      expect(run.native.permissions).toEqual(recheck ? ["G1"] : ["G1", "G2"])
      if (mode === "fresh-loss") {
        await expectClosed(run, "G2")
        await expectPartial(run, "failed")
      } else {
        await expectRunning(run, "G2")
        expect(await marker(run)).toBeUndefined()
        expectObservation(run)
        if (recheck) await expectPartial(run, "running")
      }
    })
  })
})
