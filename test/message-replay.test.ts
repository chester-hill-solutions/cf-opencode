import { env, runInDurableObject, SELF } from "cloudflare:test"
import { expect, it } from "vitest"
import { ConversationStore } from "../src/state"
import { admitTurn, turnDigest, type TurnRecord } from "../src/turns"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

it("replays the original Work receipt after key rollover without admitting another turn", async () => {
  const key = defaultConversationKey("work-replay-capacity")
  const stub = env.CONVERSATION.getByName(key)
  const auth = await defaultTenantAuth(env)
  const input = { text: "update fixture", delivery: "queue", idempotencyKey: "original-key" }
  const now = Date.now() - 1_000
  const digest = await turnDigest({ text: input.text, delivery: "queue" })
  const turn: TurnRecord = { id: "turn_original", state: "completed", acceptedAt: now, delivery: "queue", digest }
  // Simulate a lost response, then real admissions in this same conversation.
  // Use the production retention sweep rather than seeding an oversized key map.
  const seed = async (storage: DurableObjectStorage) => {
    const store = new ConversationStore(storage)
    let state = await store.get()
    for (let index = 0; index < 200; index++) {
      const entry = index === 0 ? turn : { ...turn, id: `turn_${index}`, acceptedAt: now + index }
      const key = index === 0 ? input.idempotencyKey : `key-${index}`
      const { next } = admitTurn(state, entry, { key, now: entry.acceptedAt })
      if (!next) throw new Error("Expected a distinct admission")
      state = next
    }
    await store.patch({ turns: state.turns, turnKeys: state.turnKeys })
  }
  let runtimeBorrows = 0
  await runInDurableObject(stub, async (instance, state) => {
    instance.transport = () => { runtimeBorrows++; throw new Error("Replay must not borrow the runtime") }
    await seed(state.storage)
  })

  const url = `https://harness.test/api/conversations/${encodeURIComponent(key)}/messages`
  const request = (suffix: "" | "/replay", body = input) => SELF.fetch(url + suffix, {
    method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body),
  })
  expect((await SELF.fetch(url + "/replay", { method: "POST" })).status).toBe(401)
  const missing = await request("/replay", { ...input, idempotencyKey: "never-accepted" })
  expect(missing.status).toBe(410)
  expect(await missing.json()).toMatchObject({ error: "submission_key_missing", disposition: "missing" })
  const retained = await request("/replay")
  expect(retained.status).toBe(200)
  const receipt = await retained.json()
  expect(receipt).toMatchObject({ replayed: true, duplicate: true, turn: { id: turn.id, state: "completed" } })
  const conflict = await request("/replay", { ...input, text: "changed" })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict" })

  for (const newer of [200, 201]) {
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new ConversationStore(state.storage)
      const entry = { ...turn, id: `turn_${newer}`, acceptedAt: now + newer }
      expect((await store.beginTurn(entry, { key: `key-${newer}` })).kind).toBe("created")
    })
    const retries = await Promise.all([request("/replay"), request(""), request("")])
    for (const retry of retries) {
      expect(retry.status).toBe(200)
      expect(await retry.json()).toEqual(receipt)
    }
    for (const path of ["", "/replay"] as const) {
      const changed = await request(path, { ...input, text: "changed" })
      expect(changed.status).toBe(409)
      expect(await changed.json()).toMatchObject({ error: "idempotency_conflict", turnID: turn.id })
    }
    await runInDurableObject(stub, async (_instance, state) => {
      const current = await new ConversationStore(state.storage).get()
      expect(current.turns).toHaveLength(newer + 1)
      expect(current.turns?.[0]).toMatchObject(turn)
      expect(JSON.stringify(current.turns)).not.toContain(input.idempotencyKey)
      expect(JSON.stringify(current.turns)).not.toContain(input.text)
      expect(Object.keys(current.turnKeys ?? {})).toHaveLength(200)
      expect(current.turnKeys?.[input.idempotencyKey]).toBeUndefined()
      expect(current.queue ?? []).toEqual([])
      expect(current.sessionID).toBeUndefined()
      expect(current.budgetReservation).toBeUndefined()
    })
  }
  expect(runtimeBorrows).toBe(0)
})

it("retains one exact structured order, with normalized replay and legacy plain-message identity", async () => {
  const key = defaultConversationKey("structured-exact-replay")
  const stub = env.CONVERSATION.getByName(key)
  let runtimeBorrows = 0
  await runInDurableObject(stub, (instance) => {
    instance.transport = () => { runtimeBorrows++; throw new Error("An order receipt must not borrow the runtime") }
  })
  const url = `https://harness.test/api/conversations/${encodeURIComponent(key)}`
  const headers = { ...await defaultTenantAuth(env), "content-type": "application/json" }
  const request = (suffix: string, body?: unknown) => SELF.fetch(url + suffix, body === undefined
    ? { headers }
    : { method: "POST", headers, body: JSON.stringify(body) })
  const invalid = await request("/messages", { text: "goal", workOrder: { allowPush: true } })
  expect(invalid.status).toBe(400)
  expect(await invalid.json()).toMatchObject({ error: "invalid_work_order" })
  const order = { goal: "goal", context: "fixture source", constraints: "one file", acceptanceCriteria: "tests pass" }
  const { goal, ...details } = order
  const input = { text: goal, workOrder: details, idempotencyKey: "one-order" }
  const first = await request("/messages", input)
  expect(first.status).toBe(202)
  const { turn } = await first.json<{ turn: { id: string; workOrder: unknown } }>()
  expect(turn.workOrder).toEqual(order)
  const direct = await request(`/turns/${turn.id}`)
  expect(await direct.json()).toMatchObject({ turn: { id: turn.id, workOrder: order } })
  const list = await request("/turns")
  const summaries = await list.json<{ turns: unknown[] }>()
  expect(summaries.turns).toMatchObject([{ id: turn.id }])
  expect(summaries.turns[0]).not.toHaveProperty("workOrder")
  const replay = await request("/messages/replay", { ...input, text: " goal ", workOrder: {
    acceptanceCriteria: " tests pass ", context: "fixture source", constraints: "one file",
  } })
  expect(await replay.json()).toMatchObject({ replayed: true, turn: { id: turn.id, workOrder: order } })
  const conflict = await request("/messages", { ...input, workOrder: { ...details, constraints: "two files" } })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict" })
  const plain = await request("/messages", { text: goal, idempotencyKey: "plain" })
  expect(plain.status).toBe(202)
  const plainTurn = await plain.json<{ turn: { id: string } }>()
  const blank = await request("/messages/replay", { text: goal, idempotencyKey: "plain", workOrder: { context: " " } })
  expect(await blank.json()).toMatchObject({ replayed: true, turn: { id: plainTurn.turn.id } })
  await runInDurableObject(stub, async (_instance, state) => {
    const store = new ConversationStore(state.storage)
    const current = await store.get()
    expect(current.turns).toHaveLength(2)
    expect(current.queue?.[0]?.text).toBe("goal\n\nSelected context and source:\nfixture source\n\nConstraints:\none file\n\nAcceptance criteria:\ntests pass")
    const storedTurn = current.turns?.find(candidate => candidate.id === turn.id)
    if (!storedTurn) throw new Error("missing structured turn")
    expect(await store.turnWorkOrder(storedTurn)).toEqual(order)
    await store.abandonTurn(turn.id, input.idempotencyKey)
    expect(await store.turnWorkOrder(storedTurn)).toBeUndefined()
  })
  expect(runtimeBorrows).toBe(0)
})

it("keeps a chat goal on one turn without changing ordinary message retention", async () => {
  const key = defaultConversationKey("chat-replay")
  const auth = await defaultTenantAuth(env)
  await runInDurableObject(env.CONVERSATION.getByName(key), instance => {
    instance.transport = () => { throw new Error("The chat receipt must not borrow a runtime") }
  })
  const request = (path: string, body?: unknown) => SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const input = { text: "Chat goal", delivery: "queue", idempotencyKey: "chat-key", workOrder: { retainGoal: true } }
  expect((await request("/messages", { ...input, workOrder: { retainGoal: true, context: "ambiguous" } })).status).toBe(400)
  const accepted = await request("/messages", input)
  expect(accepted.status).toBe(202)
  const { turn } = await accepted.json<{ turn: { id: string } }>()
  expect(await (await request(`/turns/${turn.id}`)).json()).toMatchObject({ turn: { workOrder: { goal: input.text } } })
  expect(await (await request("/turns")).text()).not.toContain(input.text)
  expect(await (await request("/messages/replay", input)).json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
  expect((await request("/messages/replay", { ...input, workOrder: undefined })).status).toBe(409)
})
