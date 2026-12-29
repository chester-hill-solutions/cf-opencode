import { beforeEach, describe, expect, it, vi } from "vitest"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import type { ConversationAdmissions, ConversationAdmissionsOptions } from "../src/conversation/admissions"
import type { ConversationMessagePipeline, ConversationMessagePipelineOptions } from "../src/conversation/message-pipeline"
import type { ConversationSlackAdapter, ConversationSlackAdapterOptions } from "../src/conversation/slack-adapter"
import { TURN_DEADLINE_CLOCK_KEY, bindTurnDeadlineClock } from "../src/conversation/turn-deadline-clock"
import { ConversationTurnObservation } from "../src/conversation/turn-observation"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { defaultSettings, type HarnessSettings } from "../src/settings"
import { ConversationStore, type ConversationState } from "../src/state"
import { conversationKey, type AgentRef } from "../src/tenancy"
import { resolveTurnDeadline, type TurnDeadlinePreview } from "../src/turn-deadline"
import { dispatchConversationTurn, newTurn, type TurnRecord } from "../src/turns"
import { agentSettingsName } from "../src/vault"
import { expectReceiptPreview } from "./helpers/deadline-receipt"

const minute = 60_000
const admin = { enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute }
const agent: AgentRef = { tenantID: "default", agentID: "default" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))

beforeEach(async () => {
  await runInDurableObject(settings(), async (_instance, state) => state.storage.deleteAll())
})

async function configure(body: Record<string, unknown>): Promise<Response> {
  return settings().fetch("https://settings/put", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })
}

function conversation(name: string) {
  return env.CONVERSATION.getByName(conversationKey(agent, "C1:" + name))
}

function conversationAdmissions(instance: Conversation): ConversationAdmissions {
  return Reflect.get(instance, "admissions") as ConversationAdmissions
}

function admissionsOptions(instance: Conversation): ConversationAdmissionsOptions {
  return (conversationAdmissions(instance) as unknown as { options: ConversationAdmissionsOptions }).options
}

function patchQueuedAdmissions(instance: Conversation, store: ConversationStore, prompts: { count: number }) {
  const options = admissionsOptions(instance)
  options.session = {
    ensure: async () => { await store.patch({ sessionID: "ses_queued" }); return "ses_queued" },
    baseline: async () => undefined, resumeRevision: async id => id,
  }
  options.prompt = async () => { prompts.count++ }
  return options
}

async function queueHead(store: ConversationStore, automation?: { runID: string; scope: { profileID: string; bindingID: null } }) {
  const turn = newTurn({ delivery: "queue", state: "queued", digest: "queued-" + crypto.randomUUID() })
  await store.beginTurn(turn)
  await store.enqueue({
    id: "q-" + crypto.randomUUID(), enqueuedAt: 1, source: "http", attempts: 0, text: "queued",
    turnID: turn.id, nextAttemptAt: 0, ...(automation ? { automation } : {}),
  }, 10)
  return turn
}

function failSettingsGet(instance: Conversation) {
  type SettingsStub = { fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> }
  const original = Reflect.get(instance, "settingsDO") as SettingsStub
  let failures = 0
  Object.defineProperty(instance, "settingsDO", { configurable: true, value: {
    fetch(input: Request | string | URL, init?: RequestInit) {
      const url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.toString() : input)
      if (url.pathname === "/get") {
        failures++
        return Promise.resolve(Response.json({ error: "settings unavailable" }, { status: 503 }))
      }
      return original.fetch(input, init)
    },
  } })
  return () => failures
}

async function deadlineReceipts(instance: Conversation, storage: DurableObjectStorage, tracked = true) {
  const now = Date.now()
  const hold = { reservationID: "hold-a", date: new Date(now).toISOString().slice(0, 10), dispatched: true }
  const prior = { ...newTurn({ delivery: "queue", state: "completed", digest: "prior" }), finishedAt: now }
  const active = { ...newTurn({ delivery: "queue", state: "running", digest: "active" }),
    startedAt: now, reservationID: hold.reservationID }
  const queued = newTurn({ delivery: "queue", state: "queued", digest: "waiting", queueID: "next" })
  const state: ConversationState = {
    phase: "running", sessionID: "ses_deadline", runStartedAt: now, budgetReservation: hold, pending: {}, seen: [],
    turns: tracked ? [prior, active, queued] : [prior, queued], turnID: tracked ? active.id : undefined,
    queue: [{ id: "next", turnID: queued.id, source: "http", text: "waiting", enqueuedAt: now, attempts: 0 }],
  }
  const transaction = storage.transaction.bind(storage)
  function save(snapshot: ConversationState, wallAfterMs: number) {
    return transaction(async tx => {
      await bindTurnDeadlineClock(tx, { ...snapshot, phase: "admitting" }, resolveTurnDeadline({ ...admin, wallAfterMs }))
      await tx.put("state", { ...snapshot, phase: "running" })
    })
  }
  await save(state, 90 * minute)
  async function turnover() {
    const completed: TurnRecord = { ...active, state: "completed", finishedAt: Date.now() }
    const next = dispatchConversationTurn({ ...state, turns: [prior, completed, queued] },
      { ...hold, reservationID: "hold-b" }, undefined, { queueID: queued.queueID })
    await save(next, 80 * minute)
  }
  async function read(id?: string) {
    const response = await instance.fetch(new Request("https://conversation/turns" + (id ? "/" + id : "")))
    expect(response.status).toBe(200)
    return response.json<{ activeTurnID?: string | null; turn?: { id: string }; deadline?: TurnDeadlinePreview }>()
  }
  return { prior, active, queued, read, turnover }
}

function wallLimit({ deadline }: { deadline?: TurnDeadlinePreview }) {
  if (deadline === undefined) return null
  expect(deadline.enforced).toBe(false)
  return deadline.wallElapsedMs + deadline.remainingWallMs
}

it("dispatches direct and queued turns without clocks after a cold reload of lowered disabled caps", async () => {
  const wide = { enabled: true, maxActiveMs: 90 * minute, maxWallMs: 120 * minute }
  const disabled = { ...wide, enabled: false, maxActiveMs: 45 * minute }
  const override = { stopAfterMs: 60 * minute }
  const initial = await configure({ streaming: false, turnDeadline: wide, turnDeadlineAgent: override })
  expect(initial.status).toBe(200)
  expect(await initial.json()).toMatchObject({ turnDeadline: wide, turnDeadlineAgent: override })
  const saved = await configure({ turnDeadline: disabled })
  expect(saved.status).toBe(200)
  const retained = { turnDeadline: disabled, turnDeadlineAgent: override }
  expect(await saved.json()).toMatchObject(retained)
  const rejected = await configure({ turnDeadline: { ...disabled, enabled: true } })
  expect(rejected.status).toBe(400)
  expect(await rejected.json()).toMatchObject({ error: "turnDeadlineAgent: stopAfterMs exceeds the admin limit in ms" })

  await evictDurableObject(settings())
  const loaded = await settings().fetch("https://settings/get")
  expect(loaded.status).toBe(200)
  expect(await loaded.json()).toMatchObject(retained)

  const direct = await runInDurableObject(conversation("cold-direct-" + crypto.randomUUID()), async (instance, { storage }) => {
    const hold = await instance.acquireBudgetReservation()
    if (hold.kind !== "granted") throw new Error("expected direct reservation")
    const turn = newTurn({ delivery: "queue", state: "accepted", digest: "cold-direct" })
    const marked = await instance.markBudgetReservationDispatched(hold.reservation, "baseline", { turn })
    const state = await new ConversationStore(storage).get()
    return { marked, dispatched: state.budgetReservation?.dispatched, clock: await storage.get(TURN_DEADLINE_CLOCK_KEY) }
  })
  const queued = await runInDurableObject(conversation("cold-queued-" + crypto.randomUUID()), async (instance, { storage }) => {
    const store = new ConversationStore(storage)
    const prompts = { count: 0 }
    patchQueuedAdmissions(instance, store, prompts)
    const turn = await queueHead(store)
    const drained = await conversationAdmissions(instance).drainQueue()
    const state = await store.get()
    return {
      drained, prompts: prompts.count, phase: state.phase, ownsTurn: state.turnID === turn.id,
      dispatched: state.budgetReservation?.dispatched, clock: await storage.get(TURN_DEADLINE_CLOCK_KEY),
    }
  })
  expect({ direct, queued }).toStrictEqual({
    direct: { marked: true, dispatched: true, clock: undefined },
    queued: { drained: true, prompts: 1, phase: "running", ownsTurn: true, dispatched: true, clock: undefined },
  })
})

describe("Worker turn deadline receipts", () => {
  it.each([true, false])("keeps the list preview off unrelated turn details (tracked=%s)", async tracked => {
    await runInDurableObject(conversation("scope-" + crypto.randomUUID()), async (instance, { storage }) => {
      const { prior, active, queued, read } = await deadlineReceipts(instance, storage, tracked)
      const before = await storage.list()
      const alarm = await storage.getAlarm()
      const list = await read()
      expect(list.activeTurnID).toBe(tracked ? active.id : null)
      expectReceiptPreview("turns", list.activeTurnID ?? undefined, JSON.stringify(list))
      expect(wallLimit(list)).toBe(90 * minute)
      if (tracked) {
        const owner = await read(active.id)
        expect(owner.turn?.id).toBe(active.id)
        expectReceiptPreview("turns/" + active.id, active.id, JSON.stringify(owner))
        expect(wallLimit(owner)).toBe(90 * minute)
      }
      const past = await read(prior.id)
      const waiting = await read(queued.id)
      expect(past.turn).toMatchObject({ id: prior.id, state: "completed" })
      expect(waiting.turn).toMatchObject({ id: queued.id, state: "queued" })
      expect([past.deadline, waiting.deadline]).toEqual([undefined, undefined])
      expect(await storage.list()).toEqual(before)
      expect(await storage.getAlarm()).toBe(alarm)
    })
  })

  it("keeps the list coherent when the next turn starts after the clock read", async () => {
    await runInDurableObject(conversation("list-" + crypto.randomUUID()), async (instance, { storage }) => {
      const { active, queued, read, turnover } = await deadlineReceipts(instance, storage)
      const transaction = storage.transaction.bind(storage)
      const clockRead = vi.spyOn(storage, "transaction").mockImplementationOnce(async run => {
        const result = await transaction(run)
        await turnover()
        return result
      })
      try {
        const list = await read()
        expect(clockRead).toHaveBeenCalledOnce()
        expect([[active.id, 90 * minute], [queued.id, 80 * minute], [active.id, null], [queued.id, null]])
          .toContainEqual([list.activeTurnID, wallLimit(list)])
      } finally {
        clockRead.mockRestore()
      }
      const current = await read()
      expect(current.activeTurnID).toBe(queued.id)
      expect(wallLimit(current)).toBe(80 * minute)
    })
  })

  it("never attaches the successor deadline to the previous turn snapshot", async () => {
    await runInDurableObject(conversation("detail-" + crypto.randomUUID()), async (instance, { storage }) => {
      const { active, queued, read, turnover } = await deadlineReceipts(instance, storage)
      const store = Reflect.get(instance, "store") as ConversationStore
      const output = store.readTurnOutput.bind(store)
      const snapshot = vi.spyOn(store, "readTurnOutput").mockImplementationOnce(async (...args) => {
        const result = await output(...args)
        await turnover()
        return result
      })
      try {
        const detail = await read(active.id)
        expect(snapshot).toHaveBeenCalledOnce()
        expect(detail.turn).toMatchObject({ id: active.id, state: "running" })
        expect([null, 90 * minute]).toContain(wallLimit(detail))
      } finally {
        snapshot.mockRestore()
      }
      const current = await read(queued.id)
      expect(current.turn?.id).toBe(queued.id)
      expect(wallLimit(current)).toBe(80 * minute)
    })
  })
})

describe("turn deadline policy production wiring", () => {
  it("validates persisted policy and agent bounds through the existing settings routes", async () => {
    expect((await configure({ streaming: false, turnDeadline: admin })).status).toBe(200)
    const preferences = await (await settings().fetch("https://settings/preferences")).json() as Record<string, unknown>
    expect(preferences).not.toHaveProperty("turnDeadlineAgent")
    const update = await settings().fetch("https://settings/preferences", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceRepo: preferences.workspaceRepo, workspaceBranch: preferences.workspaceBranch,
        model: preferences.model, pollSeconds: preferences.pollSeconds, streaming: false,
        expectedVersion: preferences.version, turnDeadlineAgent: { stopAfterMs: 35 * minute, warnAfterMs: 10 * minute },
      }),
    })
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({ turnDeadlineAgent: { stopAfterMs: 35 * minute, warnAfterMs: 10 * minute } })
    const stored = await (await settings().fetch("https://settings/get")).json() as HarnessSettings
    expect(resolveTurnDeadline(stored.turnDeadline, stored.turnDeadlineAgent)).toEqual({
      warnAfterMs: 10 * minute, steerAfterMs: 30 * minute, stopAfterMs: 35 * minute, wallAfterMs: 90 * minute,
    })

    const overCap = await settings().fetch("https://settings/preferences", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceRepo: preferences.workspaceRepo, workspaceBranch: preferences.workspaceBranch,
        model: preferences.model, pollSeconds: preferences.pollSeconds, streaming: false,
        expectedVersion: (await (await settings().fetch("https://settings/get")).json<HarnessSettings>()).version,
        turnDeadlineAgent: { stopAfterMs: 61 * minute },
      }),
    })
    expect(overCap.status).toBe(400)
    expect(await overCap.json()).toMatchObject({ field: "turnDeadlineAgent" })
    const beforeClear = await (await settings().fetch("https://settings/get")).json<HarnessSettings>()
    const cleared = await settings().fetch("https://settings/preferences", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceRepo: preferences.workspaceRepo, workspaceBranch: preferences.workspaceBranch,
        model: preferences.model, pollSeconds: preferences.pollSeconds, streaming: false,
        expectedVersion: beforeClear.version, turnDeadlineAgent: null,
      }),
    })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).not.toHaveProperty("turnDeadlineAgent")
    expect(await (await settings().fetch("https://settings/get")).json<HarnessSettings>()).not.toHaveProperty("turnDeadlineAgent")
    expect(await (await settings().fetch("https://settings/preferences")).json()).not.toHaveProperty("turnDeadlineAgent")
    for (const invalid of [
      { turnDeadline: { ...admin, spendLimitUSD: 1 } },
      { turnDeadline: { ...admin, extensionMs: 15 * minute } },
      { turnDeadline: { enabled: true, maxActiveMs: 35 * minute, maxWallMs: 90 * minute } },
      { turnDeadline: { enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute, warnAfterMs: 30 * minute } },
    ]) {
      expect((await configure(invalid)).status).toBe(400)
    }
    expect(await (await settings().fetch("https://settings/put", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ turnDeadline: { enabled: false } }),
    })).status).toBe(200)
    const disabled = await (await settings().fetch("https://settings/preferences")).json() as Record<string, unknown>
    const rejected = await settings().fetch("https://settings/preferences", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceRepo: disabled.workspaceRepo, workspaceBranch: disabled.workspaceBranch,
        model: disabled.model, pollSeconds: disabled.pollSeconds, streaming: false,
        expectedVersion: disabled.version, turnDeadlineAgent: { stopAfterMs: 35 * minute },
      }),
    })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ field: "turnDeadlineAgent" })
  })

  it("fails closed when stored administrator limits are incomplete", async () => {
    const base = await (await settings().fetch("https://settings/get")).json<HarnessSettings>()
    await runInDurableObject(settings(), async (_instance, state) => {
      await state.storage.put("settings", { ...base, turnDeadline: { enabled: true, maxActiveMs: 60 * minute } })
    })
    const preferences = await (await settings().fetch("https://settings/preferences")).json() as Record<string, unknown>
    const rejected = await settings().fetch("https://settings/preferences", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceRepo: preferences.workspaceRepo, workspaceBranch: preferences.workspaceBranch,
        model: preferences.model, pollSeconds: preferences.pollSeconds, streaming: preferences.streaming,
        expectedVersion: preferences.version, turnDeadlineAgent: { stopAfterMs: 61 * minute },
      }),
    })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ field: "turnDeadlineAgent" })
  })

  it("binds the frozen policy on direct dispatch, freezes status, and clears on opt-out", async () => {
    expect((await configure({
      streaming: false, turnDeadline: admin,
      turnDeadlineAgent: { warnAfterMs: 10 * minute, stopAfterMs: 35 * minute },
    })).status).toBe(200)
    const first = conversation("direct-enabled-" + crypto.randomUUID())
    const bound = await runInDurableObject(first, async (instance, runtime) => {
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation: " + JSON.stringify(acquired))
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "direct-deadline" })
      const marked = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn })
      const store = new ConversationStore(runtime.storage)
      await store.patch({ phase: "running" })
      const state = await store.get()
      const status = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        turnObservation: Record<string, unknown>
      }
      return { marked, state, status, clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY) }
    })
    expect(bound.marked).toBe(true)
    expect(bound.clock).toMatchObject({
      schemaVersion: 1, turnID: bound.state.turnID, reservationID: bound.state.budgetReservation?.reservationID,
      runStartedAt: bound.state.runStartedAt, version: 0,
      policy: { warnAfterMs: 10 * minute, steerAfterMs: 30 * minute, stopAfterMs: 35 * minute, wallAfterMs: 90 * minute },
    })
    expect(bound.status.turnObservation).toMatchObject({
      policy: "observe_and_alert", thresholdMs: TURN_TIMEOUT_MS, executionDeadlineEnforced: false,
      deadlinePreview: { enforced: false, due: null, stopReason: null, remainingActiveMs: expect.any(Number) },
    })
    for (const hidden of [
      "turnDeadlineClock", "warnAfterMs", "steerAfterMs", "stopAfterMs", "wallAfterMs",
      "completedWaitMs", "previousNowMs", "openQuestions", "openApprovals", "extensionMs",
    ]) {
      expect(JSON.stringify(bound.status)).not.toContain(hidden)
    }

    expect((await configure({ turnDeadline: { enabled: false } })).status).toBe(200)
    const frozen = await runInDurableObject(first, async (instance, runtime) => {
      const status = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        turnObservation: { deadlinePreview?: { due: string | null; remainingActiveMs: number } }
      }
      return { status, clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY) }
    })
    expect(frozen.clock).toEqual(bound.clock)
    expect(frozen.status.turnObservation.deadlinePreview).toMatchObject({ due: null })
    expect(frozen.status.turnObservation.deadlinePreview?.remainingActiveMs).toBeGreaterThan(30 * minute)

    const second = conversation("direct-disabled-" + crypto.randomUUID())
    const legacy = await runInDurableObject(second, async (instance, runtime) => {
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation: " + JSON.stringify(acquired))
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "direct-disabled" })
      const marked = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn })
      await new ConversationStore(runtime.storage).patch({ phase: "running" })
      const status = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        turnObservation: Record<string, unknown>
      }
      return { marked, status, clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY) }
    })
    expect(legacy.marked).toBe(true)
    expect(legacy.clock).toBeUndefined()
    expect(legacy.status.turnObservation).not.toHaveProperty("deadlinePreview")
    expect(Object.keys(legacy.status.turnObservation).sort()).toEqual([
      "elapsedMs", "executionDeadlineEnforced", "overdue", "policy", "runStartedAt",
      "settlement", "thresholdMs", "timeoutObserved", "timeoutObservedAt",
    ])
    expect(legacy.status.turnObservation).toMatchObject({
      policy: "observe_and_alert", thresholdMs: TURN_TIMEOUT_MS, executionDeadlineEnforced: false,
    })
  })

  it("binds real Conversation queued admission paths and refuses malformed stored policy", async () => {
    expect((await configure({ streaming: false, turnDeadline: admin, turnDeadlineAgent: { stopAfterMs: 35 * minute } })).status).toBe(200)
    const firstStub = conversation("queued-real-" + crypto.randomUUID())
    const queued = await runInDurableObject(firstStub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const prompts = { count: 0 }
      const options = patchQueuedAdmissions(instance, store, prompts)
      const adapter = await options.settings()
      const turn = await queueHead(store)
      const drained = await conversationAdmissions(instance).drainQueue()
      return {
        adapter, drained, prompts: prompts.count, turnID: turn.id, state: await store.get(),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(queued.adapter).toMatchObject({
      streaming: false, turnDeadline: admin, turnDeadlineAgent: { stopAfterMs: 35 * minute },
    })
    expect(queued.drained).toBe(true)
    expect(queued.prompts).toBe(1)
    expect(queued.state).toMatchObject({ phase: "running", turnID: queued.turnID })
    expect(queued.clock).toMatchObject({
      turnID: queued.turnID,
      policy: { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: 35 * minute, wallAfterMs: 90 * minute },
    })

    const base = await (await settings().fetch("https://settings/get")).json<HarnessSettings>()
    await runInDurableObject(settings(), async (_instance, state) => {
      await state.storage.put("settings", { ...base, streaming: false, turnDeadline: { ...admin, spendLimitUSD: 1 } })
    })
    const malformedStub = conversation("queued-malformed-" + crypto.randomUUID())
    const refused = await runInDurableObject(malformedStub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const prompts = { count: 0 }
      patchQueuedAdmissions(instance, store, prompts)
      await queueHead(store)
      const drained = await conversationAdmissions(instance).drainQueue()
      const state = await store.get()
      return {
        drained, prompts: prompts.count, state,
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(refused.drained).toBe(false)
    expect(refused.prompts).toBe(0)
    expect(refused.clock).toBeUndefined()
    expect(refused.state).toMatchObject({
      phase: "queued", budgetReservation: { dispatched: false },
    })
    expect(refused.state.queue?.[0]?.lastError).toContain("could not persist dispatch state")

    const directStub = conversation("direct-malformed-" + crypto.randomUUID())
    const directRefused = await runInDurableObject(directStub, async (instance, runtime) => {
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation: " + JSON.stringify(acquired))
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "malformed-policy" })
      return {
        marked: await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn }),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(directRefused.marked).toBe(false)
    expect(directRefused.clock).toBeUndefined()
  })

  it("keeps real Conversation queued dispatch observation-only when disabled or absent", async () => {
    async function runQueued(name: string) {
      const stub = conversation(name + "-" + crypto.randomUUID())
      return runInDurableObject(stub, async (instance, runtime) => {
        const store = new ConversationStore(runtime.storage)
        const prompts = { count: 0 }
        patchQueuedAdmissions(instance, store, prompts)
        await queueHead(store)
        const drained = await conversationAdmissions(instance).drainQueue()
        const status = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
          turnObservation: Record<string, unknown>
        }
        return {
          drained, prompts: prompts.count, status,
          state: await store.get(), clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
        }
      })
    }
    expect((await configure({ streaming: false, turnDeadline: { enabled: false } })).status).toBe(200)
    const disabled = await runQueued("queued-disabled")
    expect(disabled.drained).toBe(true)
    expect(disabled.prompts).toBe(1)
    expect(disabled.clock).toBeUndefined()
    expect(disabled.state.phase).toBe("running")
    expect(disabled.status.turnObservation).not.toHaveProperty("deadlinePreview")
    expect(Object.keys(disabled.status.turnObservation).sort()).toEqual([
      "elapsedMs", "executionDeadlineEnforced", "overdue", "policy", "runStartedAt",
      "settlement", "thresholdMs", "timeoutObserved", "timeoutObservedAt",
    ])

    await runInDurableObject(settings(), async (_instance, state) => state.storage.deleteAll())
    expect((await configure({ streaming: false })).status).toBe(200)
    const absent = await runQueued("queued-absent")
    expect(absent.drained).toBe(true)
    expect(absent.prompts).toBe(1)
    expect(absent.clock).toBeUndefined()
    expect(absent.status.turnObservation).not.toHaveProperty("deadlinePreview")
    expect(absent.status.turnObservation).toMatchObject({ policy: "observe_and_alert", executionDeadlineEnforced: false })
  })

  it("binds through direct HTTP, Slack and queued automation dispatch paths", async () => {
    expect((await configure({
      streaming: false, turnDeadline: admin, turnDeadlineAgent: { stopAfterMs: 35 * minute },
    })).status).toBe(200)
    const expectedClock = {
      policy: { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: 35 * minute, wallAfterMs: 90 * minute },
    }

    const httpStub = conversation("direct-http-" + crypto.randomUUID())
    const http = await runInDurableObject(httpStub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const pipeline = Reflect.get(instance, "messagePipeline") as ConversationMessagePipeline
      const options = (pipeline as unknown as { options: ConversationMessagePipelineOptions }).options
      let prompts = 0
      options.sessions = {
        ensure: async () => { await store.patch({ sessionID: "ses_http" }); return "ses_http" },
        baseline: async () => undefined,
      }
      options.prompt = async () => { prompts++ }
      const response = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "hello" }),
      }))
      return {
        status: response.status, prompts, state: await store.get(),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(http.status).toBe(200)
    expect(http.prompts).toBe(1)
    expect(http.state).toMatchObject({ phase: "running" })
    expect(http.clock).toMatchObject({ turnID: http.state.turnID, ...expectedClock })

    const slackStub = conversation("direct-slack-" + crypto.randomUUID())
    const slack = await runInDurableObject(slackStub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const adapter = Reflect.get(instance, "slackAdapter") as ConversationSlackAdapter
      const options = (adapter as unknown as { options: ConversationSlackAdapterOptions }).options
      let prompts = 0
      options.sessions = {
        ensure: async () => { await store.patch({ sessionID: "ses_slack" }); return "ses_slack" },
        baseline: async () => undefined,
      }
      options.withClient = (async <T,>(fn: (client: never) => Promise<T>) =>
        fn({ session: { prompt: async () => { prompts++ } } } as never)) as ConversationSlackAdapterOptions["withClient"]
      delete options.workspaceCommands
      options.env = () => ({ SLACK_BOT_USER_ID: "UBOT" }) as never
      const response = await adapter.onEvent({
        event: { type: "message", channel: "D1", channel_type: "im", ts: "1.0", text: "hello", user: "U1" },
      })
      return {
        status: response.status, body: await response.json(), prompts, state: await store.get(),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(slack.status).toBe(200)
    expect(slack.body).toMatchObject({ ok: true, sessionID: "ses_slack" })
    expect(slack.prompts).toBe(1)
    expect(slack.state).toMatchObject({ phase: "running" })
    expect(slack.clock).toMatchObject({ turnID: slack.state.turnID, ...expectedClock })

    const automationStub = conversation("queued-automation-" + crypto.randomUUID())
    const automation = await runInDurableObject(automationStub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const prompts = { count: 0 }
      const options = patchQueuedAdmissions(instance, store, prompts)
      options.automation = { verify: async () => null, scopeMatches: async () => true, blockOwned: async () => {} }
      const turn = await queueHead(store, {
        runID: "run-" + crypto.randomUUID(), scope: { profileID: "profile-a", bindingID: null },
      })
      const drained = await conversationAdmissions(instance).drainQueue()
      return {
        drained, prompts: prompts.count, turnID: turn.id, state: await store.get(),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(automation.drained).toBe(true)
    expect(automation.prompts).toBe(1)
    expect(automation.state).toMatchObject({ phase: "running", turnID: automation.turnID })
    expect(automation.clock).toMatchObject({ turnID: automation.turnID, ...expectedClock })
  })

  it("clears a prior clock when a re-dispatch explicitly opts out", async () => {
    expect((await configure({ streaming: false, turnDeadline: admin })).status).toBe(200)
    const stub = conversation("redispatch-optout-" + crypto.randomUUID())
    const first = await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation")
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "optout-first" })
      const marked = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn })
      const clock = await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY)
      const released = await instance.releaseBudgetReservation(acquired.reservation)
      await store.patch({ phase: "idle" })
      return { marked, clock, released, hold: (await store.get()).budgetReservation }
    })
    expect(first).toMatchObject({ marked: true, released: true })
    expect(first.clock).toBeDefined()
    expect(first.hold).toBeUndefined()

    expect((await configure({ turnDeadline: { enabled: false } })).status).toBe(200)
    const second = await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation")
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "optout-second" })
      const marked = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn })
      return {
        marked, clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
        state: await store.get(),
      }
    })
    expect(second.marked).toBe(true)
    expect(second.clock).toBeUndefined()
    expect(second.state).toMatchObject({ phase: "admitting", budgetReservation: { dispatched: true } })
  })

  it("refuses direct and queued dispatch when the Settings read fails instead of downgrading", async () => {
    expect((await configure({ streaming: false, turnDeadline: admin })).status).toBe(200)
    const directStub = conversation("settings-failure-direct-" + crypto.randomUUID())
    const direct = await runInDurableObject(directStub, async (instance, runtime) => {
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation")
      const failures = failSettingsGet(instance)
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "settings-failure" })
      const marked = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn })
      return {
        marked, failures: failures(), state: await new ConversationStore(runtime.storage).get(),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(direct.marked).toBe(false)
    expect(direct.failures).toBeGreaterThan(0)
    expect(direct.clock).toBeUndefined()
    expect(direct.state.budgetReservation?.dispatched).toBe(false)

    const queuedStub = conversation("settings-failure-queued-" + crypto.randomUUID())
    const queued = await runInDurableObject(queuedStub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const prompts = { count: 0 }
      patchQueuedAdmissions(instance, store, prompts)
      const failures = failSettingsGet(instance)
      await queueHead(store)
      const drained = await conversationAdmissions(instance).drainQueue()
      const state = await store.get()
      return {
        drained, prompts: prompts.count, failures: failures(), state,
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(queued.drained).toBe(false)
    expect(queued.prompts).toBe(0)
    expect(queued.failures).toBeGreaterThan(0)
    expect(queued.clock).toBeUndefined()
    expect(queued.state.queue).toHaveLength(1)
    expect(queued.state.budgetReservation?.dispatched).toBe(false)
  })

  it("does not let legacy 30-minute close pre-empt a bound policy and falls back only for malformed clocks", async () => {
    async function runObserver(name: string, mode: "bound" | "legacy" | "malformed" | "storage-error") {
      const stub = env.CONVERSATION.getByName(conversationKey(agent, "C1:" + name))
      return runInDurableObject(stub, async (instance, runtime) => {
        await runtime.storage.deleteAll()
        const store = new ConversationStore(runtime.storage)
        const runStartedAt = Date.now() - TURN_TIMEOUT_MS - 60_000
        const reservation = { reservationID: "hold-observer", date: "2026-12-19", dispatched: true }
        const turn: TurnRecord = {
          ...newTurn({ delivery: "queue", state: "running", digest: name }),
          sessionID: "ses_observer", reservationID: reservation.reservationID, startedAt: runStartedAt,
        }
        const state: ConversationState = {
          phase: "admitting", sessionID: "ses_observer", runStartedAt, turnID: turn.id,
          budgetReservation: reservation, turns: [turn], seen: [], pending: {},
        }
        if (mode === "bound" || mode === "storage-error") {
          const policy = resolveTurnDeadline({ enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute })
          if (!policy) throw new Error("missing policy")
          await runtime.storage.transaction(tx => bindTurnDeadlineClock(tx, state, policy))
        }
        if (mode === "malformed") await runtime.storage.put(TURN_DEADLINE_CLOCK_KEY, { schemaVersion: 2 })
        await store.patch({ ...state, phase: "running" })
        const paused: string[] = []
        const finished: string[] = []
        const counts: string[] = []
        const observerStorage = mode === "storage-error" ? new Proxy(runtime.storage, {
          get(target, property) {
            if (property === "transaction") return async () => { throw new Error("synthetic clock storage failure") }
            const value = Reflect.get(target, property, target)
            return typeof value === "function" ? value.bind(target) : value
          },
        }) : runtime.storage
        const observer = new ConversationTurnObservation({
          conversationID: runtime.id.toString(), storage: observerStorage, store,
          scheduler: { isCurrent: async () => true, schedule: async () => {} },
          runtimeUpgrades: { hasPending: async () => false },
          recoveryActive: () => false,
          admissions: { active: false, resumeDispatched: async () => {} },
          turnExecution: {
            isPumping: false, isStreaming: false, pumpOnce: async () => false,
            recheckContext: async () => {},
            pauseSettlement: async (message: string) => { paused.push(message) },
            finishTimedOutTurn: async (_state, _reply, failure) => { finished.push(failure.message) },
          },
          resumeDeferredStop: async () => {},
          count: async (name: string) => { counts.push(name) },
          settings: async () => defaultSettings({}),
          settleMissingSession: async () => false,
        })
        let failure: string | undefined
        try {
          await observer.run({
            epoch: 1, dueAt: Date.now(), sessionID: "ses_observer",
            reservationID: reservation.reservationID, reservationDate: reservation.date, reason: "timeout-regression",
          })
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error)
        }
        const status = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
          turnObservation: { deadlinePreview?: { due: string | null; remainingActiveMs: number } }
        }
        return {
          failure, paused, finished, counts, status,
          timeout: await runtime.storage.get("turnTimeout"),
          clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
        }
      })
    }
    const bound = await runObserver("observer-bound-" + crypto.randomUUID(), "bound")
    expect(bound.failure).toBeUndefined()
    expect(bound.timeout).toBeUndefined()
    expect(bound.paused).toEqual([])
    expect(bound.counts).toEqual([])
    expect(bound.clock).toBeDefined()
    expect(bound.status.turnObservation.deadlinePreview).toMatchObject({ enforced: false, due: "steer" })
    expect(bound.status.turnObservation.deadlinePreview?.remainingActiveMs).toBeGreaterThan(8 * minute)

    const malformed = await runObserver("observer-malformed-" + crypto.randomUUID(), "malformed")
    expect(malformed.failure).toBeUndefined()
    expect(malformed.timeout).toMatchObject({ sessionID: "ses_observer" })
    expect(malformed.paused).toHaveLength(1)
    expect(malformed.counts).toEqual(["turn.timedout"])
    expect(malformed.status.turnObservation).not.toHaveProperty("deadlinePreview")
    expect(malformed.clock).toEqual({ schemaVersion: 2 })

    const legacy = await runObserver("observer-legacy-" + crypto.randomUUID(), "legacy")
    expect(legacy.timeout).toMatchObject({ sessionID: "ses_observer" })
    expect(legacy.paused).toHaveLength(1)
    expect(legacy.paused[0]).toContain("time limit")
    expect(legacy.counts).toEqual(["turn.timedout"])
    expect(legacy.status.turnObservation).not.toHaveProperty("deadlinePreview")

    const storageError = await runObserver("observer-storage-error-" + crypto.randomUUID(), "storage-error")
    expect(storageError.failure).toContain("synthetic clock storage failure")
    expect(storageError.timeout).toBeUndefined()
    expect(storageError.paused).toEqual([])
    expect(storageError.counts).toEqual([])
    expect(storageError.clock).toBeDefined()
    expect(storageError.status.turnObservation.deadlinePreview).toMatchObject({ enforced: false })
  })
})
