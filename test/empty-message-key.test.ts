import { env, runInDurableObject, SELF } from "cloudflare:test"
import { beforeAll, expect, it, vi } from "vitest"
import { messageRoute } from "../src/index-messages"
import { ConversationStore } from "../src/state"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const text = "synthetic follow-up"
const longest = "Drift:_-" + "A".repeat(120)
const invalid = { error: "invalid idempotencyKey" }

let tenantToken = ""
beforeAll(async () => { tenantToken = await defaultTenantKey(env) })

function request(client: number, body: object, replay = false, token = tenantToken) {
  const url = "https://harness.test/api/conversations/" + encodeURIComponent(defaultConversationKey("message-key-" + client)) + "/messages"
  return new Request(url + (replay ? "/replay" : ""), {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "cf-connecting-ip": "192.0.2." + client },
  })
}

it.each(["queue", "steer", "interrupt"])("rejects an empty %s key before recording or forwarding either request", async delivery => {
  const record = vi.fn()
  const conversation = { fetch: vi.fn(async () => Response.json({ accepted: true })) }
  const body = { text, delivery, idempotencyKey: "" }
  const results = []
  for (const replayOnly of [false, true]) {
    const response = await messageRoute(request(1, body, replayOnly), conversation, record, { replayOnly })
    results.push({ status: response.status, body: await response.json() })
  }
  expect({ recorded: record.mock.calls.length, forwarded: conversation.fetch.mock.calls.length }).toEqual({ recorded: 0, forwarded: 0 })
  expect(results).toEqual([{ status: 400, body: invalid }, { status: 400, body: invalid }])
})

it("forwards boundary keys unchanged and leaves omitted keys absent", async () => {
  const record = vi.fn()
  const forwarded: object[] = []
  const conversation = { async fetch(url: string, init?: RequestInit) {
    forwarded.push(await new Request(url, init).json<object>())
    return Response.json({ ok: true })
  } }
  for (const body of [{ text }, { text, idempotencyKey: "0" }, { text, idempotencyKey: longest }]) {
    for (const replayOnly of [false, true]) {
      await messageRoute(request(2, body, replayOnly), conversation, record, { replayOnly })
    }
  }
  expect(record).toHaveBeenCalledTimes(3)
  expect(forwarded).toEqual([{ text, transport: "http" }, { text, transport: "http" },
    ...["0", longest].flatMap(idempotencyKey => Array(2).fill({ text, transport: "http", idempotencyKey }))])
})

async function fixture(client: number) {
  const stub = env.CONVERSATION.getByName(defaultConversationKey("message-key-" + client))
  const controls: string[] = []
  await runInDurableObject(stub, async (instance, { storage }) => {
    await new ConversationStore(storage).patch({ phase: "running", sessionID: "ses_existing",
      budgetReservation: { reservationID: "held", date: "2026-12-14", dispatched: true } })
    const options = Reflect.get(Reflect.get(instance, "deliveryControls"), "options")
    options.runtimeAvailable = () => true
    options.steer = async () => { controls.push("steer") }
    options.interrupt = async () => { controls.push("interrupt") }
  })
  const send = (body: object, replay = false) => SELF.fetch(request(client, body, replay))
  const snapshot = () => runInDurableObject(stub, async (_instance, { storage }) => ({
    rows: [...await storage.list()], state: await new ConversationStore(storage).get(), alarm: await storage.getAlarm(),
  }))
  return { send, snapshot, controls }
}

it("rejects empty keys through both public endpoints without steering, interrupting or queuing", async () => {
  const f = await fixture(3)
  const before = await f.snapshot()
  const results = []
  for (const delivery of ["queue", "steer", "interrupt"]) {
    for (const replay of [false, true]) {
      const response = await f.send({ text, delivery, idempotencyKey: "" }, replay)
      results.push({ status: response.status, body: await response.json() })
    }
  }
  expect(results).toEqual(Array(6).fill({ status: 400, body: invalid }))
  expect(f.controls).toEqual([])
  expect(await f.snapshot()).toEqual(before)
})

it("rejects an empty-key replacement twice without cancelling intervening follow-ups", async () => {
  const f = await fixture(4)
  const replace = { text, replaceQueue: true, idempotencyKey: "" }
  expect((await f.send({ text: "first", idempotencyKey: "first" })).status).toBe(202)
  const first = await f.send(replace)
  expect((await f.send({ text: "later", idempotencyKey: "later" })).status).toBe(202)
  const before = await f.snapshot()
  const lookup = await f.send(replace, true)
  const repeated = await f.send(replace)
  expect([first.status, lookup.status, repeated.status]).toEqual([400, 400, 400])
  expect(before.state.queue?.map(entry => entry.text)).toEqual(["first", "later"])
  expect(await f.snapshot()).toEqual(before)
})

it("does not trim, coerce or truncate invalid public keys, and authenticates first", async () => {
  const f = await fixture(5)
  const before = await f.snapshot()
  for (const replay of [false, true]) {
    expect((await SELF.fetch(request(5, { text, idempotencyKey: "" }, replay, "invalid"))).status).toBe(401)
    for (const idempotencyKey of [null, 0, false, [], {}, " ", " valid ", longest + "a"]) {
      const response = await f.send({ text, idempotencyKey }, replay)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual(invalid)
    }
  }
  expect(await f.snapshot()).toEqual(before)
})

it("accepts public keys of length 1 and 128 with stable receipts and allows ordinary unkeyed submission", async () => {
  const f = await fixture(6)
  expect((await f.send({ text })).status).toBe(202)
  const missing = await f.send({ text }, true)
  expect(missing.status).toBe(400)
  expect(await missing.json()).toMatchObject({ error: "idempotencyKey is required" })
  for (const idempotencyKey of ["0", longest]) {
    const body = { text, idempotencyKey }
    const accepted = await f.send(body)
    expect(accepted.status).toBe(202)
    const { turn } = await accepted.json<{ turn: { id: string } }>()
    for (const replay of [false, true]) {
      const retry = await f.send(body, replay)
      expect(retry.status).toBe(200)
      expect(await retry.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
    }
  }
  const { state } = await f.snapshot()
  expect(state.queue?.map(entry => entry.idempotencyKey)).toEqual([undefined, "0", longest])
})

it("forwards valid keyed controls once and supports their public replay", async () => {
  const f = await fixture(7)
  for (const [delivery, idempotencyKey] of [["steer", "0"], ["interrupt", longest]] as const) {
    const body = { text, delivery, idempotencyKey }
    expect((await f.send(body)).status).toBe(200)
    const lookup = await f.send(body, true)
    expect(lookup.status).toBe(200)
    expect(await lookup.json()).toMatchObject({ delivery, outcome: "acknowledged", replayed: true })
  }
  expect(f.controls).toEqual(["steer", "interrupt"])
})
