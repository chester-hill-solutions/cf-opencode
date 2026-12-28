import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { expediteObservation, isObservationPoll, repairLeaseWakes } from "../scripts/standalone-session-recovery"
import { standaloneSettingsHandle, toRequest } from "../scripts/standalone-settings-authority"
import { makeClient } from "../src/opencode"
import { ConversationStore } from "../src/state"
import { usageLogResponse } from "../test/helpers/usage-log"
import { input, sessionMessages } from "./fixtures/fetch-session"

const sessionID = "ses_events"
const scope = "tenant:acme:agent:events"
const conversationID = scope + ":chan:original"
const pending = async () => false
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function runtime(pollReason: () => Promise<string | undefined>) {
  const prompts: string[] = []
  const reads: number[] = []
  const reasons: (string | undefined)[] = []
  const streams: { signal: AbortSignal; send(event: object): void; close(): void }[] = []
  const client = makeClient(async (url, init) => {
    const request = toRequest(url, init)
    const path = new URL(request.url).pathname
    if (path === "/api/event") {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (event: object) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
          const close = () => controller.close()
          streams.push({ signal: request.signal, send, close })
          send({ type: "server.connected" })
          request.signal.addEventListener("abort", () => { if (controller.desiredSize) close() }, { once: true })
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    }
    if (path.endsWith("/permission")) return Response.json({ data: [] })
    const messages = sessionMessages("acme", prompts[0] ?? "missing")
    if (path.endsWith("/log")) return usageLogResponse(url, sessionID, messages)
    if (!path.endsWith("/context")) throw Error("Unexpected SDK read")
    reads.push(performance.now())
    reasons.push(await pollReason())
    return Response.json({ data: messages })
  })
  function stream() {
    const active = streams.at(-1)
    if (!active) throw Error("Missing SDK subscription")
    return active
  }
  function terminal(type = "session.execution.succeeded", id = sessionID, created = Date.now()) {
    stream().send({ type, created, data: { sessionID: id }, durable: { aggregateID: id, seq: 2, version: 1 } })
  }
  return { prompts, reads, reasons, streams, stream, client, terminal }
}

async function setup(directory: string, mode: "events" | "early" | "poll") {
  await provisionStandaloneConversationStorage(directory)
  const ledger = await openStandaloneConversationStorage(directory, scope)
  const actor = await openStandaloneConversationStorage(directory, conversationID)
  const store = new ConversationStore(actor.storage)
  const storage = { ...actor.storage, transaction: actor.transaction }
  const jobs = standaloneSessionJobs(storage)
  await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
  async function observation() {
    const poll = (await jobs.pending()).find(job => job.kind === "turn:observe")
    if (!poll) throw Error("Missing observation")
    return poll
  }
  const sdk = runtime(async () => (await observation()).payload.reason)
  if (mode === "poll") Reflect.deleteProperty(sdk.client, "event")
  const replies: string[] = []
  const open = () => openStandaloneSessionAdmission({
    conversationID, stateDirectory: directory, workspaceDirectory: directory, settings: standaloneSettingsHandle(ledger),
    observation: { client: () => sdk.client, verifyWorkspace: async () => true },
    recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
      workspacePending: pending, upgradePending: pending, providerRepairPending: pending },
    delivery: {
      async event(event) {
        await actor.transaction(tx => new ConversationStore(tx).appendEvent(event))
        if (event.type === "assistant") replies.push(event.text)
      },
      async count() {}, waitUntil(work) { void work.catch(() => {}) },
    },
    async beforeDispatch() {},
    openCode: {
      createSession: async () => ({ id: sessionID }), getSession: async id => ({ id }), context: async () => [],
      async prompt(_id, _text, { id }) {
        sdk.prompts.push(id)
        if (mode === "early") { sdk.terminal(); await tick() }
      },
    },
  })
  let host = await open()
  await host.startup
  async function settled() {
    const deadline = performance.now() + 5_000
    while ((await store.get()).phase !== "idle" && performance.now() < deadline) await Bun.sleep(10)
    await host.suspendWakes()
    expect((await store.get()).phase).toBe("idle")
    expect(await jobs.pending()).toEqual([])
    expect(await host.replay(input).then(res => res.json())).toMatchObject({ replayed: true, turn: { state: "completed" } })
    expect(sdk.prompts).toHaveLength(1)
    expect(sdk.reads).toHaveLength(1)
    expect(replies).toEqual(["acme final"])
    expect((await ledger.transaction(tx => tx.list({ prefix: "usage-source:" }))).size).toBe(1)
    expect((await ledger.transaction(tx => tx.list({ prefix: "reservation:" }))).size).toBe(0)
  }
  return {
    ...sdk, storage, jobs, store, settled, observation,
    async submit() { expect((await host.message(input)).status).toBe(200) },
    suspend: () => host.suspendWakes(), sweep: () => host.wakeOnce(),
    async restart() { await host.close(); host = await open(); await host.startup },
    async close() { await host.close(); await actor.close(); await ledger.close() },
  }
}

type Fixture = Awaited<ReturnType<typeof setup>>
async function run(mode: Parameters<typeof setup>[1], check: (fixture: Fixture) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "terminal-wake-"))
  let fixture: Fixture | undefined
  try {
    fixture = await setup(directory, mode)
    await check(fixture)
  } finally {
    await fixture?.close()
    await rm(directory, { recursive: true, force: true })
  }
}

for (const mode of ["poll", "events", "early"] as const) {
  test(`standalone terminal timing: ${mode}`, () => run(mode, async f => {
    const start = performance.now()
    await f.submit()
    if (mode === "events") {
      const before = await f.observation()
      f.terminal("session.execution.succeeded", "ses_foreign")
      f.terminal("session.step.ended")
      await tick()
      expect(await f.observation()).toEqual(before)
      expect(f.reads).toEqual([])
      f.terminal()
      f.terminal()
    }
    await f.settled()
    const elapsed = (f.reads[0] ?? Infinity) - start
    expect(f.reasons).toEqual([mode === "poll" ? "turn-started" : "execution-terminal"])
    console.info(`standalone ${mode}: submit to first context ${elapsed.toFixed(1)} ms`)
  }), 8_000)
}

test("suspend and reopen restore the original wake; a dropped stream reconnects", () => run("events", async f => {
  await f.submit()
  const before = await f.observation()
  const old = f.stream()
  await f.suspend()
  expect(old.signal.aborted).toBe(true)
  await f.restart()
  expect(await f.observation()).toEqual(before)
  expect(f.stream()).not.toBe(old)
  f.stream().close()
  await tick()
  await f.sweep()
  expect(f.streams).toHaveLength(3)
  f.terminal("session.execution.interrupted")
  await f.settled()
  expect(f.reasons).toEqual(["execution-terminal"])
}))

test("a silent event stream leaves the scheduled observation intact", () => run("events", async f => {
  await f.submit()
  const stream = f.stream()
  await f.settled()
  expect(f.reasons).toEqual(["turn-started"])
  expect(stream.signal.aborted).toBe(true)
}), 8_000)

test("only ordinary observation polls can be expedited by a terminal event", () => run("events", async f => {
  await f.submit()
  await f.suspend()
  const due = await f.observation()
  for (const reason of ["turn-started", "accepted-turn-bookkeeping-recovery", "queued-prompt-dispatched", "dispatch-reconciled"]) {
    expect(isObservationPoll({ ...due, payload: { reason } })).toBe(true)
    expect(isObservationPoll({ ...due, kind: "recovery:wake", payload: { reason } })).toBe(false)
  }
  for (const reason of ["", "turn-retry", "execution-terminal", "dispatch-outcome-unknown", "turn-started\0", "x".repeat(500)]) {
    expect(isObservationPoll({ ...due, payload: { reason } })).toBe(false)
  }
  expect(isObservationPoll({ ...due, payload: {} })).toBe(false)
}))

test("lease repair restores a missing owner wake without reviving unresolved or closed work", () => run("events", async f => {
  await f.submit()
  await f.suspend()
  const due = await f.observation()
  const state = await f.store.get()
  const hold = state.budgetReservation
  if (!hold || !state.turnID) throw Error("missing dispatched turn")
  const repair = (snapshot: typeof state) => f.storage.transaction(tx => repairLeaseWakes(tx, snapshot))
  await repair(state)
  expect(await f.observation()).toEqual(due)
  expect(await f.jobs.acknowledge(due.kind, due.token)).toBe(true)
  const remaining = await f.jobs.pending()
  expect(remaining.some(job => job.kind === "turn:observe")).toBe(false)
  for (const invalid of [
    { ...state, phase: "admitting" as const }, { ...state, sessionID: "" },
    { ...state, budgetReservation: { ...hold, dispatched: false } },
    { ...state, budgetReservation: { ...hold, reservationID: "" } },
    { ...state, budgetReservation: { ...hold, date: "" } },
    { ...state, settlementError: "interrupted" },
    { ...state, closedTurn: { at: 1, reason: "quota_stopped" as const } },
  ]) {
    await repair(invalid)
    expect(await f.jobs.pending()).toEqual(remaining)
  }
  await repair({ ...state, phase: "settling" })
  const restored = await f.observation()
  expect(restored.payload).toMatchObject({ sessionID, reservationID: hold.reservationID, reservationDate: hold.date })
  expect(restored.token).not.toBe(due.token)
  expect(isObservationPoll(restored)).toBe(false)
}))

test("a persisted retry blocks a terminal hint even when the wake still says turn-started", () => run("events", async f => {
  await f.submit()
  await f.suspend()
  const due = await f.observation()
  expect(isObservationPoll(due)).toBe(true)
  const { turnID } = await f.store.get()
  if (!turnID) throw Error("Missing turn")
  const hint = () => expediteObservation(f.storage, due, Date.now(), new AbortController().signal)
  await f.store.patch({ turnRetry: {
    turnID, attempts: 1, afterMessageID: "msg_failed", nextAttemptAt: due.time + 1, reason: "transient",
  } })
  expect(await hint()).toBe(false)
  expect(await f.observation()).toEqual(due)
  await f.store.patch({ turnRetry: undefined })
  expect(await hint()).toBe(true)
  expect((await f.observation()).payload.reason).toBe("execution-terminal")
}))

test("a failed execution notification cannot replace a retry or a different reservation", () => run("events", async f => {
  await f.submit()
  const { payload, time } = await f.observation()
  await f.jobs.observe(time, { ...payload, reason: "turn-retry" })
  const retry = await f.observation()
  f.terminal("session.execution.failed")
  await tick()
  await f.suspend()
  expect(await f.observation()).toEqual(retry)
  await f.jobs.observe(time, { ...payload, reservationID: "another" })
  const foreign = await f.observation()
  expect(await expediteObservation(f.storage, foreign, Date.now(), new AbortController().signal)).toBe(false)
  expect(await f.observation()).toEqual(foreign)
  expect(f.reads).toEqual([])
}))

test("stale token, old event, cancellation and sealed jobs cannot advance the poll", () => run("events", async f => {
  await f.submit()
  const original = await f.observation()
  const signal = new AbortController().signal
  const now = Date.now()
  await f.jobs.observe(original.time, original.payload)
  const current = await f.observation()
  expect(await expediteObservation(f.storage, original, now, signal)).toBe(false)
  expect(await expediteObservation(f.storage, current, 1, signal)).toBe(false)
  expect(await expediteObservation(f.storage, current, now, AbortSignal.abort())).toBe(false)
  const { turnID } = await f.store.get()
  if (!turnID) throw Error("Missing turn")
  await f.store.transitionTurn(turnID, { cancellation: { requested: true, observedStop: false, settled: false } })
  expect(await expediteObservation(f.storage, current, now, signal)).toBe(false)
  await f.storage.put("lifecycleJobsSealed", true)
  f.terminal("session.execution.failed")
  await tick()
  expect(f.reads).toEqual([])
  expect(await expediteObservation(f.storage, current, now, signal)).toBe(false)
  expect(await f.observation()).toEqual(current)
}))
