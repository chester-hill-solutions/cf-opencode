import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import { input, localName, sessionMessages, sessionRequest } from "../tests/fixtures/fetch-session"
import { accountingRuntime } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { assertNoAccountingWrite, qualificationLedger, qualifyReconnect } from "./helpers/qualification-ledger"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { exerciseQueuedCancellation } from "../tests/fixtures/queued-cancel-conformance"

it("Worker Fetch: ordinary queue → eviction → admission alarm → lost ACK → held then settled → reconnect", async () => {
  const tenant = "default"
  const agent = { tenantID: tenant, agentID: "default" }
  const stub = env.CONVERSATION.getByName(conversationKey(agent, localName))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const token = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const other = await issueTestTenantKey(env, tenantKeyScope("second"), ["conversations:read"])
  const send = (action: string, credential = token) => SELF.fetch(sessionRequest(tenant, credential, action, { body: input }))
  const rows = () => runInDurableObject(settings, (_, state) => state.storage.list({ limit: 1000 }))
  const updated = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(updated.ok).toBe(true)
  // Same transient maintenance gate as the standalone host. Never seed a queue or wake.
  await runInDurableObject(stub, instance => {
    const options: ConversationAdmissionsOptions = Reflect.get(Reflect.get(instance, "admissions"), "options")
    vi.spyOn(options.recovery, "pendingMaintenance").mockResolvedValueOnce(true)
  })
  const response = await send("messages")
  expect(response.status).toBe(202)
  const { turn, queue } = await response.json<{ turn: { id: string }; queue: { id: string } }>()
  const queued = await runInDurableObject(stub, async (_, { storage }) => {
    const state = await new ConversationStore(storage).get()
    expect(storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id = 'admission:retry'").toArray()).toHaveLength(1)
    expect(state.turns).toMatchObject([{ id: turn.id, state: "queued", queueID: queue.id }])
    expect(state.queue).toMatchObject([{ id: queue.id, turnID: turn.id }])
    expect(state.budgetReservation).toBeUndefined()
    return state.turns?.[0]
  })
  if (!queued) throw new Error("Missing queued turn")
  await evictDurableObject(stub)
  let answered = false
  const sdk = accountingRuntime(id => answered ? sessionMessages(tenant, id) : [], "lose-reply")
  const owner = await runInDurableObject(stub, async (instance, { storage, id }) => {
    instance.transport = sdk.transport
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
    const hold = (await new ConversationStore(storage).get()).budgetReservation
    if (!hold?.dispatched || !hold.date) throw new Error("Missing dated dispatch")
    return { conversationID: id.toString(), reservationID: hold.reservationID, date: hold.date }
  })
  qualificationLedger(await rows(), owner, "held")
  for (const phase of ["held", "settled"] as const) {
    answered = phase === "settled"
    const current = await runInDurableObject(stub, async (instance, { storage }) => {
      instance.transport = sdk.transport
      await driveConversationJobs(instance, storage, ["turn:observe"])
      const state = await new ConversationStore(storage).get()
      expect(state.turns).toHaveLength(1)
      if (phase === "settled") expect(state.budgetReservation).toBeUndefined()
      else expect(state.budgetReservation).toMatchObject({ reservationID: owner.reservationID, dispatched: true })
      expect(state.queue).toEqual([])
      return state.turns?.[0]
    })
    const inventory = await rows()
    const peer = await send("messages/replay", other)
    expect([403, 404]).toContain(peer.status)
    const events = await SELF.fetch(sessionRequest(tenant, token, "events", {
      headers: { "last-event-id": "0" },
    }))
    await qualifyReconnect({
      queued, current, owner, prompts: sdk.prompts, phase, inventory, peer,
      replay: await send("messages/replay"), retry: await send("messages"),
      status: await SELF.fetch(sessionRequest(tenant, token, "turns/" + turn.id)),
      events,
    })
    assertNoAccountingWrite(inventory, await rows())
  }
})

it("Worker Fetch: shared black-box control-only cancellation survives eviction without dispatch or spend", async () => {
  const tenant = "default"
  const name = localName + ":shared-cancel"
  const agent = { tenantID: tenant, agentID: "default" }
  const conversationID = conversationKey(agent, name)
  const stub = env.CONVERSATION.getByName(conversationID)
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const readerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:read"])
  const controlToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:control"])
  const sdk = accountingRuntime(() => [], "refuse-session")
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, instance => {
    instance.transport = sdk.transport
    const options: ConversationAdmissionsOptions = Reflect.get(Reflect.get(instance, "admissions"), "options")
    vi.spyOn(options.recovery, "pendingMaintenance").mockResolvedValueOnce(true)
  })
  const result = await exerciseQueuedCancellation({
    identity: { host: "worker", tenant, conversationID: stub.id.toString() },
    developerToken, readerToken, controlToken,
    submit: () => SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name })),
    cancel: (turnID, credential) => SELF.fetch(sessionRequest(tenant, credential,
      `turns/${turnID}/cancel`, { body: {}, name })),
    inspect: async turnID => {
      const state = await runInDurableObject(stub, async (_, { storage }) => {
        const saved = await new ConversationStore(storage).get()
        const admissionWake = storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id = 'admission:retry'").toArray().length > 0
        return { saved, admissionWake }
      })
      const rows = await runInDurableObject(settings, (_, authority) => authority.storage.list({ limit: 1000 }))
      const accountingRows = [...rows].filter(([key, value]) => {
        if (!/^(usage|reservation)(:|-)/.test(key)) return false
        if (value && typeof value === "object" && "conversationID" in value) {
          return value.conversationID === conversationID
        }
        return key.includes(conversationID)
      }).length
      return {
        turnState: state.saved.turns?.find(turn => turn.id === turnID)?.state,
        queueTurnIDs: (state.saved.queue ?? []).flatMap(entry => entry.turnID ? [entry.turnID] : []),
        admissionWake: state.admissionWake,
        accountingRows,
        providerPrompts: sdk.count(),
      }
    },
    restart: () => evictDurableObject(stub),
  })
  expect(result.identity).toEqual({ host: "worker", tenant, conversationID: stub.id.toString() })
})

it("Worker Fetch: queued receipt survives eviction, five offline failures or cancellation without dispatch", async () => {
  const name = localName + ":replace"
  const body = { ...input, replaceQueue: true }
  const scopes = await Promise.all(["default", "second"].map(async tenant => {
    const key = conversationKey({ tenantID: tenant, agentID: "default" }, name)
    const stub = env.CONVERSATION.getByName(key)
    const token = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
    return { tenant, stub, token }
  }))
  const ids = new Set<string>()
  for (const { tenant, stub, token } of scopes) {
    const send = (action: string, credential = token) => SELF.fetch(sessionRequest(tenant, credential, action, { body, name }))
    const other = scopes.find(scope => scope.tenant !== tenant)
    if (!other) throw new Error("Missing peer")
    const response = await send("messages")
    expect(response.status).toBe(202)
    const { turn, queue } = await response.json<{ turn: { id: string }; queue: { id: string } }>()
    ids.add(turn.id)
    const snapshot = () => runInDurableObject(stub, async (_, state) => {
      const saved = await new ConversationStore(state.storage).get()
      const jobs = state.storage.sql.exec("SELECT id, time, capability FROM cf_agents_jobs WHERE id = 'admission:retry'").toArray()
      return { jobs, turns: saved.turns, queue: saved.queue, hold: saved.budgetReservation, alarm: await state.storage.getAlarm() }
    })
    const committed = await snapshot()
    expect(committed.jobs).toHaveLength(1)
    expect(committed.turns).toMatchObject([{ id: turn.id, state: "queued" }])
    expect(committed.queue).toMatchObject([{ id: queue.id, turnID: turn.id }])
    expect(committed.hold).toBeUndefined()
    expect(committed.alarm).toBeTypeOf("number")
    const sdk = accountingRuntime(() => [], "refuse-session")
    const tick = () => runInDurableObject(stub, async (instance, state) => {
      instance.transport = sdk.transport
      await driveConversationJobs(instance, state.storage, ["admission:retry"], { queued: true })
    })
    const expectedState = tenant === "default" ? "failed" : "cancelled"
    if (tenant === "default") {
      await evictDurableObject(stub)
      const exhaust = async () => {
        for (let attempt = 1; attempt <= 5; attempt++) {
          const now = Date.now()
          vi.setSystemTime(now)
          await tick()
          const current = await snapshot()
          if (attempt === 5) {
            expect(current.turns).toMatchObject([{ id: turn.id, state: "failed", admissionFailure: "session_start_retry_limit" }])
            break
          }
          const due = now + 5000 * attempt
          expect(current.queue).toMatchObject([{ id: queue.id, turnID: turn.id, attempts: attempt, nextAttemptAt: due }])
          expect(current.queue?.[0]?.lastError).toContain("offline runtime unavailable")
          expect(current.turns).toMatchObject([{ id: turn.id, state: "queued" }])
          expect(current.hold).toBeUndefined()
          expect(current.jobs).toMatchObject([{ id: "admission:retry", capability: "conversation-jobs", time: due }])
          expect(current.alarm).toBe(due)
          vi.setSystemTime(due)
        }
      }
      try { await exhaust() } finally { vi.useRealTimers() }
    } else {
      const reader = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:read"])
      for (const credential of [token, reader]) {
        const refused = await SELF.fetch(sessionRequest(tenant, credential,
          `turns/${turn.id}/cancel`, { body: {}, name }))
        expect(refused.status).not.toBe(202)
        expect((await snapshot()).turns).toMatchObject([{ id: turn.id, state: "queued" }])
      }
      const control = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:control"])
      const cancelled = await SELF.fetch(sessionRequest(tenant, control, `turns/${turn.id}/cancel`, { body: {}, name }))
      expect(cancelled.status).toBe(202)
      await cancelled.text()
      await evictDurableObject(stub)
    }
    await tick()
    expect(sdk.count()).toBe(0)
    const stable = await snapshot()
    expect(stable).toMatchObject({ turns: [{ id: turn.id, state: expectedState }], queue: [], jobs: [], hold: undefined })

    expect([403, 404]).toContain((await send("messages/replay", other.token)).status)
    for (const path of ["messages/replay", "messages"]) {
      const replay = await send(path)
      expect(await replay.json()).toMatchObject({ replayed: true, turn: { id: turn.id, state: expectedState } })
    }
    expect(await snapshot()).toEqual(stable)
  }
  expect(ids.size).toBe(2)
})
