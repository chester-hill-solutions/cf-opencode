import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { openStandaloneFetch } from "../scripts/standalone-fetch"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { routeFetch, type RequestTrace } from "../src/fetch-router"
import { makeClient } from "../src/opencode"
import { RATE_LIMIT_MAX } from "../src/rate-limit"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../src/vault"
import { input, localName, origin, responseReader, sessionRequest } from "./fixtures/fetch-session"

const tenants = ["default", "second"]
const agent = (tenantID: string) => ({ tenantID, agentID: "default" })
const address = (tenant: string) => conversationKey(agent(tenant), localName)
const writer = (tenant: string) => "developer-" + tenant
const reader = (tenant: string) => "reader-" + tenant
const pending = async () => false

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "fetch-session-"))
  await provisionStandaloneConversationStorage(directory)
  const settings = new Map<string, SettingsHandle>()
  const stores = new Map<string, Awaited<ReturnType<typeof openStandaloneConversationStorage>>>()
  const prompts: string[] = []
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
  const bindings = tenants.map(tenant => ({
    agent: agent(tenant), localName, developerToken: writer(tenant), readerToken: reader(tenant),
    session: {
      stateDirectory: directory, workspaceDirectory: directory,
      openCode: {
        async createSession() { return { id: "ses_fixture" } },
        async getSession(id: string) { return { id } },
        async context() { return [] },
        async prompt(_id: string, _text: string, options: { id: string }) {
          prompts.push(options.id)
          return { accepted: true }
        },
      },
      async beforeDispatch() {},
      recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
        providerRepairPending: pending, workspacePending: pending, upgradePending: pending },
    },
  }))
  const options = { origin, bindings, settings, trace: (entry: RequestTrace) => { traces.push(entry) } }
  let host = await openStandaloneFetch(options)
  return {
    prompts, traces, options,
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
    async restart(observe = false) {
      await host.close()
      if (!observe) {
        host = await openStandaloneFetch(options)
        return
      }
      const resumed = bindings.map(binding => {
        const tenant = binding.agent.tenantID
        const observation = {
          client: () => makeClient(async url => {
            const path = new URL(url instanceof Request ? url.url : url).pathname
            if (path.endsWith("/permission")) return Response.json({ data: [] })
            if (!path.endsWith("/context")) throw new Error("Unexpected session request")
            return Response.json({ data: [
              { id: "user", type: "user", content: [{ type: "text", text: input.text }] },
              { id: "answer", type: "assistant", finish: "tool-calls", content: [{ type: "text", text: tenant + " progress" }] },
            ] })
          }),
          verifyWorkspace: pending,
        }
        return { ...binding, session: { ...binding.session, observation } }
      })
      host = await openStandaloneFetch({ ...options, bindings: resumed })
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

test("a due observation on restart feeds only its original actor stream", async () => {
  const host = await fixture()
  try {
    const submitted = await host.fetch(sessionRequest("default", writer("default"), "messages", { body: input }))
    expect(submitted.status).toBe(200)
    const handle = host.store(address("default"))
    await handle.transaction(async tx => {
      const jobs = standaloneSessionJobs(tx)
      const observe = (await jobs.pending()).find(job => job.kind === "turn:observe")
      if (!observe) throw new Error("No observation intent")
      await jobs.observe(Date.now() - 1, observe.payload)
    })
    await host.restart(true)
    const response = await host.fetch(sessionRequest("default", reader("default"), "events"))
    expect(await replayText(response)).toContain("default progress")
    expect(await host.store(address("second")).storage.get("events")).toBeUndefined()
    expect(host.prompts).toHaveLength(1)
  } finally { await host.close() }
})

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
    expect(replay.startsWith('event: reset\ndata: {"type":"reset"}\n\nid: 4\n')).toBe(true)
    expect(replay.match(/^id: /gm)).toHaveLength(200)
    expect(replay).toContain("id: 203\n")
  } finally { await host.close() }
}, 15_000)

test("trusted binding, credentials, origin, limits, disabled routes and redacted request identity", async () => {
  const host = await fixture()
  try {
    const send = (token: string, headers?: Record<string, string>, body: unknown = input) =>
      host.fetch(sessionRequest("default", token, "messages", { body, headers }))
    const token = writer("default")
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
