import { describe, expect, it, vi } from "vitest"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import type { ConversationScheduler, ConversationSchedulerOptions } from "../src/conversation/scheduler"
import type { ConversationState } from "../src/state"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs, makeConversationJobsDue, waitForConversationJobs } from "./helpers/conversation-jobs"
import { deferred } from "./helpers/delegation-fixture"
import { usageLogResponse } from "./helpers/usage-log"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"

const stateRequest = () => new Request("https://conversation/state")

function observationTransport(prompts: { count: number }) {
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) => Response.json(body, { status })
      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/start") return json(accountingPolicyStart)
        if (url.pathname === "/configure") return json({ ok: true })
        return json({ error: "not found" }, 404)
      }
      if (url.pathname === "/api/config") return json(accountingPolicyConfig)
      if (url.pathname === "/api/session/ses_existing/context") return json({ data: [] })
      if (url.pathname === "/api/session/ses_existing/permission") return json({ data: [] })
      if (url.pathname.endsWith("/prompt")) prompts.count++
      return json({ data: {} })
    },
  })
}

async function startLegacyBootstrap(
  instance: { fetch(request: Request): Promise<Response>; alarm(): Promise<void> },
  storage: DurableObjectStorage,
): Promise<void> {
  await storage.setAlarm(Date.now() - 1)
  await (await instance.fetch(stateRequest())).text()
  await instance.alarm()
}

describe("Conversation Lifecycle job cutover", () => {
  for (const reserved of [true, false]) {
    it(`counts and logs a ${reserved ? "reserved" : "reservation-less"} timeout once`, async () => {
      const stub = env.CONVERSATION.getByName(`C1:jobs-timeout-${reserved}`)
      await runInDurableObject(stub, async (instance, runtime) => {
        const prompts = { count: 0 }
        instance.transport = observationTransport(prompts)
        await runtime.storage.put("state", {
          phase: "running", runStartedAt: Date.now() - TURN_TIMEOUT_MS - 60_000,
          sessionID: "ses_existing", seen: [], pending: {},
          ...(reserved ? { budgetReservation: { reservationID: "timeout-hold", date: "2026-11-14", dispatched: true } } : {}),
        } satisfies ConversationState)
        const logs = vi.spyOn(console, "log")
        const settings = env.SETTINGS.getByName("tenant:default:agent:default")
        const before = await (await settings.fetch("https://settings/metrics")).json() as { metrics: Record<string, number> }
        await startLegacyBootstrap(instance, runtime.storage)
        await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
        await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
        const after = await runtime.storage.get<ConversationState>("state")
        const reported = await runtime.storage.get<{ sessionID: string }>("turnTimeout")
        expect(reported?.sessionID).toBe("ses_existing")
        expect(prompts.count).toBe(0)
        if (reserved) {
          expect(after?.budgetReservation?.reservationID).toBe("timeout-hold")
          expect(after?.settlementError).toContain("time limit")
        } else {
          expect(after?.phase).toBe("idle")
          expect(after?.settlementError).toBeUndefined()
        }
        const afterMetrics = await (await settings.fetch("https://settings/metrics")).json() as { metrics: Record<string, number> }
        expect((afterMetrics.metrics["turn.timedout"] ?? 0) - (before.metrics["turn.timedout"] ?? 0)).toBe(1)
        expect((afterMetrics.metrics["settlement.paused"] ?? 0) - (before.metrics["settlement.paused"] ?? 0)).toBe(reserved ? 1 : 0)
        expect(logs.mock.calls.filter(([line]) => String(line).includes('"event":"turn.timedout"'))).toHaveLength(1)
        logs.mockRestore()
      })
    })
  }

  it("rehydrates an old admitting phase without an admission ID", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-legacy-admission")
    const row = await runInDurableObject(stub, async (instance, runtime) => {
      await runtime.storage.put("state", { phase: "admitting", seen: [], pending: {} } satisfies ConversationState)
      await runtime.storage.setAlarm(Date.now() - 1)
      await instance.alarm()
      return runtime.storage.sql.exec<{ id: string; fn: string; capability: string }>(
        "SELECT id, fn, capability FROM cf_agents_jobs WHERE id = ?",
        "recovery:wake",
      ).toArray()[0]
    })
    expect(row).toMatchObject({ id: "recovery:wake", fn: "recoveryWake", capability: "conversation-jobs" })
  })

  it("fences a delayed completion after two cold requests race a recovery alarm and its owner is evicted", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-cold-owner")
    const kind = "recovery:wake"
    const admissionID = "original-admission"
    const claims = (storage: DurableObjectStorage) =>
      storage.get<Record<string, { claimID: string; until: number }>>("conversationJobClaims")
    const activations: ConversationScheduler[] = []
    let delayed: ((txn: DurableObjectTransaction) => Promise<void>) | undefined
    await runInDurableObject(stub, async (instance, runtime) => {
      await instance.fetch(stateRequest())
      await runtime.storage.put("state", { phase: "admitting", admissionID, seen: [], pending: {} } satisfies ConversationState)
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      await scheduler.schedule(kind, Date.now() + 60_000, { admissionID, reason: "stale-admission-recovery" })
    })
    await evictDurableObject(stub)
    const logs = vi.spyOn(console, "log")
    try {
      vi.setSystemTime(Date.now() + 61_000)
      const old = await runInDurableObject(stub, async (instance, runtime) => {
        const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
        const options = Reflect.get(scheduler, "options") as ConversationSchedulerOptions
        const recover = options.work.recoveryWake
        const finished = deferred()
        let failure: unknown
        options.work.recoveryWake = async payload => {
          activations.push(scheduler)
          try {
            const result = await recover(payload)
            expect((await options.store.get()).phase).toBe("idle")
            const peer = await env.CONVERSATION.getByName("C1:jobs-cold-peer").fetch(stateRequest())
            expect(peer.status).toBe(200)
            await peer.text()
            // Hold only the completion transaction, never the durable claim or domain work.
            const storage = options.storage
            options.storage = new Proxy(storage, {
              get(target, key) {
                if (key !== "transaction") return Reflect.get(target, key, target)
                return async (commit: typeof delayed) => {
                  delayed = commit
                  options.storage = storage
                  finished.resolve()
                }
              },
            })
            return result
          } catch (error) { failure = error; finished.resolve(); throw error }
        }
        const [a, b] = await Promise.all([instance.fetch(stateRequest()), instance.fetch(stateRequest()), instance.alarm()])
        expect([a.status, b.status]).toEqual([200, 200])
        await finished.promise
        if (failure) throw failure
        const claim = (await claims(runtime.storage))?.[kind]
        if (!claim) throw new Error("Missing original claim")
        return claim
      })
      await evictDurableObject(stub)
      vi.setSystemTime(old.until + 1)
      await runInDurableObject(stub, async (instance, runtime) => {
        const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
        const options = Reflect.get(scheduler, "options") as ConversationSchedulerOptions
        const recover = options.work.recoveryWake
        const entered = deferred()
        const release = deferred()
        options.work.recoveryWake = async payload => {
          activations.push(scheduler)
          entered.resolve()
          await release.promise
          return recover(payload)
        }
        const alarm = instance.alarm()
        try {
          await entered.promise
          const replacement = (await claims(runtime.storage))?.[kind]
          if (!replacement || !delayed) throw new Error("Missing replacement claim or delayed completion")
          expect(replacement.claimID).not.toBe(old.claimID)
          const wake = scheduler.capability.getPayload(kind)
          expect(wake).toMatchObject({ admissionID, claimID: replacement.claimID, dueAt: replacement.until })
          await runtime.storage.transaction(delayed)
          expect((await claims(runtime.storage))?.[kind]).toEqual(replacement)
          expect(scheduler.capability.getPayload(kind)).toEqual(wake)
        } finally {
          release.resolve()
          await alarm
        }
        await waitForConversationJobs(runtime.storage)
        expect(scheduler.has(kind)).toBe(false)
        expect((await options.store.get()).phase).toBe("idle")
      })
      expect(activations).toHaveLength(2)
      expect(new Set(activations).size).toBe(2)
      expect(logs.mock.calls.filter(([line]) => String(line).includes('"event":"admission.stale"'))).toHaveLength(1)
    } finally {
      logs.mockRestore()
      vi.useRealTimers()
    }
  }, 10_000)

  it("replaces a distant recovery wake after eviction and dispatches only the earlier intent", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-distant-replacement")
    const distant = Date.now() + 2 ** 31
    await runInDurableObject(stub, async (instance, runtime) => {
      await (await instance.fetch(stateRequest())).text()
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      await scheduler.schedule("recovery:wake", distant)
      await instance.alarm()
      expect(scheduler.capability.getPayload("recovery:wake")?.dueAt).toBe(distant)
      expect(await runtime.storage.getAlarm()).toBe(distant)
    })
    await evictDurableObject(stub)
    const deliveries: Array<number | undefined> = []
    const due = await runInDurableObject(stub, async instance => {
      await (await instance.fetch(stateRequest())).text()
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      expect(scheduler.capability.getPayload("recovery:wake")?.dueAt).toBe(distant)
      const options = Reflect.get(scheduler, "options") as ConversationSchedulerOptions
      options.work.recoveryWake = async payload => { deliveries.push(payload.dueAt); return undefined }
      const replacement = Date.now() + 10
      await scheduler.schedule("recovery:wake", replacement)
      return replacement
    })
    await vi.waitFor(() => expect(deliveries).toEqual([due]))
    await runInDurableObject(stub, async instance => {
      await instance.alarm()
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      expect(scheduler.has("recovery:wake")).toBe(false)
    })
    expect(deliveries).toEqual([due])
  })

  it("does not run a future queued admission when an alarm is invoked early", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-queue-deadline")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const dueAt = Date.now() + 60_000
      await runtime.storage.put("state", {
        phase: "queued",
        queue: [{ id: "queue-1", enqueuedAt: 1, source: "http", text: "must wait", attempts: 0, nextAttemptAt: dueAt }],
        seen: [],
        pending: {},
      } satisfies ConversationState)
      const prompts = { count: 0 }
      instance.transport = observationTransport(prompts)
      await startLegacyBootstrap(instance, runtime.storage)
      await instance.alarm()
      const after = await (await instance.fetch(stateRequest())).json() as ConversationState
      const job = runtime.storage.sql.exec<{ time: number }>(
        "SELECT time FROM cf_agents_jobs WHERE id = ?",
        "admission:retry",
      ).toArray()[0]
      return { attempts: after.queue?.[0]?.attempts, nextAttemptAt: after.queue?.[0]?.nextAttemptAt, dueAt, jobTime: job?.time, prompts: prompts.count }
    })
    expect(result.prompts).toBe(0)
    expect(result.attempts).toBe(0)
    expect(result.nextAttemptAt).toBe(result.dueAt)
    expect(result.jobTime).toBeGreaterThanOrEqual(result.dueAt)
  })

  it("does not run a future checkpoint retry when an alarm is invoked early", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-checkpoint-deadline")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const retryAt = Date.now() + 60_000
      await runtime.storage.put("state", {
        phase: "idle",
        checkpointPending: true,
        checkpointRetryAt: retryAt,
        seen: [],
        pending: {},
      } satisfies ConversationState)
      const requests = { count: 0 }
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input)
          if (port === 4001 && new URL(request.url).pathname === "/checkpoint") requests.count++
          return Response.json({ ok: true, initialized: true })
        },
      })
      await startLegacyBootstrap(instance, runtime.storage)
      await instance.alarm()
      const after = await runtime.storage.get<ConversationState>("state")
      return { retryAt: after?.checkpointRetryAt, pending: after?.checkpointPending, requests: requests.count }
    })
    expect(result.requests).toBe(0)
    expect(result.pending).toBe(true)
    expect(result.retryAt).toBeGreaterThan(Date.now())
  })

  it.each(["matching", "missing", "stale-session", "operator"])("respects the observation deadline for a %s recovery alarm after eviction", async mode => {
    const stub = env.CONVERSATION.getByName("C1:jobs-recovery-bound-" + mode)
    const owner = { sessionID: "ses_existing", reservationID: "original", reservationDate: "2026-12-17" }
    const hold = { reservationID: owner.reservationID, date: owner.reservationDate, dispatched: true }
    const future = Date.now() + 60_000
    const prior = await runInDurableObject(stub, async (instance, { storage }) => {
      await (await instance.fetch(stateRequest())).text()
      await storage.put("state", {
        phase: "running", runStartedAt: Date.now(), sessionID: owner.sessionID, budgetReservation: hold, seen: [], pending: {},
      } satisfies ConversationState)
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      await scheduler.schedule("turn:observe", future, { ...owner, reason: "settlement-paused" })
      await scheduler.schedule("recovery:wake", future, {
        ...owner, sessionID: mode === "stale-session" ? "ses_old" : owner.sessionID,
        reason: mode === "operator" ? "operator-recovery-retry" : "dispatched-turn-recovery",
      })
      return scheduler.capability.getPayload("turn:observe")
    })
    expect(prior).toMatchObject({ ...owner, dueAt: future })
    await evictDurableObject(stub)
    await runInDurableObject(stub, async (instance, { storage }) => {
      const prompts = { count: 0 }
      instance.transport = observationTransport(prompts)
      await (await instance.fetch(stateRequest())).text()
      const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
      if (mode === "stale-session" || mode === "missing") await scheduler.cancel("turn:observe")
      await driveConversationJobs(instance, storage, ["recovery:wake"])
      expect(scheduler.has("recovery:wake")).toBe(false)
      const observation = scheduler.capability.getPayload("turn:observe")
      if (mode === "operator" || mode === "missing") {
        expect(observation).toMatchObject({ ...owner, reason: "recovery-wake-observation" })
        expect(observation?.dueAt).toBeLessThan(future)
      } else expect(observation).toEqual(mode === "matching" ? prior : undefined)
      expect((await storage.get<ConversationState>("state"))?.budgetReservation).toEqual(hold)
      expect(prompts.count).toBe(0)
    })
  })

  it("observes a dispatched hold without ever replaying its prompt and backs off", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-dispatched-no-replay")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const prompts = { count: 0 }
      instance.transport = observationTransport(prompts)
      await runtime.storage.put("state", {
        phase: "running",
        runStartedAt: Date.now(),
        turnBaseline: "before",
        sessionID: "ses_existing",
        budgetReservation: { reservationID: "reservation-1", date: "2026-11-12", dispatched: true },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      await startLegacyBootstrap(instance, runtime.storage)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const after = await runtime.storage.get<ConversationState>("state")
      const job = runtime.storage.sql.exec<{ time: number }>(
        "SELECT time FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      return { prompts: prompts.count, phase: after?.phase, reservation: after?.budgetReservation, jobTime: job?.time }
    })
    expect(result.prompts).toBe(0)
    expect(result.phase).toBe("running")
    expect(result.reservation).toMatchObject({ reservationID: "reservation-1", dispatched: true })
    expect(result.jobTime).toBeGreaterThan(Date.now())
  })

  it("retains and retries a failed detached turn observation without replaying a prompt", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-detached-failure")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      let contextCalls = 0
      let promptCalls = 0
      const now = Date.now()
      const messages = [
        { id: "u1", type: "user", time: { created: now - 10 } },
        { id: "a1", type: "assistant", content: [{ type: "text", text: "done" }],
          time: { created: now - 5, completed: now }, finish: "stop", cost: 0.25,
          tokens: { input: 40, output: 12 } },
      ]
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input)
          const url = new URL(request.url)
          const json = (body: unknown, status = 200) => Response.json(body, { status })
          if (port === 4001) {
            if (url.pathname === "/status") return json({ initialized: true })
            if (url.pathname === "/start") return json(accountingPolicyStart)
            if (url.pathname === "/configure") return json({ ok: true })
            return json({ error: "not found" }, 404)
          }
          if (url.pathname === "/api/config") return json(accountingPolicyConfig)
          if (url.pathname === "/api/session/ses_existing/context") {
            contextCalls++
            if (contextCalls === 1) return json({ error: "temporary context failure" }, 503)
            return json({ data: messages })
          }
          if (url.pathname === "/api/session/ses_existing/permission") return json({ data: [] })
          if (url.pathname === "/api/experimental/session/ses_existing/log") {
            return usageLogResponse(input, "ses_existing", messages)
          }
          if (url.pathname.endsWith("/prompt")) promptCalls++
          return json({ data: {} })
        },
      })
      await runtime.storage.put("state", {
        phase: "running",
        runStartedAt: now - 20,
        turnBaseline: "before",
        sessionID: "ses_existing",
        budgetReservation: { reservationID: "reservation-detached", date: "2026-11-12", dispatched: true },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      await startLegacyBootstrap(instance, runtime.storage)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const failed = await runtime.storage.get<ConversationState>("state")
      const retry = runtime.storage.sql.exec<{ time: number }>(
        "SELECT time FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      expect(failed?.budgetReservation).toMatchObject({ reservationID: "reservation-detached", dispatched: true })
      expect(failed?.lifecycleJobError).toMatchObject({ kind: "turn:observe", message: "job failed; owned work remains pending" })
      expect(retry?.time).toBeGreaterThan(Date.now())

      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const settled = await runtime.storage.get<ConversationState>("state")
      return { contextCalls, promptCalls, phase: settled?.phase, reservation: settled?.budgetReservation }
    })
    expect(result.contextCalls).toBe(2)
    expect(result.promptCalls).toBe(0)
    expect(result.phase).toBe("idle")
    expect(result.reservation).toBeUndefined()
  })

  it("does not replace a still-live claim after its deadline expires", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-live-expired-claim")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      let contextCalls = 0
      let entered!: () => void
      let release!: () => void
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve })
      const blocked = new Promise<void>((resolve) => { release = resolve })
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input)
          const url = new URL(request.url)
          if (port === 4001 && url.pathname === "/status") return Response.json({ initialized: true })
          if (port === 4001 && url.pathname === "/start") return Response.json(accountingPolicyStart)
          if (port === 4001 && url.pathname === "/configure") return Response.json({ ok: true })
          if (url.pathname === "/api/config") return Response.json(accountingPolicyConfig)
          if (url.pathname === "/api/session/ses_existing/context") {
            contextCalls++
            entered()
            await blocked
            return Response.json({ data: [] })
          }
          if (url.pathname === "/api/session/ses_existing/permission") return Response.json({ data: [] })
          return Response.json({ data: {} })
        },
      })
      await runtime.storage.put("state", {
        phase: "running",
        runStartedAt: Date.now(),
        turnBaseline: "before",
        sessionID: "ses_existing",
        budgetReservation: { reservationID: "reservation-live-claim", date: "2026-11-12", dispatched: true },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      await startLegacyBootstrap(instance, runtime.storage)
      await makeConversationJobsDue(runtime.storage, ["turn:observe"])
      await instance.alarm()
      await enteredPromise

      const claims = await runtime.storage.get<Record<string, { epoch: number; claimID: string; until: number }>>(
        "conversationJobClaims",
      )
      const original = claims?.["turn:observe"]
      expect(original).toBeDefined()
      await runtime.storage.put("conversationJobClaims", {
        ...claims,
        "turn:observe": { ...original!, until: Date.now() - 1 },
      })
      runtime.storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ?, running = 0, execution_started_at = NULL WHERE id = ?",
        Date.now(),
        "turn:observe",
      )
      await instance.alarm()
      const afterWake = await runtime.storage.get<Record<string, { claimID: string; until: number }>>(
        "conversationJobClaims",
      )
      const preserved = afterWake?.["turn:observe"]
      release()
      for (let attempt = 0; attempt < 500; attempt++) {
        const current = await runtime.storage.get<Record<string, unknown>>("conversationJobClaims")
        if (!current || Object.keys(current).length === 0) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const finalClaims = await runtime.storage.get<Record<string, unknown>>("conversationJobClaims")
      const retry = runtime.storage.sql.exec<{ time: number; payload: string }>(
        "SELECT time, payload FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      return {
        contextCalls,
        sameClaim: preserved?.claimID === original?.claimID,
        noClaims: !finalClaims || Object.keys(finalClaims).length === 0,
        retryTime: retry?.time,
      }
    })
    expect(result.contextCalls).toBe(1)
    expect(result.sameClaim).toBe(true)
    expect(result.noClaims).toBe(true)
    expect(result.retryTime).toBeGreaterThan(Date.now())
  })

  it("preserves a newer typed observation claim when a translated legacy alarm bootstraps", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-bootstrap-preserves-typed-row")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const oldAlarmAt = Date.now() + 60_000
      await runtime.storage.setAlarm(oldAlarmAt)
      await runtime.storage.put("state", {
        phase: "idle",
        sessionID: "ses_existing",
        budgetReservation: { reservationID: "reservation-bootstrap", date: "2026-11-12", dispatched: false },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      const marked = await instance.markBudgetReservationDispatched(
        { reservationID: "reservation-bootstrap", date: "2026-11-12", dispatched: false },
        "before",
      )
      expect(marked).toBe(true)
      const epoch = await runtime.storage.get<number>("conversationJobEpoch")
      const row = runtime.storage.sql.exec<{ time: number; payload: string }>(
        "SELECT time, payload FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      expect(row).toBeDefined()
      const payload = JSON.parse(row!.payload) as Record<string, unknown>
      const claimID = "claim-preserve-this-owner"
      const claimUntil = Date.now() + 120_000
      const originalPayload = JSON.stringify({ ...payload, claimID, dueAt: claimUntil })
      runtime.storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ?, payload = ? WHERE id = ?",
        claimUntil,
        originalPayload,
        "turn:observe",
      )
      const originalRow = { time: claimUntil, payload: originalPayload }
      await runtime.storage.put("conversationJobClaims", {
        "turn:observe": { epoch, claimID, until: claimUntil },
      })
      const bootstrapRow = runtime.storage.sql.exec<{ time: number }>(
        "SELECT time FROM cf_agents_jobs WHERE id = ?",
        "legacy:bootstrap",
      ).toArray()[0]
      runtime.storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ?, running = 0, execution_started_at = NULL WHERE id = ?",
        Date.now(),
        "legacy:bootstrap",
      )
      await instance.alarm()
      for (let attempt = 0; attempt < 100; attempt++) {
        const migration = await runtime.storage.get<{ consumed: boolean }>("lifecycleLegacyAlarmMigration")
        if (migration?.consumed) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const preserved = runtime.storage.sql.exec<{ time: number; payload: string }>(
        "SELECT time, payload FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      const claims = await runtime.storage.get<Record<string, { epoch: number; claimID: string; until: number }>>(
        "conversationJobClaims",
      )
      const bootstrap = runtime.storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id = ?", "legacy:bootstrap").toArray()[0]
      return {
        oldAlarmAt,
        bootstrapTime: bootstrapRow?.time,
        originalRow,
        preserved,
        claim: claims?.["turn:observe"],
        expectedClaim: { epoch, claimID, until: claimUntil },
        bootstrapPresent: Boolean(bootstrap),
      }
    })
    expect(result.bootstrapTime).toBe(result.oldAlarmAt)
    expect(result.preserved).toEqual(result.originalRow)
    expect(result.claim).toEqual(result.expectedClaim)
    expect(result.bootstrapPresent).toBe(false)
  })

  it("polls a paused settlement slowly once the turn has outlived its timeout", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-paused-settlement-backoff")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      instance.transport = observationTransport({ count: 0 })
      await runtime.storage.put("state", {
        phase: "running",
        runStartedAt: Date.now() - TURN_TIMEOUT_MS - 60_000,
        sessionID: "ses_existing",
        budgetReservation: { reservationID: "backoff-hold", date: "2026-11-14", dispatched: true },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      await startLegacyBootstrap(instance, runtime.storage)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const job = runtime.storage.sql.exec<{ time: number }>(
        "SELECT time FROM cf_agents_jobs WHERE id = ?",
        "turn:observe",
      ).toArray()[0]
      return { state: await runtime.storage.get<ConversationState>("state"), jobTime: job?.time }
    })
    expect(result.state?.settlementError).toContain("time limit")
    expect(result.jobTime).toBeGreaterThan(Date.now() + 30_000)
  })

  it("does not retry a queue blocked by a held dispatched turn every two seconds", async () => {
    const stub = env.CONVERSATION.getByName("C1:jobs-blocked-queue-backoff")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      instance.transport = (port) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input)
          const url = new URL(request.url)
          if (port === 4001) {
            if (url.pathname === "/status") return Response.json({ initialized: true })
            if (url.pathname === "/start") return Response.json({ error: "container unavailable" }, { status: 503 })
            return Response.json({ ok: true })
          }
          return Response.json({ data: {} })
        },
      })
      const queued = await instance.fetch(new Request("https://conversation/message", {
        method: "POST",
        body: JSON.stringify({ text: "wait for the held turn" }),
      }))
      expect(queued.status).toBe(202)
      const before = await runtime.storage.get<ConversationState>("state")
      await runtime.storage.put("state", {
        ...(before ?? {}),
        seen: before?.seen ?? [],
        pending: before?.pending ?? {},
        budgetReservation: { reservationID: "held-turn", date: "2026-11-14", dispatched: true },
      } satisfies ConversationState)
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const job = runtime.storage.sql.exec<{ time: number }>(
        "SELECT time FROM cf_agents_jobs WHERE id = ?",
        "admission:retry",
      ).toArray()[0]
      return { state: await runtime.storage.get<ConversationState>("state"), jobTime: job?.time }
    })
    expect(result.state?.queue?.[0]).toBeDefined()
    expect(result.jobTime).toBeGreaterThan(Date.now() + 30_000)
  })
})
