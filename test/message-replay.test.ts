import { env, runInDurableObject, SELF } from "cloudflare:test"
import { expect, it } from "vitest"
import { ConversationStore } from "../src/state"
import { turnDigest, type TurnRecord } from "../src/turns"

it("recovers the original Work receipt until key eviction and never admits missing replay", async () => {
  const key = "work-replay-capacity"
  const stub = env.CONVERSATION.getByName(key)
  const input = { text: "update fixture", delivery: "queue", idempotencyKey: "original-key" }
  const now = Date.now()
  const digest = await turnDigest({ text: input.text, delivery: "queue" })
  const turn: TurnRecord = { id: "turn_original", state: "completed", acceptedAt: now, delivery: "queue", digest }
  const turnKeys = Object.fromEntries([[input.idempotencyKey, { turnID: turn.id, digest, at: now }],
    ...Array.from({ length: 199 }, (_, index) => [`key-${index}`, { turnID: `turn-${index}`, digest: "other-digest", at: now + index + 1 }] as const)])
  let runtimeBorrows = 0
  await runInDurableObject(stub, async (instance, state) => {
    instance.transport = () => { runtimeBorrows++; throw new Error("Replay must not borrow the runtime") }
    await new ConversationStore(state.storage).patch({ turns: [turn], turnKeys })
  })

  const url = `https://harness.test/api/conversations/${key}/messages/replay`
  const replay = (body = input) => SELF.fetch(url, {
    method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" }, body: JSON.stringify(body),
  })
  expect((await SELF.fetch(url, { method: "POST" })).status).toBe(401)
  const retained = await replay()
  expect(retained.status).toBe(200)
  expect(await retained.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
  const conflict = await replay({ ...input, text: "changed" })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict" })

  await runInDurableObject(stub, (_instance, state) => new ConversationStore(state.storage).patch({
    turnKeys: { ...turnKeys, newest: { turnID: "turn_newest", digest: "other-digest", at: now + 200 } },
  }))
  const evicted = await replay()
  expect(evicted.status).toBe(410)
  expect(await evicted.json()).toMatchObject({ error: "submission_key_missing", disposition: "missing" })
  await runInDurableObject(stub, async (_instance, state) => {
    const current = await new ConversationStore(state.storage).get()
    expect(current.turns).toEqual([turn])
    expect(current.queue ?? []).toEqual([])
    expect(current.sessionID).toBeUndefined()
    expect(current.budgetReservation).toBeUndefined()
  })
  expect(runtimeBorrows).toBe(0)
})

it("retains one exact structured order, with normalized replay and legacy plain-message identity", async () => {
  const key = "structured-exact-replay"
  const stub = env.CONVERSATION.getByName(key)
  let runtimeBorrows = 0
  await runInDurableObject(stub, (instance) => {
    instance.transport = () => { runtimeBorrows++; throw new Error("An order receipt must not borrow the runtime") }
  })
  const url = `https://harness.test/api/conversations/${key}`
  const headers = { authorization: "Bearer test-token", "content-type": "application/json" }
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
  const key = "chat-replay"
  await runInDurableObject(env.CONVERSATION.getByName(key), instance => {
    instance.transport = () => { throw new Error("The chat receipt must not borrow a runtime") }
  })
  const request = (path: string, body?: unknown) => SELF.fetch(`https://harness.test/api/conversations/${key}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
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
