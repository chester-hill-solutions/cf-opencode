import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationAdmissions } from "../src/conversation/admissions"
import { ConversationBudgetReservations } from "../src/conversation/budget-reservations"
import { TURN_DEADLINE_CLOCK_KEY, bindTurnDeadlineClock } from "../src/conversation/turn-deadline-clock"
import { ConversationTurnObservation } from "../src/conversation/turn-observation"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { defaultSettings, type HarnessSettings } from "../src/settings"
import { ConversationStore, type ConversationState } from "../src/state"
import { conversationKey, type AgentRef } from "../src/tenancy"
import { resolveTurnDeadline } from "../src/turn-deadline"
import { newTurn, type TurnRecord } from "../src/turns"
import { agentSettingsName } from "../src/vault"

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

const storageKey = <T>(storage: DurableObjectStorage, key: string) => storage.get<T>(key)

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

  it("passes validated settings through the queued admission path and refuses malformed stored policy", async () => {
    expect((await configure({ streaming: false, turnDeadline: admin, turnDeadlineAgent: { stopAfterMs: 35 * minute } })).status).toBe(200)
    const configured = await (await settings().fetch("https://settings/get")).json<HarnessSettings>()
    const stub = env.CONVERSATION.getByName(conversationKey(agent, "C1:queued-deadline-" + crypto.randomUUID()))
    const queued = await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const queuedSettings = () => env.SETTINGS.getByName(agentSettingsName(agent))
      const budgetReservations = new ConversationBudgetReservations({
        conversationID: runtime.id.toString(), storage: runtime.storage, store,
        settings: queuedSettings,
        jobs: () => ({ cancelQueuedAdmission: async () => {}, observe: async () => {} }),
        beforeDispatch: async () => {},
      })
      const scheduled: string[] = []
      let prompts = 0
      const admissions = new ConversationAdmissions({
        conversationID: runtime.id.toString(), storage: runtime.storage, store, budgetReservations,
        session: {
          ensure: async () => { await store.patch({ sessionID: "ses_queued" }); return "ses_queued" },
          baseline: async () => undefined, resumeRevision: async id => id,
        },
        verifyRevision: async () => {},
        recovery: { active: () => false, pumping: () => false, pendingUpgrade: async () => false },
        jobs: () => ({ schedule: async kind => { scheduled.push(kind) } }),
        prompt: async () => { prompts++ },
        settings: async () => configured,
        delivery: { event: async () => {}, postChunked: async () => {}, count: async () => {} },
        startStream: async () => {}, waitUntil: () => {},
      })
      const turn = newTurn({ delivery: "queue", state: "queued", digest: "queued-deadline" })
      await store.beginTurn(turn)
      await store.enqueue({ id: "q-deadline", enqueuedAt: 1, source: "http", attempts: 0, text: "queued", turnID: turn.id, nextAttemptAt: 0 }, 10)
      const drained = await admissions.drainQueue()
      return {
        drained, prompts, scheduled, turnID: turn.id, state: await store.get(),
        clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(queued.drained).toBe(true)
    expect(queued.prompts).toBe(1)
    expect(queued.state).toMatchObject({ phase: "running", turnID: queued.turnID })
    expect(queued.clock).toMatchObject({
      turnID: queued.turnID, policy: { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: 35 * minute, wallAfterMs: 90 * minute },
    })

    const malformedSettings = settings()
    const base = await (await malformedSettings.fetch("https://settings/get")).json<HarnessSettings>()
    await runInDurableObject(malformedSettings, async (_instance, state) => {
      await state.storage.put("settings", { ...base, streaming: false, turnDeadline: { ...admin, spendLimitUSD: 1 } })
    })
    const malformedStub = env.CONVERSATION.getByName(conversationKey(agent, "C1:malformed-policy-" + crypto.randomUUID()))
    const refused = await runInDurableObject(malformedStub, async (instance, runtime) => {
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error("expected granted reservation: " + JSON.stringify(acquired))
      const turn = newTurn({ delivery: "queue", state: "accepted", digest: "malformed-policy" })
      return {
        marked: await instance.markBudgetReservationDispatched(acquired.reservation, "baseline", { turn }),
        clock: await storageKey(runtime.storage, TURN_DEADLINE_CLOCK_KEY),
      }
    })
    expect(refused.marked).toBe(false)
    expect(refused.clock).toBeUndefined()
  })

  it("does not let legacy 30-minute close pre-empt a bound policy, while legacy close remains default", async () => {
    async function runObserver(name: string, withClock: boolean) {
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
        if (withClock) {
          const policy = resolveTurnDeadline({ enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute })
          if (!policy) throw new Error("missing policy")
          await runtime.storage.transaction(tx => bindTurnDeadlineClock(tx, state, policy))
        }
        await store.patch({ ...state, phase: "running" })
        const paused: string[] = []
        const finished: string[] = []
        const counts: string[] = []
        const observer = new ConversationTurnObservation({
          conversationID: runtime.id.toString(), storage: runtime.storage, store,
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
        await observer.run({
          epoch: 1, dueAt: Date.now(), sessionID: "ses_observer",
          reservationID: reservation.reservationID, reservationDate: reservation.date, reason: "timeout-regression",
        })
        const status = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
          turnObservation: { deadlinePreview?: { due: string | null; remainingActiveMs: number } }
        }
        return {
          paused, finished, counts, status,
          timeout: await runtime.storage.get("turnTimeout"),
          clock: await runtime.storage.get(TURN_DEADLINE_CLOCK_KEY),
        }
      })
    }
    const bound = await runObserver("observer-bound-" + crypto.randomUUID(), true)
    expect(bound.timeout).toBeUndefined()
    expect(bound.paused).toEqual([])
    expect(bound.counts).toEqual([])
    expect(bound.clock).toBeDefined()
    expect(bound.status.turnObservation.deadlinePreview).toMatchObject({ enforced: false, due: "steer" })
    expect(bound.status.turnObservation.deadlinePreview?.remainingActiveMs).toBeGreaterThan(8 * minute)
    const legacy = await runObserver("observer-legacy-" + crypto.randomUUID(), false)
    expect(legacy.timeout).toMatchObject({ sessionID: "ses_observer" })
    expect(legacy.paused).toHaveLength(1)
    expect(legacy.paused[0]).toContain("time limit")
    expect(legacy.counts).toEqual(["turn.timedout"])
    expect(legacy.status.turnObservation).not.toHaveProperty("deadlinePreview")
  })
})
