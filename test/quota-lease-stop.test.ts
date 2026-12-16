import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../migrations/0006_quota_integration.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { acquireQuotaLease, setAccountQuotaPolicy, setTenantQuotaPolicy } from "../src/tenancy-quota"
import type { QuotaDatabase } from "../src/tenancy-quota-integration"
import type { Conversation } from "../src/conversation"
import type { ConversationLease, ConversationLeaseOptions } from "../src/conversation/lease"
import type { ConversationScheduler } from "../src/conversation/scheduler"
import type { ConversationRuntimeAccess } from "../src/conversation/runtime-access"
import type { ConversationReadiness } from "../src/conversation/readiness"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { newTurn } from "../src/turns"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { runtimeCache } from "./helpers/runtime-cache"
import { agentSettingsName } from "../src/vault"

const d1 = () => env.TENANCY as unknown as D1Database
const db = () => env.TENANCY as unknown as QuotaDatabase

async function seed() {
  const now = Date.now()
  await d1().prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES ('ten-a', 'TEAM-A', 'A', ?1)").bind(now).run()
  await d1().prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES ('ag-a1', 'ten-a', 'A1', ?1)").bind(now).run()
  await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now })
  await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 2 }, { now })
}

beforeAll(async () => {
  const target = d1() as unknown as Parameters<typeof applyMigration>[0]
  await applyMigration(target, quotaMigration)
  await applyMigration(target, quotaIntegrationMigration)
})

beforeEach(async () => {
  for (const table of ["quota_usage_holds", "container_minute_intervals", "quota_leases", "agent_quota_policies",
    "tenant_quota_policies", "account_quota_policies", "agents", "tenants"]) {
    await d1().prepare(`DELETE FROM ${table}`).bind().run()
  }
  await seed()
})

describe("running lease renewal quota stop", () => {
  it("stops the container through the confirmed-stop path and retains accounting holds", async () => {
    const key = "tenant:ten-a:agent:ag-a1:CA:renew-stop"
    const stub = env.CONVERSATION.getByName(key)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const container = {
        running: true, destroys: 0,
        async destroy() { this.running = false; this.destroys++ },
        async setInactivityTimeout() {},
      }
      Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", { configurable: true, value: container })
      const internal = instance as unknown as {
        leases: { ensureHeld(): Promise<void> }
        processLeaseRenew(payload: { reason: string }): Promise<undefined>
      }
      await internal.leases.ensureHeld()
      const id = runtime.id.toString()
      expect((await acquireQuotaLease(db(), {
        tenantID: "ten-a", agentID: "ag-a1", leaseID: "other-lease",
      })).kind).toBe("granted")
      await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 1 }, { now: Date.now() })
      const now = Date.now()
      await runtime.storage.put("state", {
        phase: "running", seen: [], pending: {}, turnID: "turn_1", sessionID: "ses_1",
        runStartedAt: now, budgetReservation: { reservationID: "res-1", date: "2027-01-15", dispatched: true },
        turns: [{ id: "turn_1", state: "running", acceptedAt: now, delivery: "queue", digest: "d",
          sessionID: "ses_1", reservationID: "res-1" }],
      })
      await internal.processLeaseRenew({ reason: "lease-renew" })
      return {
        id, container,
        state: await runtime.storage.get<{
          blocked?: Record<string, unknown>
          phase?: string
          settlementError?: string
          closedTurn?: Record<string, unknown>
          budgetReservation?: Record<string, unknown>
          turns?: Array<Record<string, unknown>>
        }>("state"),
        lease: await runtime.storage.get("containerLease"),
      }
    })
    expect(result.container.running).toBe(false)
    expect(result.container.destroys).toBe(1)
    expect(result.lease).toBeUndefined()
    const remaining = await d1().prepare(
      "SELECT lease_id FROM quota_leases WHERE tenant_id = 'ten-a' AND agent_id = 'ag-a1' AND lease_id = ?1",
    ).bind(result.id).first()
    expect(remaining).toBeNull()
    expect(result.state).toMatchObject({
      phase: "idle",
      blocked: { code: "quota_exceeded", limit: "containers", scope: "tenant", state: "stopped" },
      closedTurn: { reason: "quota_stopped" },
      budgetReservation: { reservationID: "res-1", dispatched: true },
    })
    expect(result.state?.settlementError).toMatch(/stopped by quota/)
    expect(result.state?.turns?.[0]).toMatchObject({
      id: "turn_1", state: "failed", blocked: { code: "quota_exceeded", limit: "containers", state: "stopped" },
    })
    const metrics = await env.SETTINGS.getByName(agentSettingsName({ tenantID: "ten-a", agentID: "ag-a1" }))
      .fetch("https://settings/metrics")
    expect(await metrics.json()).toMatchObject({ metrics: { "quota.stopped": 1, "quota.lease.stopped.released": 1 } })
  })

  it("retains the lease and reports a retry when the runtime stop is not confirmed", async () => {
    const key = "tenant:ten-a:agent:ag-a1:CA:renew-stop-fail"
    const stub = env.CONVERSATION.getByName(key)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const container = {
        running: true, destroys: 0,
        async destroy() { this.destroys++; throw new Error("still busy") },
        async setInactivityTimeout() {},
      }
      Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", { configurable: true, value: container })
      const internal = instance as unknown as {
        leases: { ensureHeld(): Promise<void> }
        processLeaseRenew(payload: { reason: string }): Promise<undefined>
      }
      await internal.leases.ensureHeld()
      expect((await acquireQuotaLease(db(), {
        tenantID: "ten-a", agentID: "ag-a1", leaseID: "other-lease-fail",
      })).kind).toBe("granted")
      await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 1 }, { now: Date.now() })
      await internal.processLeaseRenew({ reason: "lease-renew" })
      return {
        container,
        state: await runtime.storage.get<{
          blocked?: Record<string, unknown>
          phase?: string
          settlementError?: string
          closedTurn?: Record<string, unknown>
          budgetReservation?: Record<string, unknown>
          turns?: Array<Record<string, unknown>>
        }>("state"),
        lease: await runtime.storage.get<{
          desired?: string; status?: string; errorCode?: string
        }>("containerLease"),
      }
    })
    expect(result.container.destroys).toBeGreaterThanOrEqual(1)
    expect(result.lease).toMatchObject({ desired: "held", status: "pending", errorCode: "capacity" })
    expect(result.state?.blocked).toMatchObject({ code: "quota_exceeded", limit: "containers", state: "blocked" })
  })
})

const scope = { tenantID: "ten-a", agentID: "ag-a1" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(scope))
const quotaStub = (name: string) => env.CONVERSATION.getByName("tenant:ten-a:agent:ag-a1:CA:" + name)
const stopped = { code: "quota_exceeded", scope: "tenant", limit: "containers", state: "stopped" }
const sessionID = "ses_quota"
const partial = "partial before quota stop"

async function reserve(instance: Conversation) {
  const result = await instance.acquireBudgetReservation()
  if (result.kind !== "granted") throw new Error("fixture reservation failed: " + result.kind)
  return { ...result.reservation, dispatched: true }
}

// The native container is synthetic. Lease acquisition, the refused renewal,
// turn storage, accounting and lifecycle handoff use their real implementations.
function bindContainer(instance: Conversation, running: boolean) {
  const owner = instance as unknown as {
    ctx: DurableObjectState
    leases: ConversationLease
    readiness: ConversationReadiness
    runtimeAccess: ConversationRuntimeAccess
    scheduler: ConversationScheduler
  }
  const container = {
    images: {
      base: "registry.cloudflare.com/test/base@sha256:" + "1".repeat(64),
      evented: "registry.cloudflare.com/test/evented@sha256:" + "2".repeat(64),
    },
    running, starts: 0, destroys: 0, requests: 0,
    start() { this.starts++; this.running = true },
    async destroy() { this.destroys++; this.running = false },
    async setInactivityTimeout() {},
    getTcpPort(): never { this.requests++; throw new Error("unexpected runtime use") },
  }
  Object.defineProperty(owner.ctx, "container", { configurable: true, value: container })
  if (running) runtimeCache(instance).markVerified({ fetch: async () => container.getTcpPort() }, "quota-original", false)
  return { owner, container }
}

async function setup(instance: Conversation, runtime: DurableObjectState, held = true) {
  await setTenantQuotaPolicy(db(), scope.tenantID, { maxContainers: 2, usageUSDaily: 10 }, { now: Date.now() })
  const { owner, container } = bindContainer(instance, true)
  await owner.leases.ensureHeld()
  expect((await instance.fetch(new Request("https://conversation/health"))).ok).toBe(true)
  const store = new ConversationStore(runtime.storage)
  const hold = held ? await reserve(instance) : undefined
  const startedAt = Date.now() - 1000
  const active = {
    ...newTurn({ state: "running", delivery: "queue", digest: "quota", acceptedAt: startedAt }),
    sessionID, startedAt, executionBaseline: 0, runtimeGeneration: "quota-original",
    ...(hold ? { reservationID: hold.reservationID } : {}),
  }
  await store.beginTurn(active, { active: true })
  await store.patch({ phase: "running", runStartedAt: startedAt, sessionID, budgetReservation: hold })
  // Real dispatches publish a future observation. A missing row would trigger
  // startup rehydration and an immediate second job during the renewal alarm.
  await owner.scheduler.schedule("turn:observe", Date.now() + 60_000, {
    sessionID, reservationID: hold?.reservationID, reservationDate: hold?.date, reason: "prompt-dispatched",
  })
  expect((await acquireQuotaLease(db(), { ...scope, leaseID: "other-slot" })).kind).toBe("granted")
  await setTenantQuotaPolicy(db(), scope.tenantID, { maxContainers: 1, usageUSDaily: 10 }, { now: Date.now() })
  const renew = () => driveConversationJobs(instance, runtime.storage, ["lease:renew"])
  return { active, owner, hold, store, container, renew, instance, runtime }
}

type Fixture = Awaited<ReturnType<typeof setup>>

async function expectHold(run: Fixture, rows: unknown[] = []) {
  if (!run.hold) throw new Error("fixture expected a hold")
  const { reservationID } = run.hold
  expect((await run.store.get()).budgetReservation).toEqual(run.hold)
  const query = new URLSearchParams({ conversationID: run.runtime.id.toString(), reservationID })
  const usage = await settings().fetch("https://settings/usage/cutover?" + query)
  expect(await usage.json()).toMatchObject({ rows, holds: [{ reservationID, costUSD: 0.1 }] })
  expect(await d1().prepare("SELECT amount_usd FROM quota_usage_holds WHERE hold_id = ?1")
    .bind(reservationID).first()).toEqual({ amount_usd: 0.1 })
}

async function expectReceipt(instance: Conversation, id: string, text: string, kind: "held" | "unheld" | "cancelled") {
  const read = (path: string) => instance.fetch(new Request("https://conversation/turns" + path))
  const status = await read("/" + id)
  const list = await read("")
  const reply = await read("/" + id + "/reply")
  expect([status.status, list.status, reply.status]).toEqual([200, 200, 200])
  const output = { available: Boolean(text), replay: text ? "retained" : "expired" }
  const expected = {
    id, blocked: stopped, accounting: { state: kind === "unheld" ? "unknown" : "held" },
    ...(kind === "cancelled" ? { state: "cancelled", cancellation: { observedStop: true } }
      : { state: "failed", failureReason: "quota_stopped" }),
  }
  const { turn } = await status.json<{ turn: Record<string, unknown> }>()
  expect(turn).toMatchObject({ ...expected, output, attention: "quota" })
  if (kind === "cancelled") expect(turn.failureReason).toBeUndefined()
  const { turns } = await list.json<{ turns: Array<{ id: string }> }>()
  expect(turns.find(item => item.id === id)).toMatchObject(expected)
  expect(await reply.json()).toEqual({ ...output, reply: text })
}

describe("quota stop ownership and per-turn output", () => {
  it.each(["partial", "empty", "absent"] as const)("keeps a held turn's %s output through restart", async mode => {
    const name = "quota-" + mode
    const text = mode === "partial" ? partial : ""
    const id = await runInDurableObject(quotaStub(name), async (instance, runtime) => {
      const run = await setup(instance, runtime)
      if (mode !== "absent") await run.store.appendEvent({ type: "assistant", turnID: run.active.id, text: partial })
      if (mode === "empty") await run.store.appendEvent({ type: "assistant", turnID: run.active.id, text: "" })
      await run.renew()
      expect(run.container).toMatchObject({ destroys: 1, running: false, requests: 0 })
      expect(await run.owner.leases.status()).toBeUndefined()
      await expectHold(run)
      expect(await run.store.getTurn(run.active.id)).not.toHaveProperty("failureReason")
      expect(await errors(run.store)).toMatchObject([{ event: { turnID: run.active.id, message: expect.stringContaining("usage hold") } }])
      await expectReceipt(instance, run.active.id, text, "held")
      return run.active.id
    })
    await expect(runInDurableObject(quotaStub(name), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    await runInDurableObject(quotaStub(name), instance => expectReceipt(instance, id, text, "held"))
  })

  it("does not infer settled usage when a stopped turn has no reservation", async () => {
    await runInDurableObject(quotaStub("quota-unheld"), async (instance, runtime) => {
      const run = await setup(instance, runtime, false)
      await run.renew()
      expect(run.container.destroys).toBe(1)
      await expectReceipt(instance, run.active.id, "", "unheld")
      const next = await successor(run)
      await run.store.appendEvent({ type: "assistant", turnID: next.id, text: "successor reply" })
      await expectReceipt(instance, run.active.id, "", "unheld")
      expect(await run.store.getTurn(next.id)).toEqual(next)
      expect(run.container.requests).toBe(0)
    })
  })

  it("keeps a verified cancellation ahead of the quota failure", async () => {
    await runInDurableObject(quotaStub("quota-cancelled"), async (instance, runtime) => {
      const run = await setup(instance, runtime)
      await run.store.markTurnStopRequested(run.active.id)
      await run.store.patch({ usageExecution: {
        sessionID, startedSeq: 1, latestStepSeq: 2, terminalSeq: 3, terminalOutcome: "interrupted",
      } })
      await run.store.observeTurnStop(run.active.id)
      await run.renew()
      await expectHold(run)
      await expectReceipt(instance, run.active.id, "", "cancelled")
    })
  })
})

async function errors(store: ConversationStore) {
  return (await store.eventsAfter(0)).filter(({ event }) => event.type === "error")
}

async function successor(run: Fixture) {
  const startedAt = Date.now()
  const next = {
    ...newTurn({ state: "running", delivery: "queue", digest: "next", acceptedAt: startedAt }),
    startedAt, sessionID: "ses_next",
  }
  await run.store.beginTurn(next, { active: true })
  await run.store.patch({ phase: "running", sessionID: next.sessionID, runStartedAt: startedAt, blocked: undefined })
  return next
}

function hasRenewal(runtime: DurableObjectState) {
  return runtime.storage.sql.exec(
    "SELECT id FROM cf_agents_jobs WHERE id = ? AND capability = ?", "lease:renew", "conversation-jobs",
  ).toArray().length === 1
}

async function expectOpen(run: Fixture) {
  expect((await run.store.get()).closedTurn).toBeUndefined()
  expect(await run.store.get()).toMatchObject({ phase: "running", turnID: run.active.id })
  expect(await run.store.getTurn(run.active.id)).toEqual(run.active)
  expect(await errors(run.store)).toEqual([])
  expect(run.container.requests).toBe(0)
}

async function stopCount() {
  const response = await settings().fetch("https://settings/metrics")
  const { metrics } = await response.json<{ metrics: Record<string, number> }>()
  return metrics["quota.stopped"] ?? 0
}

// Keep the real Settings denial. Interpose only at its return or at release.
async function interceptRenewal(run: Fixture, hook: "fail-release" | (() => Promise<void>) | undefined) {
  const ports = Reflect.get(run.owner.leases, "options") as ConversationLeaseOptions
  const authority = ports.settings()
  const calls: string[] = []
  const spy = vi.spyOn(ports, "settings").mockReturnValue({
    async fetch(input, init) {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      calls.push(path)
      if (path === "/leases/release") return hook === "fail-release" ? new Response(null, { status: 503 }) : authority.fetch(request)
      if (path !== "/leases/acquire") throw new Error("unexpected lease call")
      const response = await authority.fetch(request)
      if (response.status === 429 && typeof hook === "function") await hook()
      return response
    },
  })
  try {
    await run.renew()
    return calls
  } finally {
    spy.mockRestore()
  }
}

async function outcome(run: Fixture, id: string, before: number) {
  const state = await run.store.get()
  return {
    active: state.turnID === id, phase: state.phase, turn: (await run.store.getTurn(id))?.state,
    blocked: state.blocked?.state, closed: state.closedTurn?.reason,
    lease: (await run.owner.leases.status())?.desired, destroys: run.container.destroys,
    notices: (await errors(run.store)).length, stoppedCount: (await stopCount()) - before,
  }
}

const unchanged = {
  active: true, phase: "running", turn: "running", blocked: undefined, closed: undefined,
  lease: "held", notices: 0, stoppedCount: 0,
}

describe("quota cleanup boundaries", () => {
  it("keeps a refused stop retryable without publishing a terminal result", async () => {
    await runInDurableObject(quotaStub("quota-refused"), async (instance, runtime) => {
      const run = await setup(instance, runtime)
      const destroy = vi.spyOn(run.container, "destroy").mockRejectedValueOnce(new Error("still running"))
      await run.renew()
      expect(destroy).toHaveBeenCalledOnce()
      expect((await run.store.get()).blocked).toMatchObject({ ...stopped, state: "blocked" })
      expect(await run.owner.leases.status()).toMatchObject({ desired: "held", status: "pending", errorCode: "capacity" })
      expect(hasRenewal(runtime)).toBe(true)
      await expectOpen(run)
      await expectHold(run)
    })
  })

  it("retries a failed lease release without repeating the confirmed stop or notice", async () => {
    await runInDurableObject(quotaStub("quota-release-pending"), async (instance, runtime) => {
      const run = await setup(instance, runtime)
      expect(await interceptRenewal(run, "fail-release")).toEqual(["/leases/acquire", "/leases/release"])
      expect(await run.owner.leases.status()).toMatchObject({ desired: "released", status: "pending", errorCode: "authority_unavailable" })
      expect(hasRenewal(runtime)).toBe(true)
      const notices = await errors(run.store)
      expect(notices).toMatchObject([{ event: { turnID: run.active.id, message: expect.stringMatching(/usage hold.*lease release.*pending/i) } }])
      await expectReceipt(instance, run.active.id, "", "held")
      await run.renew()
      expect(await run.owner.leases.status()).toBeUndefined()
      expect(run.container).toMatchObject({ destroys: 1, requests: 0 })
      expect(await errors(run.store)).toEqual(notices)
      await expectHold(run)
    })
  })

  it.each(["renewal", "destroy"])("does not close the next turn after ownership changes during %s", async stage => {
    await runInDurableObject(quotaStub("quota-swap-" + stage), async (instance, runtime) => {
      const run = await setup(instance, runtime, false)
      const before = await stopCount()
      const finishedAt = Date.now()
      let next: Awaited<ReturnType<typeof successor>> | undefined
      const replace = async () => {
        await run.store.transitionTurn(run.active.id, { state: "completed", finishedAt })
        next = await successor(run)
      }
      if (stage === "destroy") {
        const original = run.container.destroy.bind(run.container)
        run.container.destroy = async () => { await original(); await replace() }
      }
      const calls = await interceptRenewal(run, stage === "renewal" ? replace : undefined)
      if (!next) throw new Error("successor did not enter")
      expect({ calls, ...await outcome(run, next.id, before) }).toEqual({
        ...unchanged, calls: ["/leases/acquire"], destroys: stage === "destroy" ? 1 : 0,
      })
      expect(run.container.requests).toBe(0)
      expect(await run.store.get()).toMatchObject({ phase: "running", turnID: next.id, sessionID: "ses_next" })
      expect((await run.store.get()).blocked).toBeUndefined()
      expect(await run.store.getTurn(run.active.id)).toMatchObject({ state: "completed", finishedAt })
      expect(await run.store.getTurn(next.id)).toEqual(next)
      expect(await errors(run.store)).toEqual([])
      expect(await stopCount()).toBe(before)
    })
  })

  it.each(["port", "generation"])("ignores a refusal if the runtime %s changes on the same dispatch", async part => {
    await runInDurableObject(quotaStub("quota-replaced-" + part), async (instance, runtime) => {
      const run = await setup(instance, runtime)
      const cache = runtimeCache(instance)
      const before = await stopCount()
      const calls = await interceptRenewal(run, async () => {
        if (part === "generation") cache.recordProof("quota-replacement", false)
        else cache.markVerified({ fetch: async () => run.container.getTcpPort() }, "quota-original", false)
      })
      expect({ calls, ...await outcome(run, run.active.id, before) }).toEqual({
        ...unchanged, calls: ["/leases/acquire"], destroys: 0,
      })
      expect(cache.generation).toBe(part === "generation" ? "quota-replacement" : "quota-original")
      expect(run.container).toMatchObject({ destroys: 0, running: true })
      expect((await run.store.get()).blocked).toBeUndefined()
      expect(await run.owner.leases.status()).toMatchObject({ desired: "held" })
      await expectOpen(run)
      await expectHold(run)
      expect(await stopCount()).toBe(before)
    })
  })
})

// Throw after the durable terminal write, before commit. Both the closure and
// removal of the stop proof must roll back together.
async function rejectTerminalWrite(run: Fixture, stage: "terminal" | "proof" = "terminal") {
  const { ctx } = run.owner
  const original = Object.getOwnPropertyDescriptor(ctx, "storage")
  let rejected: string | undefined
  function rejectOnce(state: ConversationState | undefined, path: string) {
    if (rejected || !state?.turns?.some(turn => turn.id === run.active.id && turn.state === "failed")) return
    rejected = path
    throw new Error("synthetic quota commit failure")
  }
  // Cover the same terminal state on the older split-write path as well.
  const store = Reflect.get(run.instance, "store") as { storage: KeyValueStorage }
  const direct = store.storage
  store.storage = {
    get: <T>(key: string) => direct.get<T>(key),
    delete: key => direct.delete(key),
    async put(key, value) {
      if (key === "state") rejectOnce(value as ConversationState, "direct")
      await direct.put(key, value)
    },
  }
  const guarded = new Proxy(ctx.storage, { get(target, key) {
    if (key === "transaction") return (write: (txn: DurableObjectTransaction) => Promise<unknown>) =>
      target.transaction(async txn => {
        const result = await write(txn)
        if (stage === "proof" && !rejected && await txn.get("quotaStopPending")) {
          rejected = "proof"
          throw new Error("synthetic quota proof failure")
        }
        if (stage === "terminal") rejectOnce(await txn.get<ConversationState>("state"), "transaction")
        return result
      })
    const value = Reflect.get(target, key, target)
    return typeof value === "function" ? value.bind(target) : value
  } })
  Object.defineProperty(ctx, "storage", { configurable: true, value: guarded })
  try {
    await run.renew()
    return rejected
  } finally {
    store.storage = direct
    if (original) Object.defineProperty(ctx, "storage", original)
    else Reflect.deleteProperty(ctx, "storage")
  }
}

it("recovers a rejected quota closure after restart without a second destroy", async () => {
  const name = "quota-commit-failure"
  const { id, hold } = await runInDurableObject(quotaStub(name), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const count = await stopCount()
    const rejected = await rejectTerminalWrite(run)
    expect({ rejected, ...await outcome(run, run.active.id, count) }).toEqual({
      ...unchanged, rejected: "transaction", destroys: 1,
    })
    expect(run.container).toMatchObject({ running: false, destroys: 1 })
    expect(await run.owner.leases.status()).toMatchObject({ desired: "held" })
    expect(hasRenewal(runtime)).toBe(true)
    expect(await runtime.storage.get("quotaStopPending")).toBeDefined()
    expect((await run.store.get()).blocked).toBeUndefined()
    expect(await stopCount()).toBe(count)
    await expectOpen(run)
    await expectHold(run)
    return { id: run.active.id, hold: run.hold }
  })
  await expect(runInDurableObject(quotaStub(name), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(quotaStub(name), async (instance, runtime) => {
    const { owner, container } = bindContainer(instance, false)
    await driveConversationJobs(instance, runtime.storage, ["lease:renew"])
    expect(container).toMatchObject({ running: false, destroys: 0, requests: 0 })
    expect(await runtime.storage.get("quotaStopPending")).toBeUndefined()
    expect(await owner.leases.status()).toBeUndefined()
    const store = new ConversationStore(runtime.storage)
    expect((await store.get()).budgetReservation).toEqual(hold)
    expect(await errors(store)).toMatchObject([{ event: { turnID: id } }])
    await expectReceipt(instance, id, "", "held")
  })
})

// Put a real writer in front of the cleanup writer after the refusal. Any
// ownership check made only before acquiring the lock will miss this change.
async function precedeStop(run: Fixture, change: () => Promise<void>) {
  const access = run.owner.runtimeAccess
  const exclusive = access.exclusive.bind(access)
  let queued = false
  const spy = vi.spyOn(access, "exclusive").mockImplementationOnce(task => {
    const first = exclusive(change)
    const second = exclusive(task)
    queued = access.exclusivePending > 0
    return Promise.all([first, second]).then(([, result]) => result)
  })
  try {
    await run.renew()
    expect(queued).toBe(true)
  } finally {
    spy.mockRestore()
  }
}

it("revalidates runtime ownership after acquiring the stop gate", async () => {
  await runInDurableObject(quotaStub("quota-lock"), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const before = await stopCount()
    const cache = runtimeCache(instance)
    await precedeStop(run, async () => { cache.recordProof("replacement", false) })
    expect(cache.generation).toBe("replacement")
    expect(await outcome(run, run.active.id, before)).toEqual({ ...unchanged, destroys: 0 })
    await expectOpen(run)
    await expectHold(run)
  })
})

it("does not consume a newer confirmed stop when a stale wake acquires the gate", async () => {
  await runInDurableObject(quotaStub("quota-newer-marker"), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const before = await stopCount()
    expect(await rejectTerminalWrite(run)).toBe("transaction")
    const original = await runtime.storage.get<{ token: string }>("quotaStopPending")
    expect(original?.token).toEqual(expect.any(String))
    const newer = { ...original, token: crypto.randomUUID() }
    await precedeStop(run, async () => {
      await runtime.storage.put("quotaStopPending", newer)
    })
    expect(await runtime.storage.get("quotaStopPending")).toEqual(newer)
    expect(await outcome(run, run.active.id, before)).toEqual({ ...unchanged, destroys: 1 })
    await expectOpen(run)
    await expectHold(run)
  })
})

it("consumes stale proof without applying its refusal to a live successor", async () => {
  const name = "quota-stale-restart"
  const next = await runInDurableObject(quotaStub(name), async (instance, runtime) => {
    const run = await setup(instance, runtime, false)
    expect(await rejectTerminalWrite(run)).toBe("transaction")
    expect(await runtime.storage.get("quotaStopPending")).toBeDefined()
    await run.store.transitionTurn(run.active.id, { state: "completed", finishedAt: Date.now() })
    return successor(run)
  })
  await expect(runInDurableObject(quotaStub(name), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(quotaStub(name), async (instance, runtime) => {
    const { owner, container } = bindContainer(instance, true)
    runtimeCache(instance).recordProof("successor", false)
    const count = await stopCount()
    const lease = await owner.leases.status()
    await driveConversationJobs(instance, runtime.storage, ["lease:renew"])
    const store = new ConversationStore(runtime.storage)
    expect(await runtime.storage.get("quotaStopPending")).toBeUndefined()
    expect(await store.get()).toMatchObject({ phase: "running", turnID: next.id, sessionID: next.sessionID })
    expect(await store.getTurn(next.id)).toEqual(next)
    expect(await errors(store)).toEqual([])
    expect(await owner.leases.status()).toEqual(lease)
    expect(hasRenewal(runtime)).toBe(true)
    expect(await stopCount()).toBe(count)
    expect(container).toMatchObject({ running: true, destroys: 0, requests: 0 })
  })
})

it.each(["session", "hold"])("does not orphan an active turn with a mismatched %s", async mismatch => {
  await runInDurableObject(quotaStub("quota-mismatch-" + mismatch), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const patch = mismatch === "session" ? { sessionID: "different" } : { reservationID: "different" }
    const active = await run.store.transitionTurn(run.active.id, patch)
    await run.renew()
    expect(run.container).toMatchObject({ running: false, destroys: 1, requests: 0 })
    expect(await run.owner.leases.status()).toBeUndefined()
    expect(await run.store.get()).toMatchObject({ phase: "running", turnID: run.active.id, blocked: stopped })
    expect((await run.store.get()).closedTurn).toBeUndefined()
    expect(await run.store.getTurn(run.active.id)).toEqual(active)
    expect(await errors(run.store)).toEqual([])
    await expectHold(run)
  })
})

it("preserves a completed reply, measured step and pending settlement after stopping", async () => {
  await runInDurableObject(quotaStub("quota-measured"), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const assistantMessageID = "assistant-measured"
    const amounts = { costUSD: 0.025, input: 100, output: 8 }
    const result = await settings().fetch("https://settings/usage", {
      method: "POST", body: JSON.stringify({
        conversationID: runtime.id.toString(), sessionID, assistantMessageID, sourceID: "measured-step",
        date: run.hold?.date, ...amounts,
      }),
    })
    expect(result.ok).toBe(true)
    const evidence = {
      phase: "settling" as const, turnID: run.active.id, sessionID,
      turnCompletion: { turnID: run.active.id, at: Date.now(), outcome: "completed" as const, sessionID, assistantMessageID },
      usageCursor: { sessionID, seq: 3 },
      usageTerminal: { sessionID, seq: 2, assistantMessageID },
      usageExecution: { sessionID, startedSeq: 1, latestStepSeq: 2, terminalSeq: 3, terminalOutcome: "succeeded" as const },
    }
    await run.store.patch(evidence)
    await run.store.appendEvent({ type: "assistant", turnID: run.active.id, text: "final answer" })
    await run.renew()
    expect(run.container).toMatchObject({ running: false, destroys: 1, requests: 0 })
    expect(await run.store.get()).toMatchObject(evidence)
    expect(await run.store.getTurn(run.active.id)).toEqual(run.active)
    expect(await errors(run.store)).toEqual([])
    await expectHold(run, [amounts])
    const url = "https://conversation/turns/" + run.active.id
    const status = await instance.fetch(new Request(url))
    const { turn } = await status.json<{ turn: Record<string, unknown> }>()
    expect(turn).toMatchObject({ state: "completed", accounting: { state: "held" }, output: { replay: "retained" } })
    expect(turn.failureReason).toBeUndefined()
    const reply = await instance.fetch(new Request(url + "/reply"))
    expect(await reply.json()).toEqual({ available: true, replay: "retained", reply: "final answer" })
  })
})

it("does not claim a committed stop when the confirmation proof itself was refused", async () => {
  await runInDurableObject(quotaStub("quota-proof-refused"), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const count = await stopCount()
    expect(await rejectTerminalWrite(run, "proof")).toBe("proof")
    expect(await runtime.storage.get("quotaStopPending")).toBeUndefined()
    expect(await outcome(run, run.active.id, count)).toEqual({ ...unchanged, destroys: 1 })
    await expectOpen(run)
    await expectHold(run)
  })
})

async function driveIdle(run: Fixture) {
  const intent = await run.runtime.storage.get<{ id: string; phase: string; generation: string }>("containerIdle")
  expect(intent).toMatchObject({ phase: "waiting", generation: "quota-original" })
  expect(run.owner.scheduler.capability.getPayload("container:idle")).toMatchObject({
    idleID: intent?.id, runtimeGeneration: intent?.generation,
  })
  const release = vi.spyOn(run.owner.leases, "releaseAfterStop")
  try {
    await driveConversationJobs(run.instance, run.runtime.storage, ["container:idle"], { idle: true })
    expect(release).not.toHaveBeenCalled()
  } finally {
    release.mockRestore()
  }
}

async function whileClosurePending(run: Fixture, access: "retry" | "context" | "idle") {
  const prepare = vi.spyOn(run.owner.readiness, "prepare")
  const acquire = vi.spyOn(run.owner.leases, "ensureHeld")
  const responses: number[] = []
  try {
    if (access === "retry") await driveConversationJobs(run.instance, run.runtime.storage, ["turn:observe"])
    else if (access === "idle") await driveIdle(run)
    else {
      const context = () => run.instance.fetch(new Request("https://conversation/context"))
      responses.push((await context()).status, (await context()).status)
    }
    return { prepare: prepare.mock.calls.length, acquire: acquire.mock.calls.length, responses }
  } finally {
    prepare.mockRestore()
    acquire.mockRestore()
  }
}

it.each(["retry", "context", "idle"] as const)("fences %s while the confirmed stop awaits commit", async access => {
  await runInDurableObject(quotaStub("quota-pending-" + access), async (instance, runtime) => {
    const run = await setup(instance, runtime)
    const count = await stopCount()
    const retry = {
      turnID: run.active.id, attempts: 1, afterMessageID: "failed-step",
      nextAttemptAt: Date.now() - 1, reason: "Service unavailable",
    }
    await run.store.patch({ turnRetry: retry })
    expect(await rejectTerminalWrite(run)).toBe("transaction")
    const proof = await runtime.storage.get("quotaStopPending")
    expect(proof).toBeDefined()
    const lease = await run.owner.leases.status()
    expect(lease).toMatchObject({ desired: "held", status: "pending", errorCode: "capacity" })
    // Even if capacity returns, a new borrow cannot supersede the pending stop.
    await setTenantQuotaPolicy(db(), scope.tenantID, { maxContainers: 2, usageUSDaily: 10 }, { now: Date.now() })
    const observed = await whileClosurePending(run, access)
    const current = await run.store.get()
    expect({
      ...observed, starts: run.container.starts, requests: run.container.requests,
      leaseChanged: (await run.owner.leases.status())?.status !== lease?.status,
      retryFailures: current.turnRetry?.promptFailures ?? 0, prompted: current.turnRetry?.promptedAt !== undefined,
    }).toEqual({
      prepare: 0, acquire: 0, responses: access === "context" ? [502, 502] : [],
      starts: 0, requests: 0, leaseChanged: false, retryFailures: 0, prompted: false,
    })
    expect(current.turnRetry).toEqual(retry)
    expect(await run.owner.leases.status()).toEqual(lease)
    expect(await runtime.storage.get("quotaStopPending")).toEqual(proof)
    expect(hasRenewal(runtime)).toBe(true)
    await expectOpen(run)
    await expectHold(run)
    await run.renew()
    expect(run.container).toMatchObject({ running: false, starts: 0, requests: 0, destroys: 1 })
    expect((await run.store.get()).turnRetry).toBeUndefined()
    expect(await runtime.storage.get("quotaStopPending")).toBeUndefined()
    expect(await run.owner.leases.status()).toBeUndefined()
    expect(await stopCount()).toBe(count + 1)
    expect(await errors(run.store)).toMatchObject([{ event: { turnID: run.active.id } }])
    await expectReceipt(instance, run.active.id, "", "held")
    await expectHold(run)
  })
})
