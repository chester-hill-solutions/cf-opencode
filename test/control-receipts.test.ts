import { env, runInDurableObject, SELF } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { Conversation } from "../src/conversation"
import type { ConversationDeliveryControlsOptions } from "../src/conversation/delivery-controls"
import { ConversationStore } from "../src/state"
import { keyFingerprint } from "../src/turn-receipts"
import { newTurn, publicTurn, TURN_RETENTION_COUNT } from "../src/turns"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

type Control = "steer" | "interrupt"
type Receipt = { status: string; generation: string; target: { turnID?: string }; queue?: { id: string } }
const day = 86_400_000, week = 7 * day
const key = "private-control-key"
const text = "private control content"
const commands = ["steer", "interrupt"] as const
const receiptKey = "controlReceipt:" + keyFingerprint(key)
const read = (storage: DurableObjectStorage) => storage.get<Receipt>(receiptKey)
const request = (delivery: Control | "queue") => ({ text, delivery, idempotencyKey: key })
const stub = () => env.CONVERSATION.getByName("controls-" + crypto.randomUUID())

function send(instance: Conversation, input: object, replay = false) {
  return instance.fetch(new Request("https://conversation/message" + (replay ? "/replay" : ""), {
    method: "POST", body: JSON.stringify(input),
  }))
}

function mockSDK(instance: Conversation, storage: DurableObjectStorage) {
  const calls: { path: string; receipt?: Receipt }[] = []
  const sdk = { calls, loseReply: false, duringDispatch: undefined as (() => Promise<void>) | undefined }
  instance.transport = port => ({ async fetch(input, init) {
    const path = new URL(new Request(input, init).url).pathname
    if (port === 4001) {
      if (path === "/status") return Response.json({ initialized: true })
      if (path === "/configure") return Response.json({ ok: true })
      if (path === "/start") return Response.json(accountingPolicyStart)
    }
    if (path === "/api/config") return Response.json(accountingPolicyConfig)
    if (path.endsWith("/prompt") || path.endsWith("/interrupt")) {
      calls.push({ path, receipt: await read(storage) })
      await sdk.duringDispatch?.()
      if (sdk.loseReply) throw new Error("synthetic lost SDK reply")
      return Response.json({ data: {} })
    }
    return Response.json({ data: [] })
  } })
  return sdk
}

async function activate(store: ConversationStore, sessionID = "ses_first", tracked = true) {
  const turn = newTurn({ state: "running", delivery: "queue", digest: "original" })
  if (tracked) await store.beginTurn(turn)
  const hold = { reservationID: "hold-" + sessionID, date: new Date().toISOString().slice(0, 10), dispatched: true }
  await store.patch({ phase: "running", turnID: tracked ? turn.id : undefined, sessionID, runStartedAt: Date.now(), budgetReservation: hold })
  return { turnID: turn.id, sessionID }
}

async function active(instance: Conversation, storage: DurableObjectStorage, delivery: Control) {
  const sdk = mockSDK(instance, storage)
  const store = new ConversationStore(storage)
  const target = await activate(store)
  if (delivery === "interrupt") {
    // Warm the SDK so the tested interrupt is dispatched immediately.
    expect((await send(instance, { delivery: "steer", text: "warm up" })).status).toBe(200)
    sdk.calls.length = 0
  }
  return { sdk, store, target }
}

async function expectAmbiguous(response: Response, delivery: Control, original: object = {}) {
  expect(response.status).toBe(502)
  const result = await response.json<{ error: string; queue?: { id: string } }>()
  expect(result).toMatchObject({ ...original, delivery, ok: false, outcome: "ambiguous" })
  if (delivery === "steer") expect(result).toMatchObject({ consumed: null })
  expect(result.error).toMatch(/do not resend.*HTTP POST messages\/replay.*original request/i)
  return result
}

async function conflicts(instance: Conversation, delivery: Control) {
  const changed: object[] = [{ ...request(delivery), text: "altered" }, request("queue"),
    request(delivery === "steer" ? "interrupt" : "steer")]
  if (delivery === "interrupt") changed.push({ ...request(delivery), replaceQueue: true })
  for (const replay of [false, true]) {
    expect((await send(instance, { ...request(delivery), revision: {} }, replay)).status).toBe(400)
  }
  for (const input of changed) {
    for (const replay of [false, true]) {
      const response = await send(instance, input, replay)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: "idempotency_conflict" })
    }
  }
}

it.each(commands)("preserves a lost %s response through key rollover and a change of active target", async delivery => {
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    await runInDurableObject(stub(), async (instance, { storage }) => {
      const { sdk, store, target } = await active(instance, storage, delivery)
      sdk.loseReply = true
      const input = request(delivery)
      const first = await expectAmbiguous(await send(instance, input), delivery, target)
      expect(sdk.calls).toMatchObject([{ path: "/api/session/ses_first/" + (delivery === "steer" ? "prompt" : "interrupt"),
        receipt: { delivery, target, status: "requested" } }])
      const saved = await read(storage)
      expect(saved).toMatchObject({ delivery, status: "requested", target })
      expect((await storage.list({ prefix: "controlExpiry:" })).size).toBe(0)
      if (delivery === "interrupt") {
        expect(first).toMatchObject({ stopRequested: true, observedStop: null, settled: false, queue: { position: 1, depth: 1 } })
        expect(await storage.get("interruptIntent")).toMatchObject({ status: "ambiguous" })
      }
      await conflicts(instance, delivery)
      for (let i = 0; i < 200; i++) await store.claimEvent("later-" + i)
      expect((await store.get()).seen).not.toContain("msg:" + key)
      await activate(store, "ses_next")
      const successor = await store.get()
      const original = { ...target, duplicate: true, replayed: true, ...(first.queue ? { queue: first.queue } : {}) }
      for (const age of [0, day, week + day]) {
        clock.mockReturnValue(start + age)
        for (const replay of [false, true]) {
          await expectAmbiguous(await send(instance, input, replay), delivery, original)
        }
      }
      await conflicts(instance, delivery)
      expect(sdk.calls).toHaveLength(1)
      expect(await read(storage)).toEqual(saved)
      const state = await store.get()
      expect(JSON.stringify(state)).not.toContain(key)
      expect(state.budgetReservation).toEqual(successor.budgetReservation)
      expect((state.queue ?? []).map(entry => entry.id)).toEqual(first.queue ? [first.queue.id] : [])
      expect(state.turns).toEqual(successor.turns)
      expect((await storage.list({ prefix: "controlReceipt:" })).size).toBe(1)
    })
  } finally { clock.mockRestore() }
})

async function pruneDetails(store: ConversationStore, turnID: string, state: "completed" | "unknown" = "completed") {
  await store.transitionTurn(turnID, { state, finishedAt: Date.now() })
  await store.patch({ phase: "idle", budgetReservation: undefined, turnID: undefined, runStartedAt: undefined,
    sessionID: "ses_unrelated", queue: [] })
  for (let i = 0; i < TURN_RETENTION_COUNT; i++) {
    await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "newer-" + i }))
  }
  expect(await store.getTurn(turnID)).toBeUndefined()
}

it.each(commands)("replays an acknowledged %s against the original target after pruning and restart", async delivery => {
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  const conversation = defaultConversationKey("control-" + crypto.randomUUID())
  const object = () => env.CONVERSATION.getByName(conversation)
  const auth = await defaultTenantAuth(env)
  const input = request(delivery)
  try {
    const original = await runInDurableObject(object(), async (instance, { storage }) => {
      const { sdk, store, target } = await active(instance, storage, delivery)
      // Inspect the requested receipt while the first SDK call is still pending.
      let pending: Response | undefined
      sdk.duringDispatch = async () => { pending = await send(instance, input) }
      const reply = await send(instance, input)
      expect(reply.status).toBe(200)
      if (!pending) throw new Error("Missing concurrent response")
      await expectAmbiguous(pending, delivery, { ...target, duplicate: true })
      const initial = await reply.json<{ queue?: { id: string } }>()
      expect(initial).toMatchObject({ ...target, ok: true, outcome: "acknowledged" })
      expect(await (await send(instance, input)).json()).toMatchObject({ ...initial, duplicate: true, replayed: true })
      expect(sdk.calls).toHaveLength(1)
      const row = await read(storage)
      expect(row).toMatchObject({ delivery, target, status: "acknowledged" })
      const expiration = "controlExpiry:" + String(start + week).padStart(16, "0") + ":" + keyFingerprint(key)
      expect(await storage.get(expiration)).toBe(row?.generation)
      if (delivery === "interrupt") expect(await storage.get("interruptIntent")).toMatchObject({ ...target, status: "acknowledged" })
      const records = JSON.stringify([...(await storage.list({ prefix: "control" }))])
      expect(records).not.toContain(key)
      expect(records).not.toContain(text)
      if (delivery === "interrupt") {
        expect(initial.queue).toMatchObject({ id: expect.any(String), position: 1, depth: 1 })
        expect((await store.get()).queue).toHaveLength(1)
      }
      clock.mockReturnValue(start + 4 * day)
      await pruneDetails(store, target.turnID)
      return { ...target, ...(initial.queue ? { queue: initial.queue } : {}) }
    })
    await expect(runInDurableObject(object(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    clock.mockReturnValue(start + week - 1)
    for (const suffix of ["/replay", ""]) {
      const response = await SELF.fetch("https://harness.test/api/conversations/" + encodeURIComponent(conversation) + "/messages" + suffix, {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(input),
      })
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body).toMatchObject({ ...original, ok: true, outcome: "acknowledged", duplicate: true, replayed: true })
      expect(JSON.stringify(body)).not.toContain("ses_unrelated")
    }
    await runInDurableObject(object(), async (instance, { storage }) => {
      expect((await new ConversationStore(storage).get()).queue).toEqual([])
      clock.mockReturnValue(start + week)
      expect((await send(instance, input, true)).status).toBe(410)
    })
  } finally { clock.mockRestore() }
})

it("keeps an acknowledged interrupt through an unrelated sweep while its follow-up is pending", async () => {
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    await runInDurableObject(stub(), async (instance, { storage }) => {
      const { sdk, store, target } = await active(instance, storage, "interrupt")
      const input = request("interrupt")
      const first = await (await send(instance, input)).json<{ queue: { id: string } }>()
      expect(first).toMatchObject({ ...target, outcome: "acknowledged", queue: { position: 1, depth: 1 } })
      await activate(store, "ses_next")
      clock.mockReturnValue(start + week)
      expect((await send(instance, { ...request("steer"), idempotencyKey: "unrelated" })).status).toBe(200)
      const retry = await send(instance, input)
      expect(retry.status).toBe(200)
      expect(await retry.json()).toMatchObject({ ...first, duplicate: true, replayed: true })
      expect((await store.get()).queue?.map(entry => entry.id)).toEqual([first.queue.id])
      expect(sdk.calls.map(call => call.path)).toEqual(["/api/session/ses_first/interrupt", "/api/session/ses_next/prompt"])
      await store.clearQueue()
      expect((await send(instance, input, true)).status).toBe(410)
    })
  } finally { clock.mockRestore() }
})

it.each(commands)("rejects %s reuse of a queue key and allows only one winner in a race", async delivery => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sdk, store } = await active(instance, storage, delivery)
    const queue = request("queue")
    expect((await send(instance, queue)).status).toBe(202)
    for (const replay of [true, false]) expect((await send(instance, request(delivery), replay)).status).toBe(409)
    expect(sdk.calls).toHaveLength(0)
    await activate(store, "ses_race", false)
    const race = { idempotencyKey: "simultaneous" }
    const [control, submission] = await Promise.all([
      send(instance, { ...request(delivery), ...race }), send(instance, { ...queue, ...race }),
    ])
    expect([control.status, submission.status]).toEqual(control.ok ? [200, 409] : [409, 202])
    const conflict = await (control.ok ? submission : control).json<{ turnID?: string }>()
    expect(conflict.turnID).not.toBe("")
    expect(sdk.calls).toHaveLength(control.ok ? 1 : 0)
    expect((await store.get()).queue).toHaveLength(control.ok && delivery === "steer" ? 1 : 2)
  })
})

it.each(commands)("allows reuse of a refused %s key and never substitutes a missing turn ID", async delivery => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const input = request(delivery)
    const sdk = mockSDK(instance, storage)
    expect((await send(instance, input)).status).toBe(409)
    expect((await send(instance, input, true)).status).toBe(410)
    const store = new ConversationStore(storage)
    await activate(store, "ses_legacy", false)
    if (delivery === "interrupt") {
      expect((await send(instance, input)).status).toBe(409)
      expect((await send(instance, { text: "warm up", delivery: "steer" })).status).toBe(200)
      sdk.calls.length = 0
    }
    expect(await read(storage)).toBeUndefined()
    expect((await send(instance, input)).status).toBe(200)
    const conflict = await send(instance, request("queue"))
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).not.toHaveProperty("turnID")
    await activate(store, "ses_later")
    const retry = await (await send(instance, input)).json()
    expect(retry).toMatchObject({ sessionID: "ses_legacy", duplicate: true, outcome: "acknowledged" })
    expect(retry).not.toHaveProperty("turnID")
    expect(retry).not.toHaveProperty("turn")
    expect(sdk.calls).toHaveLength(1)
  })
})

it.each(["seen", "tombstone"])("treats a legacy %s marker as ambiguous without inventing a target", async kind => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sdk, store } = await active(instance, storage, "interrupt")
    if (kind === "seen") await store.claimEvent("msg:" + key)
    else await store.markTombstone("msg:" + key)
    for (const replay of [false, true]) expect((await send(instance, request("queue"), replay)).status).toBe(409)
    for (const delivery of commands) {
      for (const replay of [false, true]) {
        const body = await expectAmbiguous(await send(instance, request(delivery), replay), delivery)
        expect(body).not.toHaveProperty("turnID")
        expect(body).not.toHaveProperty("sessionID")
      }
    }
    expect(await read(storage)).toBeUndefined()
    expect(sdk.calls).toHaveLength(0)
    expect((await store.get()).queue).toEqual([])
  })
})

// Fail after the row is written but before the enclosing transaction commits.
function interruptWrite(instance: Conversation, storage: DurableObjectStorage, status: string) {
  const options = Reflect.get(Reflect.get(instance, "deliveryControls"), "options") as ConversationDeliveryControlsOptions
  const original = options.storage
  options.storage = new Proxy(storage, { get(target, property) {
    if (property === "transaction") return (callback: (txn: DurableObjectTransaction) => Promise<unknown>) =>
      target.transaction(async txn => {
        const result = await callback(txn)
        if ((await txn.get<Receipt>(receiptKey))?.status === status) {
          options.storage = original
          throw new Error("synthetic receipt commit failure")
        }
        return result
      })
    const value = Reflect.get(target, property)
    return typeof value === "function" ? value.bind(target) : value
  } })
}

it.each(commands)("refuses %s before dispatch on a lost intent and fences a lost final acknowledgement", async delivery => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sdk, store, target } = await active(instance, storage, delivery)
    const input = request(delivery)
    const before = await store.get()
    interruptWrite(instance, storage, "requested")
    expect((await send(instance, input)).status).toBe(503)
    expect(await read(storage)).toBeUndefined()
    expect(await storage.get("interruptIntent")).toBeUndefined()
    expect((await store.get()).queue).toEqual(before.queue)
    expect((await store.get()).turns).toEqual(before.turns)
    expect(sdk.calls).toHaveLength(0)
    interruptWrite(instance, storage, "acknowledged")
    await expectAmbiguous(await send(instance, input), delivery, target)
    expect(await read(storage)).toMatchObject({ target, status: "requested" })
    if (delivery === "interrupt") expect(await storage.get("interruptIntent")).toMatchObject({ ...target, status: "requested" })
    expect((await storage.list({ prefix: "controlExpiry:" })).size).toBe(0)
    await expectAmbiguous(await send(instance, input), delivery, { ...target, duplicate: true })
    expect(sdk.calls).toHaveLength(1)
    expect((await store.get()).queue).toHaveLength(delivery === "interrupt" ? 1 : 0)
  })
})

it("resets acknowledged and outstanding receipts and their expiry rows", async () => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sdk, store } = await active(instance, storage, "steer")
    expect((await send(instance, request("steer"))).status).toBe(200)
    sdk.loseReply = true
    await expectAmbiguous(await send(instance, { ...request("steer"), idempotencyKey: "unresolved" }), "steer")
    expect((await storage.list({ prefix: "controlReceipt:" })).size).toBe(2)
    expect((await storage.list({ prefix: "controlExpiry:" })).size).toBe(1)
    await store.patch({ phase: "idle", turnID: undefined, budgetReservation: undefined, runStartedAt: undefined, sessionID: undefined })
    const reset = await instance.fetch(new Request("https://conversation/reset", { method: "POST" }))
    expect(reset.status).toBe(200)
    expect((await storage.list({ prefix: "controlReceipt:" })).size).toBe(0)
    expect((await storage.list({ prefix: "controlExpiry:" })).size).toBe(0)
    expect((await send(instance, request("steer"), true)).status).toBe(410)
  })
})

it("fails closed on an unreadable receipt for submission and lookup without changing state", async () => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sdk, store } = await active(instance, storage, "interrupt")
    const before = await store.get()
    const corrupt = { status: "acknowledged", generation: "malformed" }
    await storage.put(receiptKey, corrupt)
    for (const delivery of [...commands, "queue"] as const) {
      for (const replay of [false, true]) {
        const response = await send(instance, request(delivery), replay)
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ ok: false, error: expect.stringMatching(/do not resend.*HTTP POST messages\/replay.*original request/i) })
      }
    }
    expect(sdk.calls).toHaveLength(0)
    expect(await read(storage)).toEqual(corrupt)
    expect(await store.get()).toEqual(before)
  })
})

it("retains an ambiguous steer through restart and keeps replay-only lookup read-only", async () => {
  const conversation = "ambiguous-" + crypto.randomUUID()
  const object = () => env.CONVERSATION.getByName(conversation)
  const input = request("steer")
  const original = await runInDurableObject(object(), async (instance, { storage }) => {
    const { sdk, store, target } = await active(instance, storage, "steer")
    sdk.loseReply = true
    await expectAmbiguous(await send(instance, input), "steer", target)
    await store.patch({ phase: "idle", turnID: undefined, budgetReservation: undefined, runStartedAt: undefined })
    return target
  })
  await expect(runInDurableObject(object(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
  await runInDurableObject(object(), async (instance, { storage }) => {
    const sdk = mockSDK(instance, storage)
    const store = new ConversationStore(storage)
    await activate(store, "ses_different")
    const before = await storage.list()
    await expectAmbiguous(await send(instance, input, true), "steer", { ...original, replayed: true })
    expect(await storage.list()).toEqual(before)
    expect(sdk.calls).toHaveLength(0)
  })
})

it.each(["running", "unknown"] as const)("protects an acknowledged stop after the dequeued follow-up is %s", async phase => {
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    await runInDurableObject(stub(), async (instance, { storage }) => {
      const { sdk, store, target } = await active(instance, storage, "interrupt")
      const input = request("interrupt")
      const first = await (await send(instance, input)).json<{ queue: { id: string } }>()
      const entry = (await store.get()).queue?.[0]
      if (!entry?.turnID) throw new Error("Expected follow-up turn")
      const followUp = await store.getTurn(entry.turnID)
      if (!followUp?.controlFollowUp) throw new Error("Expected internal control follow-up marker")
      expect(publicTurn(followUp)).not.toHaveProperty("controlFollowUp")
      await store.transitionTurn(target.turnID, { state: "completed" })
      await store.transitionTurn(entry.turnID, { state: "running", startedAt: start })
      await store.patch({ queue: [], turnID: entry.turnID, sessionID: "ses_follow_up" })
      const marker = "controlUnresolved:" + entry.id
      if (phase === "unknown") {
        clock.mockReturnValue(start + 4 * day)
        await pruneDetails(store, entry.turnID, "unknown")
        expect(await storage.get(marker)).toBe(entry.turnID)
        await activate(store, "ses_successor")
      }
      clock.mockReturnValue(start + week + 1)
      expect((await send(instance, { ...request("steer"), idempotencyKey: "sweep" })).status).toBe(200)
      for (const replay of [true, false]) {
        const result = await send(instance, input, replay)
        expect(result.status).toBe(200)
        expect(await result.json()).toMatchObject({ ...first, duplicate: true, replayed: true })
      }
      expect(sdk.calls.filter(call => call.path.endsWith("/interrupt"))).toHaveLength(1)
      expect((await store.get()).queue).toEqual([])
      if (phase === "running") {
        await store.transitionTurn(entry.turnID, { state: "completed" })
        expect((await send(instance, input, true)).status).toBe(410)
      }
    })
  } finally { clock.mockRestore() }
})
