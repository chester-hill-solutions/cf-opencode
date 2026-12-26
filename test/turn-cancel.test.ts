import { describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationStore, type ConversationState } from "../src/state"
import { cancelTurn } from "../src/conversation/turn-replies"
import { newTurn, publicTurn } from "../src/turns"
import { ConversationDeliveryControls, type ConversationDeliveryControlsOptions } from "../src/conversation/delivery-controls"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

/**
 * R1-4b cancellation targets exactly one turn. A cancel must never clear a
 * newer follow-up, and an acknowledgement never settles accounting.
 */

const store = (runtime: DurableObjectState) => new ConversationStore(runtime.storage)

function delivery(runtime: DurableObjectState, turns: ConversationStore, overrides: Partial<ConversationDeliveryControlsOptions> = {}) {
  return new ConversationDeliveryControls({
    storage: runtime.storage, store: turns,
    withLock: (task) => task(),
    unavailable: async () => false,
    runtimeAvailable: () => true,
    admitting: () => false,
    queueLimit: 10,
    steer: async () => {},
    interrupt: async () => {},
    schedule: async () => {},
    cancelAdmission: async () => {},
    event: async () => {},
    ...overrides,
  })
}

describe("turn cancellation", () => {
  it("keeps legacy interrupt acknowledgements unconfirmed in public status", () => {
    const turn = newTurn({ delivery: "queue", digest: "d", state: "running" })
    const status = publicTurn({ ...turn, cancellation: { requested: true, observedStop: true, settled: false } })
    expect(status.cancellation).toEqual({ requested: true, observedStop: false, settled: false })
  })

  it("clears only the queued turn it targets", async () => {
    const stub = env.CONVERSATION.getByName("cancel:queued")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = newTurn({ delivery: "queue", digest: "d", state: "queued" })
      await turns.beginTurn({ ...turn, queueID: "q1" })
      await runtime.storage.put("state", {
        ...(await runtime.storage.get<ConversationState>("state")),
        phase: "queued",
        queue: [
          { id: "q1", enqueuedAt: 1, source: "http", text: "first", turnID: turn.id, attempts: 0 },
          { id: "q2", enqueuedAt: 2, source: "http", text: "newer", attempts: 0 },
        ],
      })
      let scheduled: string | undefined
      const controls = delivery(runtime, turns, { schedule: async () => { scheduled = (await turns.get()).queue?.[0]?.id } })
      const response = await cancelTurn(controls, turn.id)
      return {
        status: response.status,
        body: await response.json(),
        state: await runtime.storage.get<ConversationState>("state"),
        scheduled,
      }
    })

    expect(result.status).toBe(202)
    expect(result.body).toMatchObject({ ok: true, cancellation: { requested: true, queuedCleared: true, observedStop: false, settled: true } })
    expect(result.state?.queue?.map((entry) => entry.id)).toEqual(["q2"])
    expect(result.state?.turns?.[0]?.state).toBe("cancelled")
    expect(result.scheduled).toBe("q2")
  })

  it("cancels the admission wake when the last queued turn is removed", async () => {
    const stub = env.CONVERSATION.getByName("cancel:last-queued")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = newTurn({ delivery: "queue", digest: "d", state: "queued" })
      await turns.beginTurn({ ...turn, queueID: "q-last" })
      await runtime.storage.put("state", {
        ...(await runtime.storage.get<ConversationState>("state")),
        phase: "queued",
        queue: [{ id: "q-last", enqueuedAt: 1, source: "http", text: "last", turnID: turn.id, attempts: 0 }],
      })
      let cancelled = false
      const controls = delivery(runtime, turns, { cancelAdmission: async () => { cancelled = true } })
      const response = await cancelTurn(controls, turn.id)
      return { status: response.status, cancelled, queue: (await turns.get()).queue }
    })
    expect(result).toEqual({ status: 202, cancelled: true, queue: [] })
  })

  it("stops the active turn and preserves the waiting queue", async () => {
    const stub = env.CONVERSATION.getByName("cancel:active")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = newTurn({ delivery: "queue", digest: "d", state: "running" })
      await turns.beginTurn(turn, { active: true })
      await runtime.storage.put("state", {
        ...(await runtime.storage.get<ConversationState>("state")),
        phase: "running",
        sessionID: "ses_c",
        queue: [{ id: "q-next", enqueuedAt: 3, source: "http", text: "follow-up", attempts: 0 }],
      })
      let beforeRPC: unknown
      const controls = delivery(runtime, turns, {
        interrupt: async () => { beforeRPC = (await turns.getTurn(turn.id))?.cancellation },
      })
      const response = await cancelTurn(controls, turn.id)
      const state = await runtime.storage.get<ConversationState>("state")
      return { status: response.status, body: await response.json(), queue: state?.queue, turn: state?.turns?.[0], beforeRPC }
    })

    expect(result.status).toBe(202)
    expect(result.body).toMatchObject({ cancellation: { requested: true, queuedCleared: false, observedStop: false, settled: false } })
    expect(result.queue?.map((entry) => entry.id)).toEqual(["q-next"])
    expect(result.beforeRPC).toEqual({ requested: true, observedStop: false, settled: false, requestedAt: expect.any(Number) })
    expect(result.turn?.cancellation).toEqual(result.beforeRPC)
  })

  it("refuses a terminal turn and a turn that is not the active one", async () => {
    const stub = env.CONVERSATION.getByName("cancel:refusals")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const done = newTurn({ delivery: "queue", digest: "d", state: "completed" })
      const other = newTurn({ delivery: "queue", digest: "e", state: "running" })
      await turns.beginTurn(done)
      await turns.beginTurn(other, { active: true })
      const terminal = await cancelTurn(delivery(runtime, turns), done.id)
      const wrong = await cancelTurn(delivery(runtime, turns), "turn_missing")
      return {
        terminal: { status: terminal.status, body: await terminal.json() },
        unknown: { status: wrong.status, body: await wrong.json() },
      }
    })

    expect(result.terminal).toEqual({ status: 409, body: { ok: false, error: "already_terminal" } })
    expect(result.unknown).toEqual({ status: 404, body: { error: "unknown_turn" } })
  })

  it("cannot interrupt a successor in the same session while waiting for the stop check", async () => {
    const stub = env.CONVERSATION.getByName("cancel:successor")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = newTurn({ delivery: "queue", digest: "d", state: "running" })
      const successor = newTurn({ delivery: "queue", digest: "e", state: "running" })
      await turns.beginTurn(turn, { active: true })
      await turns.patch({ phase: "running", sessionID: "ses_c" })
      let interrupted = 0
      const controls = delivery(runtime, turns, {
        unavailable: async () => {
          await turns.transitionTurn(turn.id, { state: "completed" })
          await turns.beginTurn(successor, { active: true })
          return false
        },
        interrupt: async () => { interrupted++ },
      })
      const response = await cancelTurn(controls, turn.id)
      return { status: response.status, body: await response.json(), interrupted }
    })
    expect(result).toEqual({ status: 409, body: { ok: false, error: "cannot_target" }, interrupted: 0 })
  })

  it("refuses a cold stop and preserves the following queue and dispatched hold", async () => {
    const stub = env.CONVERSATION.getByName("cancel:cold")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = newTurn({ delivery: "queue", digest: "d", state: "running" })
      await turns.beginTurn(turn, { active: true })
      await turns.patch({
        phase: "running", sessionID: "ses_c", budgetReservation: { reservationID: "held", dispatched: true },
        queue: [{ id: "q-next", enqueuedAt: 3, source: "http", text: "follow-up", attempts: 0 }],
      })
      const response = await cancelTurn(delivery(runtime, turns, { runtimeAvailable: () => false }), turn.id)
      const { queue, budgetReservation } = await turns.get()
      return { status: response.status, body: await response.json(), queue, budgetReservation, turn: await turns.getTurn(turn.id) }
    })
    expect(result.status).toBe(409)
    expect(result.body).toEqual({ ok: false, error: "runtime_unavailable" })
    expect(result.queue?.map(({ id }) => id)).toEqual(["q-next"])
    expect(result.budgetReservation?.reservationID).toBe("held")
    expect(result.turn?.cancellation).toBeUndefined()
  })

  it("retains a requested stop after a lost acknowledgement and fences a duplicate", async () => {
    const stub = env.CONVERSATION.getByName("cancel:ambiguous")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = newTurn({ delivery: "queue", digest: "d", state: "running" })
      await turns.beginTurn(turn, { active: true })
      await turns.patch({ phase: "running", sessionID: "ses_c" })
      let interrupted = 0
      const controls = delivery(runtime, turns, {
        interrupt: async () => { interrupted++; throw new Error("acknowledgement lost") },
      })
      const first = await cancelTurn(controls, turn.id)
      const second = await cancelTurn(controls, turn.id)
      return { first: first.status, second: second.status, interrupted, cancellation: (await turns.getTurn(turn.id))?.cancellation }
    })
    expect(result).toEqual({
      first: 502, second: 409, interrupted: 1,
      cancellation: { requested: true, observedStop: false, settled: false, requestedAt: expect.any(Number) },
    })
  })

  it("does not remove a queued turn claimed for admission", async () => {
    const stub = env.CONVERSATION.getByName("cancel:claimed")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = { ...newTurn({ delivery: "queue", digest: "d", state: "queued" }), queueID: "q-claim" }
      await turns.beginTurn(turn)
      await turns.patch({
        phase: "admitting",
        queue: [{ id: "q-claim", enqueuedAt: 3, source: "http", text: "claimed", attempts: 0, turnID: turn.id }],
      })
      const response = await cancelTurn(delivery(runtime, turns), turn.id)
      return { status: response.status, body: await response.json(), state: await turns.get() }
    })
    expect(result.status).toBe(409)
    expect(result.body).toEqual({ ok: false, error: "cannot_target" })
    expect(result.state.turns?.[0]?.state).toBe("queued")
    expect(result.state.queue?.[0]?.id).toBe("q-claim")
  })

  it("keeps a waiting turn when rescheduling the next FIFO entry fails", async () => {
    const stub = env.CONVERSATION.getByName("cancel:schedule-failure")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const turn = { ...newTurn({ delivery: "queue", digest: "d", state: "queued" }), queueID: "q1" }
      await turns.beginTurn(turn)
      await turns.patch({
        phase: "queued",
        queue: [
          { id: "q1", enqueuedAt: 1, source: "http", text: "first", turnID: turn.id, attempts: 0 },
          { id: "q2", enqueuedAt: 2, source: "http", text: "next", attempts: 0 },
        ],
      })
      const controls = delivery(runtime, turns, { schedule: async () => { throw new Error("alarm unavailable") } })
      const response = await cancelTurn(controls, turn.id)
      return { status: response.status, state: await turns.get() }
    })
    expect(result.status).toBe(503)
    expect(result.state.turns?.[0]?.state).toBe("queued")
    expect(result.state.queue?.map(({ id }) => id)).toEqual(["q1", "q2"])
  })

  it("serves the public cancel route without starting a turn", async () => {
    const key = defaultConversationKey("cancel:route")
    const stub = env.CONVERSATION.getByName(key)
    const turn = await runInDurableObject(stub, async (_instance, runtime) => {
      const turns = store(runtime)
      const record = newTurn({ delivery: "queue", digest: "d", state: "queued" })
      await turns.beginTurn({ ...record, queueID: "q-route" })
      await runtime.storage.put("state", {
        ...(await runtime.storage.get<ConversationState>("state")),
        phase: "queued",
        queue: [{ id: "q-route", enqueuedAt: 1, source: "http", text: "waiting", turnID: record.id, attempts: 0 }],
      })
      return record.id
    })
    const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/turns/${turn}/cancel`, {
      method: "POST",
      headers: await defaultTenantAuth(env),
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ ok: true, cancellation: { queuedCleared: true, settled: true } })
  })
})
