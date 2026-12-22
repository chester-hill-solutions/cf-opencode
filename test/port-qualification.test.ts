import { workflowLine } from "../bench/hybrid/conformance/workflow-report"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { expect, inject, it, vi } from "vitest"
import type { ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationStore } from "../src/state"
import type { ConversationEvent } from "../src/events"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import { input, localName, sessionMessages, sessionRequest } from "../tests/fixtures/fetch-session"
import { accountingRuntime } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { assertNoAccountingWrite, qualificationLedger, qualifyReconnect, scopedAccountingRows, approvalLedger, verifyPublicStatus } from "./helpers/qualification-ledger"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { exerciseQueuedCancellation } from "../tests/fixtures/queued-cancel-conformance"
import { exerciseExpiredPermission } from "../tests/fixtures/permission-expired-conformance"
import { exerciseLostAckPermission } from "../tests/fixtures/permission-lost-ack-conformance"
import { exercisePermissionOnce } from "../tests/fixtures/permission-once-conformance"
import { exerciseTurnList } from "../tests/fixtures/turn-list-conformance"
import { exerciseEventReconnect } from "../tests/fixtures/event-reconnect-conformance"
import { exerciseQueueRestartDrain } from "../tests/fixtures/queue-restart-drain-conformance"
import { exerciseBudgetRace } from "../tests/fixtures/budget-race-conformance"

it("Worker Fetch: shared daily budget admits one concurrent conversation and refuses the other", async () => {
  const tenant = "default"
  const agent = { tenantID: tenant, agentID: "budget-race" }
  const names = [localName + ":budget-race:0", localName + ":budget-race:1"] as const
  const scopes = names.map(name => {
    const stub = env.CONVERSATION.getByName(conversationKey(agent, name))
    return { name, stub, sdk: accountingRuntime(() => []) }
  })
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant, agent.agentID), ["conversations:submit"])
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 0.1 }),
  })
  expect(configured.ok).toBe(true)
  await Promise.all(scopes.map(({ stub, sdk }) =>
    runInDurableObject(stub, instance => { instance.transport = sdk.transport })))

  const first = scopes[0]
  if (!first) throw new Error("Missing budget contender")
  const result = await exerciseBudgetRace({
    identity: { host: "worker", tenant, conversationID: first.stub.id.toString() },
    submit: index => {
      const scope = scopes[index]
      if (!scope) throw new RangeError("Unknown budget-race conversation")
      return SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name: scope.name, agentID: agent.agentID }))
    },
    inspect: async index => {
      const scope = scopes[index]
      if (!scope) throw new RangeError("Unknown budget-race conversation")
      const state = await runInDurableObject(scope.stub, (_, { storage }) => new ConversationStore(storage).get())
      const rows = await runInDurableObject(settings, (_, authority) => authority.storage.list({ limit: 1000 }))
      return {
        conversationID: scope.stub.id.toString(),
        promptIDs: [...scope.sdk.prompts],
        state,
        rows,
      }
    },
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, result))
  expect(result.identity).toEqual({ host: "worker", tenant, conversationID: first.stub.id.toString() })
})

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

it("Worker Fetch: shared keyed queue drains from durable alarm after eviction once per tenant", async () => {
  const tenants = ["default", "second"] as const
  const name = localName + ":queue-drain"
  const secondAgent = { tenantID: "second", agentID: "queue-drain" }
  const agentFor = (tenant: string) => tenant === "default" ? { tenantID: tenant, agentID: "default" } : secondAgent
  await seedTenantBinding(env, { teamID: "TQUEUE", channelID: "CQUEUE", agent: secondAgent, tenantName: "Queue drain" })
  const scopes = await Promise.all(tenants.map(async tenant => {
    const agent = agentFor(tenant)
    const key = conversationKey(agent, name)
    const scope = {
      tenant, key,
      stub: env.CONVERSATION.getByName(key),
      settings: env.SETTINGS.getByName(agentSettingsName(agent)),
      developerToken: await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"]),
      readerToken: await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:read"]),
      sdk: accountingRuntime(() => [], "capacity"),
    }
    const configured = await scope.settings.fetch("https://settings/put", {
      method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
    })
    expect(configured.ok).toBe(true)
    await runInDurableObject(scope.stub, instance => { instance.transport = scope.sdk.transport })
    return scope
  }))
  const scope = (tenant: string) => {
    const found = scopes.find(item => item.tenant === tenant)
    if (!found) throw new Error("Missing queue drain scope")
    return found
  }
  const result = await exerciseQueueRestartDrain({
    identity: { host: "worker", tenant: "default", conversationID: scope("default").stub.id.toString() },
    tenants,
    conversationID: tenant => scope(tenant).stub.id.toString(),
    credentials: tenant => ({
      developer: scope(tenant).developerToken,
      reader: scope(tenant).readerToken,
      foreign: scope(tenant === "default" ? "second" : "default").developerToken,
    }),
    submit: (tenant, body) => SELF.fetch(sessionRequest(tenant, scope(tenant).developerToken, "messages", {
      body, name, agentID: agentFor(tenant).agentID,
    })),
    inspect: async (tenant, turnID) => {
      const current = scope(tenant)
      const state = await runInDurableObject(current.stub, async (_, { storage }) => {
        const saved = await new ConversationStore(storage).get()
        const admissionWake = storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id = 'admission:retry'").toArray().length > 0
        return { saved, admissionWake }
      })
      const turn = state.saved.turns?.find(item => item.id === turnID)
      const rows = await runInDurableObject(current.settings, (_, authority) => authority.storage.list({ limit: 1000 }))
      return {
        turn: turn ? {
          id: turn.id, state: turn.state, digest: turn.digest, queueID: turn.queueID,
          reservationID: turn.reservationID, sessionID: turn.sessionID,
        } : undefined,
        queueTurnIDs: (state.saved.queue ?? []).flatMap(entry => entry.turnID ? [entry.turnID] : []),
        admissionWake: state.admissionWake,
        promptIDs: [...current.sdk.prompts],
        rows,
      }
    },
    turn: (tenant, turnID, credential) => SELF.fetch(sessionRequest(tenant, credential,
      "turns/" + encodeURIComponent(turnID), { name, agentID: agentFor(tenant).agentID })),
    replay: (tenant, credential, body) => SELF.fetch(sessionRequest(tenant, credential,
      "messages/replay", { body, name, agentID: agentFor(tenant).agentID })),
    retry: (tenant, credential, body) => SELF.fetch(sessionRequest(tenant, credential,
      "messages", { body, name, agentID: agentFor(tenant).agentID })),
    events: (tenant, credential) => SELF.fetch(sessionRequest(tenant, credential,
      "events", { name, agentID: agentFor(tenant).agentID, headers: { "last-event-id": "0" } })),
    async restart() {
      for (const current of scopes) {
        await expect(runInDurableObject(current.stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
        current.stub = env.CONVERSATION.getByName(current.key)
        const next = accountingRuntime(promptID => sessionMessages(current.tenant, promptID))
        next.prompts.push(...current.sdk.prompts)
        current.sdk = next
        await runInDurableObject(current.stub, instance => { instance.transport = next.transport })
      }
    },
    async drive() {
      for (const current of scopes) {
        await runInDurableObject(current.stub, async (instance, { storage }) => {
          instance.transport = current.sdk.transport
          for (let attempt = 0; attempt < 6; attempt++) {
            const pending = storage.sql.exec<{ id: string }>(
              "SELECT id FROM cf_agents_jobs WHERE capability = 'conversation-jobs' AND id IN ('admission:retry', 'turn:observe')",
            ).toArray().map(row => row.id)
            const ids = [...new Set(pending)] as Array<"admission:retry" | "turn:observe">
            if (!ids.length) break
            await driveConversationJobs(instance, storage, ids, { queued: true })
          }
        })
      }
    },
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, result))
  expect(result.identity).toEqual({ host: "worker", tenant: "default", conversationID: scope("default").stub.id.toString() })
}, 20_000)
it("Worker Fetch: shared black-box control-only cancellation survives eviction without dispatch or spend", async () => {
  const tenant = "default"
  const name = localName + ":shared-cancel"
  const agent = { tenantID: tenant, agentID: "default" }
  const stub = env.CONVERSATION.getByName(conversationKey(agent, name))
  const conversationID = stub.id.toString()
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
      return {
        turnState: state.saved.turns?.find(turn => turn.id === turnID)?.state,
        queueTurnIDs: (state.saved.queue ?? []).flatMap(entry => entry.turnID ? [entry.turnID] : []),
        admissionWake: state.admissionWake,
        accountingRows: scopedAccountingRows(rows, conversationID).size,
        providerPrompts: sdk.count(),
      }
    },
    restart: () => evictDurableObject(stub),
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, result))
  expect(result.identity).toEqual({ host: "worker", tenant, conversationID })
})

it("Worker Fetch: shared public one-time permission approval uses the SDK poll and settles after restart", async () => {
  const tenant = "default"
  const name = localName + ":permission-once"
  const agent = { tenantID: tenant, agentID: "default" }
  let stub = env.CONVERSATION.getByName(conversationKey(agent, name))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const permission = { id: "req_once", sessionID: "ses_1", action: "fixture.read", resources: [input.text] }
  let approved = false
  const sdk = accountingRuntime(promptID => approved ? sessionMessages(tenant, promptID) : [
    { id: promptID, type: "user", content: [{ type: "text", text: input.text }] },
    { id: "tool-step", type: "assistant", finish: "tool-calls", cost: 0,
      tokens: { input: 1, output: 1 }, content: [{ type: "text", text: "waiting for approval" }] },
  ], undefined, { ...permission, approved: () => approved, onReply: decision => { approved = decision === "once" } })
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const approvalToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:control"])
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
  let turnID = ""
  const observe = () => runInDurableObject(stub, async (instance, { storage }) => {
    instance.transport = sdk.transport
    await driveConversationJobs(instance, storage, ["turn:observe"])
    return new ConversationStore(storage).get()
  })
  const inspect = async () => {
    const state = await runInDurableObject(stub, (_, { storage }) => new ConversationStore(storage).get())
    const turn = state.turns?.find(item => item.id === turnID)
    const rows = await runInDurableObject(settings, (_, authority) => authority.storage.list({ limit: 1000 }))
    const receipts = await runInDurableObject(stub, (_, { storage }) => storage.list({ prefix: "permissionDecision:", limit: 1000 }))
    expect([...receipts.values()]).toMatchObject([{
      turnID, requestID: permission.id, sessionID: permission.sessionID, decision: "allow_once", outcome: "sent",
    }])
    return {
      turnState: turn?.state ?? "missing", ...approvalLedger(rows, stub.id.toString(), turn),
      decisionReceipts: receipts.size, providerPrompts: sdk.count(), replies: sdk.replies(), liveGets: sdk.liveGets(),
    }
  }
  const scenario = await exercisePermissionOnce({
    readerToken: await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:read"]),
    foreignToken: await issueTestTenantKey(env, tenantKeyScope("second"), ["conversations:read"]),
    reply: token => SELF.fetch(sessionRequest(tenant, token, "turns/" + encodeURIComponent(turnID) + "/reply", { name })),
    identity: { host: "worker", tenant, conversationID: stub.id.toString() },
    developerToken, approvalToken,
    submit: async () => {
      const response = await SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name }))
      const receipt = await response.clone().json() as { turn?: { id?: string } }
      turnID = receipt.turn?.id ?? ""
      return response
    },
    async waitForSdkPolledPermission() {
      for (let attempt = 0; attempt < 8; attempt++) {
        const state = await observe()
        if (state.pending?.[permission.id] === permission.sessionID) return permission
      }
      throw new Error("SDK permission polling did not persist the live request")
    },
    approve: (id, token, body) => SELF.fetch(sessionRequest(tenant, token,
      `permissions/${id}`, { body, name })),
    async waitForSettledUsage() {
      for (let attempt = 0; attempt < 8; attempt++) {
        const state = await observe()
        if (state.turns?.find(turn => turn.id === turnID)?.state === "completed") return inspect()
      }
      throw new Error("Original turn did not settle")
    },
    async restart() {
      await expect(runInDurableObject(stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
      stub = env.CONVERSATION.getByName(conversationKey(agent, name))
      await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
    },
    async inspectAfterRestart() {
      await verifyPublicStatus(turnID, "settled", await SELF.fetch(sessionRequest(tenant, developerToken, "turns/" + turnID, { name })))
      return inspect()
    },
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, scenario))
  expect(scenario.identity.conversationID).toBe(stub.id.toString())
})

it("Worker Fetch: shared expired permission clears pending then returns unknown without reply or settlement", async () => {
  const tenant = "default"
  const name = localName + ":permission-expired"
  const agent = { tenantID: tenant, agentID: "default" }
  let stub = env.CONVERSATION.getByName(conversationKey(agent, name))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const permission = { id: "req_expired", sessionID: "ses_1", action: "fixture.read", resources: [input.text] }
  let expired = false
  const sdk = accountingRuntime(promptID => [
    { id: promptID, type: "user", content: [{ type: "text", text: input.text }] },
    { id: "tool-step", type: "assistant", finish: "tool-calls", cost: 0,
      tokens: { input: 1, output: 1 }, content: [{ type: "text", text: "waiting for approval" }] },
  ], undefined, { ...permission, approved: () => false, expired: () => expired, onReply: () => {} })
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const approvalToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:control"])
  const foreignToken = await issueTestTenantKey(env, tenantKeyScope("second"), ["conversations:control"])
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
  let turnID = ""
  const observe = () => runInDurableObject(stub, async (instance, { storage }) => {
    instance.transport = sdk.transport
    await driveConversationJobs(instance, storage, ["turn:observe"])
    return new ConversationStore(storage).get()
  })
  const scenario = await exerciseExpiredPermission({
    identity: { host: "worker", tenant, conversationID: stub.id.toString() },
    developerToken, approvalToken, foreignToken,
    submit: async () => {
      const response = await SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name }))
      const receipt = await response.clone().json() as { turn?: { id?: string } }
      turnID = receipt.turn?.id ?? ""
      return response
    },
    async waitForSdkPolledPermission() {
      for (let attempt = 0; attempt < 8; attempt++) {
        const state = await observe()
        if (state.pending?.[permission.id] === permission.sessionID) return permission
      }
      throw new Error("SDK permission polling did not persist the live request")
    },
    expireProvider: () => { expired = true },
    approve: (id, token, body) => SELF.fetch(sessionRequest(tenant, token,
      `permissions/${id}`, { body, name })),
    inspect: async requestID => {
      const state = await runInDurableObject(stub, (_, { storage }) => new ConversationStore(storage).get())
      const rows = await runInDurableObject(settings, (_, authority) => authority.storage.list({ limit: 1000 }))
      const scoped = scopedAccountingRows(rows, stub.id.toString())
      const receipts = await runInDurableObject(stub, (_, { storage }) => storage.list({ prefix: "permissionDecision:", limit: 1000 }))
      const matching = [...receipts.values()].filter(value => {
        if (!value || typeof value !== "object" || !("requestID" in value)) return false
        return value.requestID === requestID
      })
      const turn = state.turns?.find(item => item.id === turnID)
      return {
        pending: state.pending?.[requestID],
        receiptsForRequest: matching.length,
        blockedNotPendingReceipts: matching.filter(value =>
          !!value && typeof value === "object" && "outcome" in value && value.outcome === "blocked" &&
          "reasonCode" in value && value.reasonCode === "not_pending").length,
        providerPrompts: sdk.count(),
        providerReplies: sdk.replies(),
        usageRows: [...scoped.keys()].filter(key => key.startsWith("usage:")).length,
        settledReservations: [...scoped.keys()].filter(key => key.startsWith("reservation-retired:")).length,
        turnSettled: turn?.state === "completed",
      }
    },
    async restart() {
      await expect(runInDurableObject(stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
      stub = env.CONVERSATION.getByName(conversationKey(agent, name))
      await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
    },
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, scenario))
  expect(scenario.identity.conversationID).toBe(stub.id.toString())
})

it("Worker Fetch: shared lost approval acknowledgement clears pending on typed-missing duplicate", async () => {
  const tenant = "default"
  const name = localName + ":permission-lost-ack"
  const agent = { tenantID: tenant, agentID: "default" }
  let stub = env.CONVERSATION.getByName(conversationKey(agent, name))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const permission = { id: "req_lost", sessionID: "ses_1", action: "fixture.read", resources: [input.text] }
  let missing = false
  const sdk = accountingRuntime(promptID => [
    { id: promptID, type: "user", content: [{ type: "text", text: input.text }] },
    { id: "tool-step", type: "assistant", finish: "tool-calls", cost: 0,
      tokens: { input: 1, output: 1 }, content: [{ type: "text", text: "waiting for approval" }] },
  ], undefined, {
    ...permission, approved: () => false, expired: () => missing,
    onReply: () => { missing = true }, loseReply: () => true,
  })
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const approvalToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:control"])
  const foreignToken = await issueTestTenantKey(env, tenantKeyScope("second"), ["conversations:control"])
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
  let turnID = ""
  const observe = () => runInDurableObject(stub, async (instance, { storage }) => {
    instance.transport = sdk.transport
    await driveConversationJobs(instance, storage, ["turn:observe"])
    return new ConversationStore(storage).get()
  })
  const scenario = await exerciseLostAckPermission({
    identity: { host: "worker", tenant, conversationID: stub.id.toString() },
    developerToken, approvalToken, foreignToken,
    submit: async () => {
      const response = await SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name }))
      const receipt = await response.clone().json() as { turn?: { id?: string } }
      turnID = receipt.turn?.id ?? ""
      return response
    },
    async waitForSdkPolledPermission() {
      for (let attempt = 0; attempt < 8; attempt++) {
        const state = await observe()
        if (state.pending?.[permission.id] === permission.sessionID) return permission
      }
      throw new Error("SDK permission polling did not persist the live request")
    },
    approve: (id, token, body) => SELF.fetch(sessionRequest(tenant, token,
      `permissions/${id}`, { body, name })),
    inspect: async requestID => {
      const state = await runInDurableObject(stub, (_, { storage }) => new ConversationStore(storage).get())
      const rows = await runInDurableObject(settings, (_, authority) => authority.storage.list({ limit: 1000 }))
      const scoped = scopedAccountingRows(rows, stub.id.toString())
      const receipts = await runInDurableObject(stub, (_, { storage }) => storage.list({ prefix: "permissionDecision:", limit: 1000 }))
      const matching = [...receipts.values()].filter(value => {
        if (!value || typeof value !== "object" || !("requestID" in value)) return false
        return value.requestID === requestID
      })
      const turn = state.turns?.find(item => item.id === turnID)
      return {
        pending: state.pending?.[requestID],
        receiptsForRequest: matching.length,
        unknownDispatchReceipts: matching.filter(value =>
          !!value && typeof value === "object" && "outcome" in value && value.outcome === "unknown" &&
          "reasonCode" in value && value.reasonCode === "dispatch_unknown").length,
        blockedNotPendingReceipts: matching.filter(value =>
          !!value && typeof value === "object" && "outcome" in value && value.outcome === "blocked" &&
          "reasonCode" in value && value.reasonCode === "not_pending").length,
        providerPrompts: sdk.count(),
        providerReplies: sdk.replies(),
        usageRows: [...scoped.keys()].filter(key => key.startsWith("usage:")).length,
        settledReservations: [...scoped.keys()].filter(key => key.startsWith("reservation-retired:")).length,
        turnSettled: turn?.state === "completed",
      }
    },
    async restart() {
      await expect(runInDurableObject(stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
      stub = env.CONVERSATION.getByName(conversationKey(agent, name))
      await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
    },
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, scenario))
  expect(scenario.identity.conversationID).toBe(stub.id.toString())
})

it("Worker Fetch: shared authenticated read-only turn list survives restart without dispatch", async () => {
  const tenant = "default"
  const name = localName + ":turn-list"
  const agent = { tenantID: tenant, agentID: "default" }
  let stub = env.CONVERSATION.getByName(conversationKey(agent, name))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const readerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:read"])
  const foreignToken = await issueTestTenantKey(env, tenantKeyScope("second"), ["conversations:read"])
  const sdk = accountingRuntime(promptID => sessionMessages(tenant, promptID))
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
  const result = await exerciseTurnList({
    identity: { host: "worker", tenant, conversationID: stub.id.toString() },
    developerToken, readerToken, foreignToken,
    submit: () => SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name })),
    list: credential => SELF.fetch(sessionRequest(tenant, credential, "turns", { name })),
    missing: () => SELF.fetch(sessionRequest(tenant, readerToken, "turns/not-a-turn", { name })),
    restart: async () => {
      await expect(runInDurableObject(stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
      stub = env.CONVERSATION.getByName(conversationKey(agent, name))
      await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
    },
    prompts: sdk.count,
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, result))
  expect(result.identity.conversationID).toBe(stub.id.toString())
})

it("Worker Fetch: shared SSE reconnect preserves exact replay, retention reset and read isolation", async () => {
  const tenant = "default"
  const name = localName + ":event-reconnect"
  const agent = { tenantID: tenant, agentID: "default" }
  let stub = env.CONVERSATION.getByName(conversationKey(agent, name))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const developerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
  const readerToken = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:read"])
  const foreignToken = await issueTestTenantKey(env, tenantKeyScope("second"), ["conversations:read"])
  const sdk = accountingRuntime(promptID => sessionMessages(tenant, promptID))
  const configured = await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
  const result = await exerciseEventReconnect({
    identity: { host: "worker", tenant, conversationID: stub.id.toString() },
    developerToken, readerToken, foreignToken,
    submit: () => SELF.fetch(sessionRequest(tenant, developerToken, "messages", { body: input, name })),
    emit: events => runInDurableObject(stub, async instance => {
      const deliver = Reflect.get(instance, "deliver") as (event: ConversationEvent) => Promise<void>
      for (const event of events) await deliver.call(instance, event)
    }),
    events: (credential, cursor) => SELF.fetch(sessionRequest(tenant, credential, "events", {
      name, headers: cursor === undefined ? undefined : { "last-event-id": cursor },
    })),
    restart: async () => {
      await expect(runInDurableObject(stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
      stub = env.CONVERSATION.getByName(conversationKey(agent, name))
      await runInDurableObject(stub, instance => { instance.transport = sdk.transport })
    },
    inspect: async () => {
      const rows = await runInDurableObject(settings, (_, authority) => authority.storage.list({ limit: 1000 }))
      const scoped = scopedAccountingRows(rows, stub.id.toString())
      return {
        providerPrompts: sdk.count(),
        accounting: JSON.stringify([...scoped.entries()].sort(([left], [right]) => left.localeCompare(right))),
      }
    },
  })
  const run = inject("editRun")
  if (run) console.log(workflowLine(run, result))
  expect(result.identity.conversationID).toBe(stub.id.toString())
}, 20_000)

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
