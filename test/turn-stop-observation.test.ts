import { describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationTurnExecution } from "../src/conversation/turn-execution"
import { ConversationUsage } from "../src/conversation/usage"
import { makeClient } from "../src/opencode"
import { defaultSettings } from "../src/settings"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { runtimeCache } from "./helpers/runtime-cache"

const sessionID = "ses_stop"
const reservationID = "hold_stop"
const cancellation = { requested: true, observedStop: false, settled: false }

function executionRow(seq: number, type: string, data = {}) {
  return {
    id: `evt_${seq}`,
    created: Date.now(),
    type,
    durable: { aggregateID: sessionID, seq, version: 1 },
    data: { sessionID, ...data },
  }
}

const started = () => executionRow(1, "session.execution.started")
const succeeded = () => executionRow(3, "session.execution.succeeded")
const interrupted = (reason = "user") => executionRow(3, "session.execution.interrupted", { reason })
const step = () => executionRow(2, "session.step.ended", {
  assistantMessageID: "a1",
  finish: "stop",
  cost: 0.1,
  tokens: { input: 12, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
})

async function setup(runtime: DurableObjectState, executionBaseline = 0, existingTurnID?: string) {
  const store = new ConversationStore(runtime.storage)
  const turnID = existingTurnID ?? await seedRunningTurn(store, executionBaseline)

  let messages: object[] = [{ id: "u1", type: "user" }]
  let rows: ReturnType<typeof executionRow>[] = [started(), step(), interrupted()]
  let beforeLog = async () => {}
  let syncLog = true
  let releaseAllowed = false
  const client = makeClient(async (request) => {
    const url = new URL(request instanceof Request ? request.url : String(request))
    if (url.pathname.endsWith("/context")) return Response.json({ data: messages })
    if (url.pathname.endsWith("/permission")) return Response.json({ data: [] })
    if (!url.pathname.endsWith("/log")) throw new Error("unexpected runtime request")
    await beforeLog()
    const after = Number(url.searchParams.get("after") ?? 0)
    const log: object[] = rows.filter((row) => row.durable.seq > after)
    if (syncLog) log.push({ type: "log.synced", aggregateID: sessionID, seq: rows.at(-1)?.durable.seq })
    const body = log.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("")
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  })
  const usage = new ConversationUsage({
    conversationID: runtime.id.toString(),
    store,
    settings: {
      fetch: async (request) => String(request).includes("/cutover")
        ? Response.json({
            conversationID: runtime.id.toString(), snapshotID: "a".repeat(64),
            rows: [], legacyRows: [], holds: [], blockers: [],
          })
        : Response.json({ ok: true }),
    },
    withClient: async (task) => task(client),
  })
  const pump = new ConversationTurnExecution({
    conversationID: runtime.id.toString(), storage: runtime.storage, store, usage,
    checkpoints: { capture: async () => true }, controlPlane: { pendingForms: async () => [] },
    runtime: { openStream: async () => new Response(null), withClient: async (task) => task(client) },
    guards: { recovering: () => false, hasPendingUpgrade: async () => false },
    delivery: {
      event: async () => {}, toSlack: async () => {}, slack: async () => ({}),
      count: async () => {}, slackBotToken: () => undefined,
    },
    conversationKey: () => "stop:observation", jobs: { schedule: async () => {} },
    settings: async () => defaultSettings({}), waitUntil: () => {}, telemetry: () => {},
    releaseBudgetReservation: async (reservation) => releaseAllowed && reservation.date !== undefined
      && store.clearBudgetReservation(reservation.reservationID, reservation.date),
  })
  return {
    store,
    turnID,
    turn: () => store.getTurn(turnID),
    pump: () => pump.pumpOnce(),
    refresh: () => usage.refresh(sessionID),
    setRows: (next: typeof rows) => { rows = next },
    beforeLog: (callback: typeof beforeLog) => { beforeLog = callback },
    omitSync: () => { syncLog = false },
    makeSettling: () => {
      messages = [...messages, {
        id: "a1", type: "assistant", finish: "stop", cost: 0.1,
        time: { created: Date.now(), completed: Date.now() },
      }]
    },
    allowRelease: () => { releaseAllowed = true },
  }
}

async function seedRunningTurn(store: ConversationStore, executionBaseline: number) {
  const turn = newTurn({ delivery: "queue", digest: "stop", state: "running" })
  await store.beginTurn({ ...turn, sessionID, reservationID, executionBaseline, cancellation }, { active: true })
  await store.patch({
    phase: "running",
    sessionID,
    runStartedAt: Date.now(),
    budgetReservation: { reservationID, date: new Date().toISOString().slice(0, 10), dispatched: true },
  })
  return turn.id
}

describe("durable turn stop observation", () => {
  it("confirms a user interruption before billing settles, then closes as cancelled after release", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("stop:usage-held"), async (_instance, runtime) => {
      const stop = await setup(runtime)
      expect(await stop.pump()).toBe(false)
      expect(await stop.turn()).toMatchObject({
        state: "running", cancellation: { requested: true, observedStop: true, settled: false },
      })
      expect((await stop.store.get()).budgetReservation?.reservationID).toBe(reservationID)

      stop.makeSettling()
      await stop.pump()
      expect((await stop.store.get()).settlementError).toContain("release was not acknowledged")
      expect((await stop.turn())?.cancellation?.settled).toBe(false)

      stop.allowRelease()
      await stop.pump()
      expect(await stop.turn()).toMatchObject({
        state: "cancelled", cancellation: { requested: true, observedStop: true, settled: true },
      })
      expect((await stop.store.get()).budgetReservation).toBeUndefined()
    })
  })

  it("preserves natural completion when it wins the stop race", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("stop:natural-completion"), async (_instance, runtime) => {
      const stop = await setup(runtime)
      stop.setRows([started(), step(), succeeded()])
      stop.makeSettling()
      stop.allowRelease()
      await stop.pump()
      expect(await stop.turn()).toMatchObject({
        state: "completed", cancellation: { requested: true, observedStop: false, settled: true },
      })
    })
  })

  it.each([
    { name: "started at the previous cursor", baseline: 1, rows: [started(), interrupted()] },
    { name: "followed by a newer start", baseline: 0, rows: [started(), interrupted(), executionRow(4, "session.execution.started")] },
    { name: "stopped on shutdown", baseline: 0, rows: [started(), interrupted("shutdown")] },
  ])("leaves stop unconfirmed for an execution $name", async ({ name, baseline, rows }) => {
    await runInDurableObject(env.CONVERSATION.getByName(`stop:${name}`), async (_instance, runtime) => {
      const stop = await setup(runtime, baseline)
      stop.setRows(rows)
      await stop.pump()
      expect((await stop.turn())?.cancellation).toMatchObject(cancellation)
    })
  })

  it("leaves stop unconfirmed when durable log replay has no sync marker", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("stop:unsynced"), async (_instance, runtime) => {
      const stop = await setup(runtime)
      stop.omitSync()
      await stop.pump()
      expect((await stop.turn())?.cancellation).toMatchObject(cancellation)
    })
  })

  it("rechecks ownership after the runtime read yields", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("stop:changed-owner"), async (_instance, runtime) => {
      const stop = await setup(runtime)
      const successor = newTurn({ delivery: "queue", digest: "next", state: "running" })
      stop.beforeLog(async () => {
        await stop.store.beginTurn({ ...successor, sessionID }, { active: true })
      })
      await stop.pump()
      expect((await stop.turn())?.cancellation).toMatchObject(cancellation)
      expect((await stop.store.getTurn(successor.id))?.cancellation).toBeUndefined()
    })
  })
})

const workKey = "progress:repository-restart"
const workURL = `https://harness.test/api/conversations/${workKey}`
const workAuth = { authorization: "Bearer test-token", "content-type": "application/json" }

function workRequest(path: string, method = "GET", body?: unknown) {
  return SELF.fetch(workURL + path, { method, headers: workAuth, body: body === undefined ? undefined : JSON.stringify(body) })
}

async function workSnapshot() {
  const response = await workRequest("/turns")
  expect(response.status).toBe(200)
  return response.json<import("../src/conversation/turn-list").ConversationTurnList>()
}

async function seedBoundWork(runtime: DurableObjectState) {
  const store = new ConversationStore(runtime.storage)
  const selected = await store.selectWorkspaceRepository({ repository: "https://github.com/chester-hill-solutions/cf-opencode",
    baseBranch: "main", workingBranch: "codex/progress-qualification" }, crypto.randomUUID())
  if (selected.kind !== "selected" || !selected.binding) throw new Error("workspace selection unavailable")
  await store.acknowledgeWorkspaceRepository({ ...selected.binding, status: "bound", baseCommit: "b6e7d785cb4e0153895ec401cbf374220b5ec1ea" })
  const active = await setup(runtime)
  await store.transitionTurn(active.turnID, { cancellation: undefined })
  const providerStep = step()
  active.setRows([started(), providerStep])
  await active.refresh()
  return { turnID: active.turnID, stepAt: providerStep.created }
}

it("retains exact progress through a controller reset, targeted stop and same-conversation follow-up", async () => {
  const stub = () => env.CONVERSATION.getByName(workKey)
  const { turnID, stepAt } = await runInDurableObject(stub(), async (_instance, runtime) => seedBoundWork(runtime))
  const progress = { turnID, kind: "step_observed", observedAt: stepAt }
  expect((await workSnapshot()).lastProgress).toEqual(progress)

  let aborted = false
  try {
    await runInDurableObject(stub(), (_instance, runtime) => runtime.abort())
  } catch (cause) {
    aborted = /abort\(\)/i.test(String(cause))
  }
  expect(aborted).toBe(true)
  expect(await workSnapshot()).toMatchObject({ sessionID, activeTurnID: turnID, lastProgress: progress })

  await runInDurableObject(stub(), async (instance) => {
    instance.transport = () => ({ fetch: async () => Response.json({ data: {} }) })
    runtimeCache(instance).markVerified(instance.transport(4000), "reopened-generation", true)
  })
  expect((await workRequest(`/turns/${turnID}/cancel`, "POST", {})).status).toBe(202)
  expect((await workSnapshot()).lastProgress).toMatchObject({ turnID, kind: "stop_requested", observedAt: expect.any(Number) })

  await runInDurableObject(stub(), async (_instance, runtime) => {
    const active = await setup(runtime, 0, turnID)
    await active.pump()
    expect(await active.turn()).toMatchObject({ cancellation: { observedStop: true, settled: false } })
  })
  expect((await workSnapshot()).lastProgress).toMatchObject({ turnID, kind: "stop_confirmed", observedAt: expect.any(Number) })
  const followUp = await workRequest("/messages", "POST", { text: "Continue in this checkout", idempotencyKey: "after-stop" })
  expect(followUp.status).toBe(202)
  const { turn: queued } = await followUp.json<{ turn: { id: string } }>()
  expect(queued.id).not.toBe(turnID)

  await runInDurableObject(stub(), async (_instance, runtime) => {
    const active = await setup(runtime, 0, turnID)
    active.makeSettling()
    active.allowRelease()
    await active.pump()
  })
  const original = await workRequest(`/turns/${turnID}`)
  expect(await original.json()).toMatchObject({ turn: { id: turnID, state: "cancelled", progress: { kind: "stop_settled" } } })
  expect(await workSnapshot()).toMatchObject({ sessionID, turns: expect.arrayContaining([
    expect.objectContaining({ id: queued.id, state: "queued" }),
  ]) })
})
