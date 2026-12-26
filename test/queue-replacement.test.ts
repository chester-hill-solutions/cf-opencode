import { env, runInDurableObject, SELF } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { ConversationAdmissions, ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationStore } from "../src/state"
import { newTurn, TURN_RETENTION_COUNT, TURN_RETENTION_MS } from "../src/turns"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

type Accepted = { queue: { id: string }; turn: { id: string } }
const original = { text: "B", idempotencyKey: "request-B" }
const replace = { ...original, replaceQueue: true }
const week = 7 * 86_400_000

async function fixture(client: number) {
  const name = defaultConversationKey("queue-replacement-" + client)
  const auth = await defaultTenantAuth(env)
  const stub = () => env.CONVERSATION.getByName(name)
  const effects = { runtime: 0, wakes: 0 }
  const hold = { reservationID: "running-hold", date: "2026-12-14", dispatched: true }
  await runInDurableObject(stub(), async (instance, { storage }) => {
    await new ConversationStore(storage).patch({ phase: "running", sessionID: "ses_existing", budgetReservation: hold })
    instance.transport = () => { effects.runtime++; throw new Error("Queue request borrowed the runtime") }
    const options = Reflect.get(Reflect.get(instance, "admissions"), "options") as ConversationAdmissionsOptions
    const jobs = options.jobs.bind(options)
    options.jobs = storage => {
      const scheduler = jobs(storage)
      return { schedule: (...args) => { effects.wakes++; return scheduler.schedule(...args) } }
    }
  })
  function request(body: object, replay = false) {
    return SELF.fetch("https://harness.test/api/conversations/" + encodeURIComponent(name) + "/messages" + (replay ? "/replay" : ""), {
      method: "POST", body: JSON.stringify(body), headers: { ...auth,
        "content-type": "application/json", "cf-connecting-ip": "192.0.2." + client },
    })
  }
  async function accept(body: object) {
    const response = await request(body)
    expect(response.status).toBe(202)
    return response.json<Accepted>()
  }
  const snapshot = () => runInDurableObject(stub(), async (_instance, { storage }) => ({
    state: await new ConversationStore(storage).get(), rows: [...await storage.list()], alarm: await storage.getAlarm(), ...effects,
  }))
  return { request, accept, snapshot, stub, hold }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

async function retry(f: Fixture, body: object, turnID: string, expected: "conflict" | "queued" | "completed" | "unknown") {
  const results = await Promise.all([true, false].map(async replay => {
    const response = await f.request(body, replay)
    return { status: response.status, body: await response.json() }
  }))
  const response = expected === "conflict"
    ? { status: 409, body: { ok: false, error: "idempotency_conflict", turnID } }
    : { status: 200, body: { duplicate: true, replayed: true, turn: { id: turnID, state: expected } } }
  expect(results).toMatchObject([response, response])
}

const modes = [
  { from: undefined, to: true }, { from: false, to: true }, { from: true, to: undefined }, { from: true, to: false },
  { from: undefined, to: false }, { from: false, to: undefined }, { from: true, to: true },
].map((mode, index) => ({ ...mode, client: index + 1 }))

it.each(modes)("retains later work when replaceQueue changes from $from to $to", async mode => {
  const f = await fixture(mode.client)
  const a = await f.accept({ text: "A", idempotencyKey: "request-A" })
  const b = await f.accept({ ...original, replaceQueue: mode.from })
  const c = await f.accept({ text: "C", idempotencyKey: "request-C" })
  const before = await f.snapshot()
  expect(before.state.budgetReservation).toEqual(f.hold)
  expect(before.state.queue?.map(item => item.id)).toEqual(mode.from ? [b.queue.id, c.queue.id] : [a.queue.id, b.queue.id, c.queue.id])
  expect(before.state.turns?.find(turn => turn.id === a.turn.id)?.state).toBe(mode.from ? "cancelled" : "queued")
  expect(before.runtime).toBe(0)
  expect(before.wakes).toBe(mode.from ? 2 : 1)
  await retry(f, { ...original, replaceQueue: mode.to }, b.turn.id, Boolean(mode.from) === Boolean(mode.to) ? "queued" : "conflict")
  await retry(f, { ...original, replaceQueue: mode.from }, b.turn.id, "queued")
  expect(await f.snapshot()).toEqual(before)
})

it("checks the normalized replacement prompt, user, model and work order as well as the mode", async () => {
  const f = await fixture(8)
  const input = { ...replace, user: "Reviewer", model: "fixture/a", workOrder: { context: "Context" } }
  const { turn } = await f.accept(input)
  const before = await f.snapshot()
  await retry(f, { ...input, delivery: "queue", text: " B ", workOrder: { context: " Context " } }, turn.id, "queued")
  for (const change of [{ text: "different" }, { user: "Other" }, { model: "fixture/b" },
    { workOrder: { context: "different" } }, { replaceQueue: false }]) {
    await retry(f, { ...input, ...change }, turn.id, "conflict")
  }
  expect(await f.snapshot()).toEqual(before)
})

it("admits one winner when append and replacement race for the same key", async () => {
  const f = await fixture(9)
  const seed = await f.accept({ text: "A", idempotencyKey: "seed" })
  const [append, replacement] = await Promise.all([f.request(original), f.request(replace)])
  expect([append.status, replacement.status].sort()).toEqual([202, 409])
  const winner = await (replacement.ok ? replacement : append).json<Accepted>()
  expect(await (replacement.ok ? append : replacement).json()).toMatchObject({ error: "idempotency_conflict", turnID: winner.turn.id })
  const before = await f.snapshot()
  expect(before.state.turns).toHaveLength(2)
  expect(before.state.queue?.map(item => item.id)).toEqual(replacement.ok ? [winner.queue.id] : [seed.queue.id, winner.queue.id])
  await retry(f, replacement.ok ? replace : original, winner.turn.id, "queued")
  await retry(f, replacement.ok ? original : replace, winner.turn.id, "conflict")
  expect(await f.snapshot()).toEqual(before)
})

it("does not infer replacement authority from a historical mode-blind digest", async () => {
  const f = await fixture(10)
  // Before #514 both modes stored the leading 128 bits of SHA-256 over [null,"queue","B"].
  const turn = newTurn({ state: "queued", delivery: "queue", digest: "13491a36c54b778c80265808f9c51485", queueID: "old" })
  await runInDurableObject(f.stub(), async (_instance, { storage }) => {
    const store = new ConversationStore(storage)
    await store.beginTurn(turn, { key: original.idempotencyKey })
    await store.enqueue({ ...original, id: "old", enqueuedAt: turn.acceptedAt, turnID: turn.id, source: "http", attempts: 0 }, 10, true)
  })
  await f.accept({ text: "C", idempotencyKey: "later" })
  const before = await f.snapshot()
  await retry(f, original, turn.id, "queued")
  await retry(f, { ...original, replaceQueue: false }, turn.id, "queued")
  await retry(f, replace, turn.id, "conflict")
  expect(await f.snapshot()).toEqual(before)
})

it.each(["completed", "unknown"] as const)("keeps replacement identity after pruning and restart with state %s", async state => {
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    const f = await fixture(state === "completed" ? 11 : 12)
    const { turn } = await f.accept(replace)
    clock.mockReturnValue(start + TURN_RETENTION_MS + 1)
    await runInDurableObject(f.stub(), async (_instance, { storage }) => {
      const store = new ConversationStore(storage)
      await store.transitionTurn(turn.id, { state, startedAt: start, finishedAt: start + 1 })
      await store.patch({ queue: [], phase: "idle", budgetReservation: undefined })
      for (let index = 0; index < TURN_RETENTION_COUNT; index++) {
        await store.beginTurn(newTurn({ state: "completed", digest: "newer-" + index, delivery: "queue" }))
      }
      expect(await store.getTurn(turn.id)).toBeUndefined()
      expect([...(await storage.list({ prefix: "submissionReceipt:" })).values()]).toMatchObject([{ id: turn.id, state }])
    })
    await expect(runInDurableObject(f.stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    clock.mockReturnValue(start + week - 1)
    await retry(f, replace, turn.id, state)
    await retry(f, original, turn.id, "conflict")
    clock.mockReturnValue(start + week)
    if (state === "completed") {
      expect((await f.request(replace, true)).status).toBe(410)
      expect((await f.accept(replace)).turn.id).not.toBe(turn.id)
    } else {
      clock.mockReturnValue(start + 2 * week)
      await retry(f, replace, turn.id, state)
      await retry(f, original, turn.id, "conflict")
    }
  } finally { clock.mockRestore() }
})

it.each([false, true])("rejects a turnless key first seen during admission with replaceQueue=%s", async replaceQueue => {
  const f = await fixture(replaceQueue ? 13 : 14)
  await runInDurableObject(f.stub(), async (instance, { storage }) => {
    const admissions = Reflect.get(instance, "admissions") as ConversationAdmissions
    const enqueue = admissions.enqueue.bind(admissions)
    vi.spyOn(admissions, "enqueue").mockImplementationOnce(async (...args) => {
      await new ConversationStore(storage).enqueue({ ...original, id: "legacy", source: "http", enqueuedAt: Date.now(), attempts: 0 })
      return enqueue(...args)
    })
  })
  const response = await f.request({ ...original, replaceQueue })
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ ok: false, error: "idempotency_conflict" })
  const after = await f.snapshot()
  expect(after.state.queue?.map(entry => entry.id)).toEqual(["legacy"])
  expect(after.state.turns ?? []).toEqual([])
  expect(after.wakes).toBe(0)
})
