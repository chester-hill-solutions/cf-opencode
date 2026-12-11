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
