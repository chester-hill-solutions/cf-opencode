import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { openStandaloneFetch } from "../scripts/standalone-fetch"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { setStandaloneLedgerBarrierHooksForTests } from "../scripts/standalone-workspace-ledger"
import { bindTurnDeadlineClock } from "../src/conversation/turn-deadline-clock"
import { routeFetch, type RequestTrace } from "../src/fetch-router"
import { usageLogResponse } from "../test/helpers/usage-log"
import { makeClient } from "../src/opencode"
import { RATE_LIMIT_MAX } from "../src/rate-limit"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { ConversationStore, type ConversationState } from "../src/state"
import { conversationKey } from "../src/tenancy"
import type { TurnDeadlinePreview } from "../src/turn-deadline"
import { newTurn, type TurnRecord } from "../src/turns"
import { agentSettingsName, type SettingsHandle } from "../src/vault"
import { input, localName, origin, responseReader, sessionRequest } from "./fixtures/fetch-session"

const tenants = ["default", "second"]
const agent = (tenantID: string) => ({ tenantID, agentID: "default" })
const address = (tenant: string) => conversationKey(agent(tenant), localName)
const writer = (tenant: string) => "developer-" + tenant
const reader = (tenant: string) => "reader-" + tenant
const pending = async () => false

async function fixture(controlToken?: string, maintenance = pending, permission?: (path: string) => Response | Promise<Response>) {
  const directory = await mkdtemp(join(tmpdir(), "fetch-session-"))
  await provisionStandaloneConversationStorage(directory)
  const settings = new Map<string, SettingsHandle>()
  const stores = new Map<string, Awaited<ReturnType<typeof openStandaloneConversationStorage>>>()
  const prompts: string[] = []
  const second = Promise.withResolvers<void>()
  const traces: RequestTrace[] = []
  for (const tenant of tenants) {
    const name = agentSettingsName(agent(tenant))
    const ledger = await openStandaloneConversationStorage(directory, name)
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    stores.set(name, ledger)
    stores.set(address(tenant), await openStandaloneConversationStorage(directory, address(tenant)))
    settings.set(name, {
      async fetch(url, init) {
        return await handleSettingsAccountingRequest(new Request(String(url), init), {
          transaction: run => ledger.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
        }, {}) ?? new Response(null, { status: 404 })
      },
    })
  }
  const finished = new Set<string>()
  const bindings = tenants.map(tenant => ({
    permissionToken: permission && tenant === "default" ? "once-only" : undefined,
    controlToken: tenant === "default" ? controlToken : undefined,
    agent: agent(tenant), localName, developerToken: writer(tenant), readerToken: reader(tenant),
    session: {
      stateDirectory: directory, workspaceDirectory: directory,
      observation: {
        client: () => makeClient(async url => {
          const path = new URL(url instanceof Request ? url.url : url).pathname
          if (permission && path.includes("/permission")) return permission(path)
          if (path.endsWith("/permission")) return Response.json({ data: [] })
          const done = finished.has(tenant)
          const messages = [
            { id: "user", type: "user", content: [{ type: "text", text: input.text }] },
            { id: "answer", type: "assistant", finish: done ? "stop" : "tool-calls", cost: 0.01,
              tokens: { input: 2, output: 1 }, content: [{ type: "text", text: tenant + (done ? " final" : " progress") }] },
          ]
          if (path.endsWith("/log")) return usageLogResponse(url, "ses_fixture", messages)
          if (path.endsWith("/context")) return Response.json({ data: messages })
          throw new Error("Unexpected session request")
        }),
        verifyWorkspace: async () => true,
      },
      openCode: {
        async createSession() { return { id: "ses_fixture" } },
        async getSession(id: string) { return { id } },
        async context() { return [] },
        async prompt(_id: string, _text: string, options: { id: string }) {
          prompts.push(options.id)
          if (prompts.length === 2) second.resolve()
          return { accepted: true }
        },
      },
      async beforeDispatch() {},
      recovery: { pendingMaintenance: maintenance, active: () => false, pumping: () => false, pendingUpgrade: pending,
        providerRepairPending: pending, workspacePending: pending, upgradePending: pending },
    },
  }))
  const options = { origin, bindings, settings, trace: (entry: RequestTrace) => { traces.push(entry) } }
  let host = await openStandaloneFetch(options)
  return {
    directory, prompts, traces, options, secondPrompt: second.promise,
    store(name: string) {
      const store = stores.get(name)
      if (!store) throw new Error("Missing test scope")
      return store
    },
    fetch: (request: Request) => host.fetch(request),
    emit(tenant: string, text: string) {
      const deliver = host.delivery(address(tenant))
      if (!deliver) throw new Error("Missing delivery")
      return deliver({ type: "assistant", text })
    },
    finished,
    async restart() {
      await host.close()
      host = await openStandaloneFetch(options)
    },
    async close() {
      await host.close()
      await Promise.all([...stores.values()].map(store => store.close()))
      await rm(directory, { recursive: true, force: true })
    },
  }
}

async function replayText(response: Response) {
  expect(response.headers.get("content-type")).toBe("text/event-stream")
  const stream = responseReader(response)
  let text = ""
  try {
    while (!text.includes(": connected")) {
      const chunk = await stream.read()
      if (chunk.done) throw new Error("Disconnected before replay")
      text += new TextDecoder().decode(chunk.value)
    }
    return text
  } finally { await stream.cancel() }
}

test("one lost receipt per tenant survives reopen on the same actor as the wake and scoped hold", async () => {
  const host = await fixture()
  try {
    const before = await Promise.all(tenants.map(async tenant => {
      const lost = await host.fetch(sessionRequest(tenant, writer(tenant), "messages", { body: input }))
      expect(lost.status).toBe(200)
      await lost.arrayBuffer()
      const handle = host.store(address(tenant))
      const state = await new ConversationStore(handle.storage).get()
      expect(state.turns).toHaveLength(1)
      const wake = await handle.transaction(tx => standaloneSessionJobs(tx).pending())
      expect(wake.map(job => job.kind)).toContain("turn:observe")
      await host.emit(tenant, "first")
      await host.emit(tenant, tenant + " reply")
      if (tenant === "second") await host.emit(tenant, "extra")
      return { id: state.turnID, wake, reservation: state.budgetReservation?.reservationID }
    }))
    expect(new Set(before.map(entry => entry.id)).size).toBe(2)
    expect(new Set(before.map(entry => entry.reservation)).size).toBe(2)
    await host.restart()
    await Promise.all(tenants.map(async (tenant, i) => {
      const original = before[i]
      if (!original) throw new Error("Missing original submission")
      const get = (action: string, body?: unknown, headers?: Record<string, string>) =>
        host.fetch(sessionRequest(tenant, reader(tenant), action, { body, headers }))
      const recovered = await get("messages/replay", input)
      expect(recovered.status).toBe(200)
      const receipt = await recovered.json() as { turn: { id: string } }
      expect(receipt).toMatchObject({ replayed: true, turn: { id: original.id } })
      const turn = receipt.turn.id
      expect(await (await get("turns/" + turn)).json()).toMatchObject({ turn: { id: turn } })
      expect((await get("turns/" + before[1 - i]?.id)).status).toBe(404)
      expect((await get("messages/replay", { ...input, idempotencyKey: "missing" })).status).toBe(410)
      expect((await get("messages/replay", { ...input, text: "changed" })).status).toBe(409)
      const retry = await host.fetch(sessionRequest(tenant, writer(tenant), "messages", { body: input }))
      expect(await retry.json()).toMatchObject({ replayed: true, turn: { id: turn } })
      const log = await replayText(await get("events", undefined, { "last-event-id": "1" }))
      expect(log).toContain("id: 2\nevent: assistant")
      expect(log).toContain(tenant + " reply")
      expect(log).toContain(`"turnID":"${turn}"`)
      expect(log).not.toContain("first")
      expect(log.includes("id: 3")).toBe(tenant === "second")
      const settings = host.store(agentSettingsName(agent(tenant)))
      const holds = await settings.transaction(tx => tx.list({ prefix: "reservation:" }))
      expect([...holds.values()]).toEqual([expect.objectContaining({
        conversationID: address(tenant), reservationID: original.reservation, costUSD: 0.1,
      })])
      const handle = host.store(address(tenant))
      expect(await handle.transaction(tx => standaloneSessionJobs(tx).pending())).toEqual(original.wake)
      expect((await new ConversationStore(handle.storage).get()).turns?.map(item => item.id)).toEqual([turn])
    }))
    expect(host.prompts.sort()).toEqual(before.map(entry => "msg_" + entry.reservation).sort())
  } finally { await host.close() }
})

test("only a matching expired permission clears pending state through restart", async () => {
  const request = { id: "req_pending", sessionID: "ses_fixture", action: "fixture.read", resources: ["a"] }
  let missing = ""
  let replies = 0
  const host = await fixture("cancel-only", pending, path => {
    if (path.endsWith("/permission")) return Response.json({ data: missing === request.id ? [] : [request] })
    if (path.endsWith("/reply")) replies++
    if (!missing) throw Error("Transient lookup failure")
    return Response.json({ _tag: "PermissionNotFoundError", requestID: missing, message: "gone" }, { status: 404 })
  })
  try {
    const decide = (id = request.id) => host.fetch(sessionRequest("default", "once-only", "permissions/" + id, { body: { decision: "once" } }))
    expect((await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))).ok).toBe(true)
    await observeOnRestart(host)
    const handle = host.store(address("default"))
    const store = new ConversationStore(handle.storage)
    for (const id of ["", "req_other"]) {
      missing = id
      expect((await decide()).status).toBe(503)
      expect(await store.peekPermission(request.id)).toBe(request.sessionID)
    }
    missing = request.id
    const expired = await decide()
    expect(expired.status).toBe(409)
    expect(await expired.json()).toEqual({ error: "not_pending" })
    await host.restart()
    expect(await store.peekPermission(request.id)).toBeUndefined()
    for (const id of [request.id, "req_never"]) {
      const retry = await decide(id)
      expect(retry.status).toBe(404)
      expect(await retry.json()).toEqual({ ok: false, error: "unknown request" })
    }
    expect(await store.peekPermission(request.id)).toBeUndefined()
    expect(replies).toBe(0)
    const receipts = await handle.transaction(tx => tx.list({ prefix: "permissionDecision:" }))
    expect([...receipts.values()]).toMatchObject([{ requestID: request.id, outcome: "blocked", reasonCode: "not_pending" }])
  } finally { await host.close() }
})

test("a completed once-only permission stays unknown on duplicate attempts through restart", async () => {
  const request = { id: "req_done", sessionID: "ses_fixture", action: "fixture.read", resources: ["a"] }
  let lookups = 0
  let replies = 0
  const host = await fixture("cancel-only", pending, path => {
    if (path.endsWith("/permission")) return Response.json({ data: [request] })
    if (path.endsWith("/req_done")) { lookups++; return Response.json({ data: request }) }
    if (path.endsWith("/req_done/reply")) { replies++; return new Response(null, { status: 204 }) }
    throw new Error("Unexpected permission request")
  })
  try {
    const decide = () => host.fetch(sessionRequest("default", "once-only", "permissions/req_done", { body: { decision: "once" } }))
    expect((await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))).ok).toBe(true)
    await observeOnRestart(host)
    const handle = host.store(address("default"))
    const store = new ConversationStore(handle.storage)
    const approved = await decide()
    expect(approved.status).toBe(200)
    expect(await approved.json()).toEqual({ ok: true })
    expect(await store.peekPermission(request.id)).toBeUndefined()
    for (const restart of [false, true]) {
      if (restart) await host.restart()
      const duplicate = await decide()
      expect(duplicate.status).toBe(404)
      expect(await duplicate.json()).toEqual({ ok: false, error: "unknown request" })
    }
    expect(lookups).toBe(1)
    expect(replies).toBe(1)
    const receipts = await handle.transaction(tx => tx.list({ prefix: "permissionDecision:" }))
    expect([...receipts.values()]).toMatchObject([
      { requestID: request.id, decision: "allow_once", outcome: "sent", reasonCode: "operator_allow_once" },
    ])
  } finally { await host.close() }
})

test("a lost once-only permission reply stays fenced through restart", async () => {
  const request = { id: "req_pending", sessionID: "ses_fixture", action: "fixture.read", resources: ["a"] }
  let replies = 0
  let live = { ...request, action: "other" }
  const host = await fixture("cancel-only", pending, path => {
    if (path.endsWith("/permission")) return Response.json({ data: [request] })
    if (path.endsWith("/req_pending")) return Response.json({ data: live })
    if (path.endsWith("/req_pending/reply")) replies++
    throw new Error("Lost acknowledgement")
  })
  try {
    const decide = (token = "once-only", decision = "once") => host.fetch(sessionRequest("default", token,
      "permissions/req_pending", { body: { decision } }))
    expect((await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))).ok).toBe(true)
    const handle = host.store(address("default"))
    await observeOnRestart(host)
    const store = new ConversationStore(handle.storage)
    expect(await store.peekPermission(request.id)).toBe(request.sessionID)
    for (const token of [writer("default"), reader("default"), "cancel-only"]) expect((await decide(token)).ok).toBe(false)
    expect((await decide("once-only", "always")).status).toBe(400)
    expect((await decide()).status).toBe(409)
    expect(replies).toBe(0)
    for (const mismatch of [{ resources: ["different"] }, { sessionID: "ses_other" }, { id: "req_other" }]) {
      live = { ...request, ...mismatch }
      expect((await decide()).status).toBe(409)
    }
    expect(replies).toBe(0)
    live = request
    expect((await decide()).status).toBe(503)
    expect(replies).toBe(1)
    await host.restart()
    expect((await decide()).status).toBe(503)
    expect(replies).toBe(1)
    const receipts = await handle.transaction(tx => tx.list({ prefix: "permissionDecision:" }))
    expect([...receipts.values()]).toMatchObject([{ requestID: request.id, outcome: "unknown", decision: "allow_once" }])
  } finally { await host.close() }
})

test("a delayed typed-missing duplicate clears lost permission pending while retaining one unknown receipt", async () => {
  const request = { id: "req_lost", sessionID: "ses_fixture", action: "fixture.read", resources: ["a"] }
  let missing = false
  let replies = 0
  const host = await fixture("cancel-only", pending, path => {
    if (path.endsWith("/permission")) return Response.json({ data: missing ? [] : [request] })
    if (path.endsWith("/req_lost")) {
      return missing
        ? Response.json({ _tag: "PermissionNotFoundError", requestID: request.id, message: "gone" }, { status: 404 })
        : Response.json({ data: request })
    }
    if (path.endsWith("/req_lost/reply")) {
      replies++
      missing = true
      throw new Error("Lost acknowledgement")
    }
    throw new Error("Unexpected permission request")
  })
  try {
    const decide = (token = "once-only", body: unknown = { decision: "once" }) =>
      host.fetch(sessionRequest("default", token, "permissions/" + request.id, { body }))
    expect((await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))).ok).toBe(true)
    await observeOnRestart(host)
    const handle = host.store(address("default"))
    const store = new ConversationStore(handle.storage)
    expect(await store.peekPermission(request.id)).toBe(request.sessionID)
    for (const token of [writer("default"), reader("default"), "cancel-only"]) expect((await decide(token)).ok).toBe(false)
    expect((await decide("once-only", { decision: "always" })).status).toBe(400)
    expect(replies).toBe(0)
    expect(await store.peekPermission(request.id)).toBe(request.sessionID)
    const lost = await decide()
    expect(lost.status).toBe(503)
    expect(await lost.json()).toEqual({ error: "permission_dispatch_unknown" })
    expect(await store.peekPermission(request.id)).toBe(request.sessionID)
    expect(replies).toBe(1)
    const receipts = () => handle.transaction(tx => tx.list({ prefix: "permissionDecision:" }))
    let stored = await receipts()
    expect(stored.size).toBe(1)
    expect([...stored.values()]).toMatchObject([{
      requestID: request.id, decision: "allow_once", outcome: "unknown", reasonCode: "dispatch_unknown",
    }])
    const duplicate = await decide()
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toEqual({ error: "not_pending" })
    expect(await store.peekPermission(request.id)).toBeUndefined()
    expect(replies).toBe(1)
    stored = await receipts()
    expect(stored.size).toBe(1)
    expect([...stored.values()]).toMatchObject([{
      requestID: request.id, decision: "allow_once", outcome: "unknown", reasonCode: "dispatch_unknown",
    }])
    const fence = await handle.transaction(tx => tx.list({ prefix: "permissionFence:" }))
    expect([...fence.values()]).toEqual(["dispatching"])
    await host.restart()
    for (const id of [request.id, "req_never"]) {
      const retry = await host.fetch(sessionRequest("default", "once-only", "permissions/" + id, { body: { decision: "once" } }))
      expect(retry.status).toBe(404)
      expect(await retry.json()).toEqual({ ok: false, error: "unknown request" })
    }
    expect(replies).toBe(1)
    expect(await store.peekPermission(request.id)).toBeUndefined()
  } finally { await host.close() }
})

test("restart while permission delivery is unresolved reconstructs one unknown receipt and refuses late success", async () => {
  const request = { id: "req_interrupted", sessionID: "ses_fixture", action: "fixture.read", resources: ["a"] }
  const started = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  let replies = 0
  const host = await fixture(undefined, pending, path => {
    if (path.endsWith("/permission")) return Response.json({ data: [request] })
    if (path.endsWith("/req_interrupted")) return Response.json({ data: request })
    if (!path.endsWith("/req_interrupted/reply")) throw new Error("Unexpected permission request")
    replies++
    started.resolve()
    return response.promise
  })
  try {
    const decide = () => host.fetch(sessionRequest("default", "once-only", "permissions/req_interrupted", { body: { decision: "once" } }))
    expect((await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))).ok).toBe(true)
    await observeOnRestart(host)
    const original = decide()
    await Promise.race([started.promise, original.then(() => { throw new Error("Reply never dispatched") })])
    const handle = host.store(address("default"))
    const receipts = () => handle.transaction(tx => tx.list({ prefix: "permissionDecision:" }))
    expect((await receipts()).size).toBe(0)
    await host.restart()
    const recovered = await receipts()
    expect([...recovered.values()]).toMatchObject([{ requestID: request.id, outcome: "unknown", decision: "allow_once" }])
    response.resolve(new Response(null, { status: 204 }))
    expect((await original).status).toBe(503)
    expect((await decide()).status).toBe(503)
    await host.restart()
    expect(await receipts()).toEqual(recovered)
    expect(replies).toBe(1)
  } finally {
    response.resolve(new Response(null, { status: 204 }))
    await host.close()
  }
})

test("a scoped queue control can remove only the waiting turn, preserving the active hold across restart", async () => {
  const host = await fixture("queue-only")
  try {
    const send = (action: string, token: string, body?: unknown) => host.fetch(sessionRequest("default", token, action, { body }))
    const submit = async (body: typeof input) => (await (await send("messages", writer("default"), body)).json() as { turn: { id: string } }).turn.id
    const running = await submit(input)
    const queued = await submit({ ...input, idempotencyKey: "waiting" })
    const cancel = (id: string, token = "queue-only") => send("turns/" + id + "/cancel", token, {})
    const store = new ConversationStore(host.store(address("default")).storage)
    const before = await store.get()
    expect(before.budgetReservation?.dispatched).toBe(true)
    expect((await cancel(running)).status).toBe(409)
    expect((await cancel(queued, writer("default"))).ok).toBe(false)
    expect((await cancel(queued, reader("default"))).ok).toBe(false)
    expect((await cancel(queued, writer("second"))).status).toBe(401)
    expect((await send("messages", "queue-only", input)).status).toBe(403)
    expect((await send("turns/" + running, "queue-only")).status).toBe(403)
    expect(await store.get()).toEqual(before)
    const results = await Promise.all([cancel(queued), cancel(queued)])
    expect(results.map(result => result.status).sort()).toEqual([202, 409])
    expect(await results.find(result => result.ok)?.json()).toEqual({
      ok: true, cancellation: { requested: true, queuedCleared: true, observedStop: false, settled: true },
    })
    await host.restart()
    expect(await store.getTurn(queued)).toMatchObject({ state: "cancelled" })
    expect(await store.get()).toMatchObject({ queue: [], turnID: running, budgetReservation: before.budgetReservation })
    expect((await cancel(queued)).status).toBe(409)
    expect(host.prompts).toHaveLength(1)
  } finally { await host.close() }
})

test("cancelled admission wakes follow the next queued owner and disappear with the final entry", async () => {
  let initial = true
  const host = await fixture("queue-only", async () => {
    const blocked = initial
    initial = false
    return blocked
  })
  try {
    const submit = async (idempotencyKey: string) => {
      const response = await host.fetch(sessionRequest("default", writer("default"), "messages", { body: { ...input, idempotencyKey } }))
      expect(response.status).toBe(202)
      return await response.json() as { turn: { id: string }; queue: { id: string } }
    }
    const cancel = (id: string) => host.fetch(sessionRequest("default", "queue-only", "turns/" + id + "/cancel", { body: {} }))
    const first = await submit("first")
    const next = await submit("second")
    const handle = host.store(address("default"))
    const pending = () => handle.transaction(tx => standaloneSessionJobs(tx).pending())
    expect((await cancel(first.turn.id)).status).toBe(202)
    expect(await pending()).toMatchObject([{ kind: "admission:retry", payload: { queueID: next.queue.id } }])
    expect((await cancel(next.turn.id)).status).toBe(202)
    await host.restart()
    expect(await pending()).toEqual([])
    expect(host.prompts).toEqual([])
  } finally { await host.close() }
})

type Fixture = Awaited<ReturnType<typeof fixture>>

interface DeadlineReceipt {
  activeTurnID?: string | null
  queueDepth?: number
  turn?: { id: string; state: string }
  deadline?: TurnDeadlinePreview
}

async function deadlineFixture(host: Fixture) {
  const handle = host.store(address("default"))
  const settings = host.store(agentSettingsName(agent("default")))
  const submit = async (body: typeof input, status: number) => {
    const response = await host.fetch(sessionRequest("default", writer("default"), "messages", { body }))
    expect(response.status).toBe(status)
    return (await response.json() as { turn: { id: string } }).turn.id
  }
  const active = await submit(input, 200)
  const queued = await submit({ text: "successor", idempotencyKey: "successor" }, 202)
  const original = await handle.storage.get<ConversationState>("state")
  if (original?.turnID !== active || !original.budgetReservation?.dispatched) throw new Error("Missing dispatch")
  const past = { ...newTurn({ delivery: "queue", state: "completed", digest: "past" }), finishedAt: Date.now() }
  const turns = [past, ...(original.turns ?? [])]
  const seed = (state: ConversationState, wallAfterMs: number) => handle.transaction(async tx => {
    await tx.put("state", state)
    await bindTurnDeadlineClock(tx, { ...state, phase: "admitting" }, {
      warnAfterMs: null, steerAfterMs: null, stopAfterMs: wallAfterMs / 2, wallAfterMs,
    })
  })
  const untracked: ConversationState = { ...original, turns: turns.filter(turn => turn.id !== active) }
  delete untracked.turnID
  const hold = { ...original.budgetReservation, reservationID: "successor-hold" }
  const now = Date.now()
  const successor: ConversationState = {
    ...original, turnID: queued, budgetReservation: hold, runStartedAt: now, queue: [],
    turns: turns.map((turn): TurnRecord => {
      if (turn.id === active) return { ...turn, state: "completed", finishedAt: now }
      if (turn.id === queued) return { ...turn, state: "running", reservationID: hold.reservationID, startedAt: now }
      return turn
    }),
  }
  return {
    active, queued, past: past.id,
    start: () => seed({ ...original, turns }, 120_000),
    legacy: () => seed(untracked, 180_000),
    advance: () => seed(successor, 240_000),
    snapshot: async () => ({
      local: await handle.transaction(tx => tx.list()),
      central: await settings.transaction(tx => tx.list()),
      prompts: [...host.prompts],
    }),
    async read(id?: string): Promise<DeadlineReceipt> {
      const path = id ? "turns/" + id : "turns"
      const response = await host.fetch(sessionRequest("default", reader("default"), path))
      expect(response.status).toBe(200)
      return await response.json() as DeadlineReceipt
    },
  }
}

function expectPreview(receipt: DeadlineReceipt, wall: number): void {
  const clock = receipt.deadline
  if (!clock) throw new Error("Expected a deadline preview")
  expect(clock.enforced).toBe(false)
  expect(clock.wallElapsedMs + clock.remainingWallMs).toBe(wall)
}

function expectHandoffReceipt(route: string, receipt: DeadlineReceipt, ids: { active: string; queued: string }): void {
  if (route === "list") {
    const previous = receipt.activeTurnID === ids.active
    expect(receipt).toMatchObject({ activeTurnID: previous ? ids.active : ids.queued, queueDepth: previous ? 1 : 0 })
    expectPreview(receipt, previous ? 120_000 : 240_000)
    return
  }
  if (!receipt.turn) throw new Error("Expected a turn status")
  const waiting = receipt.turn.state === "queued"
  expect(receipt.turn).toMatchObject({ id: ids.queued, state: waiting ? "queued" : "running" })
  if (waiting) expect(receipt).not.toHaveProperty("deadline")
  else expectPreview(receipt, 240_000)
}

test("deadline preview belongs to the active turn and stays list-only for untracked work", async () => {
  const host = await fixture()
  try {
    const f = await deadlineFixture(host)
    await f.start()
    const before = await f.snapshot()
    const list = await f.read()
    expect(list.activeTurnID).toBe(f.active)
    expectPreview(list, 120_000)
    const owner = await f.read(f.active)
    expect(owner.turn?.id).toBe(f.active)
    expectPreview(owner, 120_000)
    const past = await f.read(f.past)
    const waiting = await f.read(f.queued)
    expect(past.turn).toMatchObject({ id: f.past, state: "completed" })
    expect(waiting.turn).toMatchObject({ id: f.queued, state: "queued" })
    expect(await f.snapshot()).toEqual(before)
    await f.legacy()
    const untracked = await f.snapshot()
    const legacy = await f.read()
    expect(legacy.activeTurnID).toBeNull()
    expectPreview(legacy, 180_000)
    const historical = await f.read(f.past)
    expect(historical.turn?.id).toBe(f.past)
    expect(await f.snapshot()).toEqual(untracked)
    expect([past, waiting, historical].map(row => "deadline" in row)).toEqual([false, false, false])
  } finally { await host.close() }
})

test.each(["list", "detail"])("deadline preview and %s use the same SQLite dispatch snapshot", async route => {
  const host = await fixture()
  try {
    const f = await deadlineFixture(host)
    const read = () => f.read(route === "list" ? undefined : f.queued)
    await f.advance()
    const after = await f.snapshot()
    expectPreview(await read(), 240_000)
    // Queue the handoff behind each possible read transaction, including the last one.
    // A single-snapshot implementation may return either side of the handoff.
    for (let boundary = 1; ; boundary++) {
      await f.start()
      let commits = 0
      let advanced: Promise<void> | undefined
      setStandaloneLedgerBarrierHooksForTests({
        beforeCommit({ directory }) {
          if (directory === host.directory && ++commits === boundary) advanced = f.advance()
        },
      })
      const receipt = await read().finally(async () => {
        setStandaloneLedgerBarrierHooksForTests(undefined)
        await advanced
      })
      if (!advanced) {
        expect(commits).toBeGreaterThan(0)
        break
      }
      expect(await f.snapshot()).toEqual(after)
      expectHandoffReceipt(route, receipt, f)
    }
  } finally { await host.close() }
})

async function observeOnRestart(host: Fixture) {
  const kind = "turn:observe"
  await host.store(address("default")).transaction(async tx => {
    const jobs = standaloneSessionJobs(tx)
    const wake = (await jobs.pending()).find(job => job.kind === kind)
    if (!wake) throw new Error("No pending " + kind)
    await jobs.schedule(kind, Date.now() - 1, wake.payload)
  })
  await host.restart()
}

test("restart observes the original turn, settles once and resumes the queued turn", async () => {
  const host = await fixture()
  try {
    const submit = async (body: typeof input) => {
      const response = await host.fetch(sessionRequest("default", writer("default"), "messages", { body }))
      return await response.json() as { turn: { id: string }; queued: boolean; queue: { id: string } }
    }
    const read = (action: string, cursor = "0") =>
      host.fetch(sessionRequest("default", reader("default"), action, { headers: { "last-event-id": cursor } }))
    const { turn: { id } } = await submit(input)
    const queued = await submit({ text: "next", idempotencyKey: "next" })
    expect(queued.queued).toBe(true)
    expect(queued.turn.id).not.toBe(id)
    await observeOnRestart(host)
    const progress = await replayText(await read("events"))
    expect(progress).toContain(JSON.stringify({ type: "assistant", text: "default progress", turnID: id }))
    const retained = { id, output: { available: true, replay: "retained" } }
    expect(await (await read("turns/" + id)).json()).toMatchObject({ turn: retained })
    expect(await host.store(address("second")).storage.get("events")).toBeUndefined()
    host.finished.add("default")
    await observeOnRestart(host)
    const replay = await replayText(await read("events", "1"))
    expect(replay).not.toContain("progress")
    expect(replay.match(/^event: assistant$/gm)).toHaveLength(1)
    expect(replay).toContain(JSON.stringify({ type: "assistant", text: "default final", turnID: id }))
    expect(replay).toContain(JSON.stringify({ type: "settled", turnID: id }))
    expect(host.prompts).toHaveLength(1)
    const ledger = host.store(agentSettingsName(agent("default")))
    expect((await ledger.transaction(tx => tx.list({ prefix: "reservation:" }))).size).toBe(0)
    const handle = host.store(address("default"))
    const jobs = await handle.transaction(tx => standaloneSessionJobs(tx).pending())
    expect(jobs.find(job => job.kind === "admission:retry")?.payload.queueID).toBe(queued.queue.id)
    host.finished.clear()
    await host.restart()
    await host.secondPrompt
    expect(host.prompts).toHaveLength(2)
    const store = new ConversationStore(handle.storage)
    expect((await store.get()).turnID).toBe(queued.turn.id)
    expect((await store.readTurnOutput(id))?.reply).toBe("default final")
    await host.emit("default", "queued progress")
    const reconnect = await replayText(await read("events", "1"))
    expect(reconnect.match(/default final/g)).toHaveLength(1)
    expect(reconnect).toContain(JSON.stringify({ type: "assistant", text: "queued progress", turnID: queued.turn.id }))
    expect(await (await read("turns/" + id)).json()).toMatchObject({ turn: { ...retained, state: "completed" } })
  } finally { await host.close() }
}, 15_000)

test("bounded replay resets an expired cursor; a stalled subscriber is dropped before the next delivery", async () => {
  const host = await fixture()
  try {
    const send = (cursor: string) => host.fetch(sessionRequest("default", reader("default"), "events", { headers: { "last-event-id": cursor } }))
    await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))
    const slow = responseReader(await send("0"))
    await host.emit("default", "x".repeat(70_000))
    await host.emit("default", "after-drop")
    expect(new TextDecoder().decode((await slow.read()).value)).toContain(": connected")
    expect((await slow.read()).value?.byteLength).toBeGreaterThan(65_536)
    expect((await slow.read()).done).toBe(true)
    for (let index = 0; index < 201; index++) await host.emit("default", "frame-" + index)
    await host.restart()
    const replay = await replayText(await send("1"))
    // Assert the window's invariants rather than absolute sequence numbers: a
    // concurrent background append may legitimately shift the retained window.
    expect(replay.match(/event: reset/g)).toHaveLength(1)
    expect(replay.startsWith('event: reset\ndata: {"type":"reset"}\n\n')).toBe(true)
    const ids = [...replay.matchAll(/^id: (\d+)$/gm)].map(([, id]) => Number(id))
    expect(ids).toHaveLength(200)
    expect(ids).toEqual(Array.from({ length: 200 }, (_, index) => (ids[0] ?? 0) + index))
    // Cursor 1 is expired once the retained window has advanced past it, and the
    // newest emitted frame is still retained however many events precede it.
    expect(ids[0]).toBeGreaterThan(2)
    expect(ids.at(-1)).toBeGreaterThanOrEqual(203)
    expect(replay).toContain("frame-200")
  } finally { await host.close() }
}, 15_000)

test("trusted binding, credentials, origin, limits, disabled routes and redacted request identity", async () => {
  const host = await fixture()
  try {
    const send = (token: string, headers?: Record<string, string>, body: unknown = input) =>
      host.fetch(sessionRequest("default", token, "messages", { body, headers }))
    const token = writer("default")
    const missing = host.options.bindings.map(binding => ({ ...binding, session: { ...binding.session, observation: undefined } }))
    // @ts-expect-error Untyped callers must also fail before opening any actor.
    await expect(openStandaloneFetch({ ...host.options, bindings: missing })).rejects.toThrow("Session observation required")
    const globalOnly = new Map([["global", { fetch: async () => { throw new Error("unexpected global access") } }]])
    await expect(openStandaloneFetch({ ...host.options, settings: globalOnly })).rejects.toThrow("Invalid conversation binding")
    expect((await host.fetch(new Request(origin + "/health", { headers: { forwarded: "for=192.0.2.1" } }))).status).toBe(403)
    expect((await host.fetch(sessionRequest("default", reader("default"), "messages/replay", { body: input }))).status).toBe(404)
    expect((await host.store(address("default")).transaction(tx => tx.list())).size).toBe(0)
    expect((await send(reader("default"))).status).toBe(403)
    expect((await send(writer("second"))).status).toBe(401)
    for (const name of ["x-forwarded-for", "cf-connecting-ip", "forwarded", "x-real-ip", "origin"]) {
      expect((await send(token, { [name]: "https://wrong.test" })).status).toBe(403)
    }
    for (const path of ["/mcp", "/mcp/branches", "/private/session/tool-owner", "/api/objectives/id"]) {
      expect((await host.fetch(new Request(origin + path, { method: "POST", headers: { authorization: "Bearer " + token } }))).status).toBe(404)
    }
    const invalid = await send(token, { origin }, { text: "" })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: "empty message" })
    expect(invalid.headers.get("x-request-id")).toMatch(/^[a-f0-9-]{36}$/)
    for (let i = 1; i < RATE_LIMIT_MAX; i++) {
      expect((await send("bad")).status).toBe(401)
      expect((await send(token, undefined, { ...input, delivery: "steer" })).status).toBe(400)
    }
    expect((await send(token)).status).toBe(429)
    expect(host.prompts).toHaveLength(0)
    expect(new Set(host.traces.map(t => t.requestID)).size).toBe(host.traces.length)
    expect(host.traces).toContainEqual({ status: 400, requestID: invalid.headers.get("x-request-id") ?? "" })
    for (const trace of host.traces) expect(Object.keys(trace).sort()).toEqual(["requestID", "status"])
    const failed = await routeFetch(sessionRequest("default", token, "events"), async () => { throw new Error(token) })
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({ error: "request unavailable" })
  } finally { await host.close() }
})
