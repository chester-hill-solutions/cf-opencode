import { beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import type { BudgetReservation } from "../src/state"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { newTurn } from "../src/turns"

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")

async function post(path: string, body: unknown, target = settings()): Promise<Response> {
  return target.fetch(`https://settings${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

async function clearSettings(): Promise<void> {
  await runInDurableObject(settings(), async (_instance, state) => {
    await state.storage.deleteAll()
  })
  await post("/put", { dailyBudgetUSD: 0 })
}

describe("conversation budget reservation helpers", () => {
  beforeEach(clearSettings)

  it("persists the grant before marking dispatch and only grants dispatch once", async () => {
    const stub = env.CONVERSATION.getByName("budget-helper-dispatch")
    const result = await runInDurableObject(stub, async (instance) => {
      const acquired = await instance.acquireBudgetReservation()
      if (acquired.kind !== "granted") throw new Error(`expected grant, got ${acquired.kind}`)
      const before = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        budgetReservation?: unknown
      }
      const turn = newTurn({ delivery: "queue", digest: "slack-request", state: "accepted" })
      const firstDispatch = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline-1", { turn })
      const state = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        budgetReservation?: unknown
        runStartedAt?: number
        turnBaseline?: string
        turnID?: string
        turns?: unknown[]
      }
      const duplicateDispatch = await instance.markBudgetReservationDispatched(acquired.reservation, "baseline-1")
      const retry = await instance.acquireBudgetReservation()
      return {
        reservation: acquired.reservation,
        before,
        state,
        firstDispatch,
        duplicateDispatch,
        retryKind: retry.kind,
      }
    })

    expect(result.before.budgetReservation).toEqual({ ...result.reservation, dispatched: false })
    expect(result.state.budgetReservation).toEqual({ ...result.reservation, dispatched: true })
    expect(result.state.turnBaseline).toBe("baseline-1")
    expect(result.state.runStartedAt).toEqual(expect.any(Number))
    expect(result.state.turns).toEqual([expect.objectContaining({ id: result.state.turnID, state: "dispatched", reservationID: result.reservation.reservationID })])
    expect(result.firstDispatch).toBe(true)
    expect(result.duplicateDispatch).toBe(false)
    expect(result.retryKind).toBe("already-dispatched")
  })

  it("does not release a newer hold through a stale captured reference", async () => {
    const stub = env.CONVERSATION.getByName("budget-helper-stale-release")
    const result = await runInDurableObject(stub, async (instance) => {
      const first = await instance.acquireBudgetReservation()
      if (first.kind !== "granted") throw new Error(`expected first grant, got ${first.kind}`)
      const firstReleased = await instance.releaseBudgetReservation(first.reservation)
      const second = await instance.acquireBudgetReservation()
      if (second.kind !== "granted") throw new Error(`expected second grant, got ${second.kind}`)
      const staleRelease = await instance.releaseBudgetReservation(first.reservation)
      const state = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        budgetReservation?: unknown
      }
      const today = await (await settings().fetch("https://settings/usage/today")).json() as {
        reservedUSD?: number
      }
      return {
        firstReservation: first.reservation,
        firstReleased,
        secondReservation: second.reservation,
        staleRelease,
        state,
        today,
      }
    })

    expect(result.firstReleased).toBe(true)
    expect(result.staleRelease).toBe(false)
    expect(result.state.budgetReservation).toEqual(result.secondReservation)
    expect(result.today.reservedUSD).toBe(0.1)
  })

  it("returns structured denial amounts without retaining a proposed local hold", async () => {
    await post("/put", { dailyBudgetUSD: 0.05 })
    const stub = env.CONVERSATION.getByName("budget-helper-denial")
    const result = await runInDurableObject(stub, async (instance) => {
      const reservationResult = await instance.acquireBudgetReservation()
      const state = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        budgetReservation?: unknown
      }
      return { result: reservationResult, state }
    })

    // A fixed $0.10 estimate exceeds the enabled $0.05 cap.
    expect(result.result).toMatchObject({
      kind: "denied",
      spentUSD: 0,
      reservedUSD: 0,
      budgetUSD: 0.05,
      message: "daily budget reached ($0.00 spent + $0.00 reserved of $0.05)",
    })
    expect(result.state.budgetReservation).toBeUndefined()
  })

  it("clears only the local proposal after a definitive legacy migration conflict", async () => {
    const stub = env.CONVERSATION.getByName("budget-helper-legacy-migration")
    const result = await runInDurableObject(stub, async (instance) => {
      const target = instance as unknown as { ctx: { id: { toString(): string } } }
      const seeded = await post("/usage", {
        conversationID: target.ctx.id.toString(),
        date: new Date().toISOString().slice(0, 10),
        costUSD: 0.25,
        input: 10,
        output: 2,
      })
      expect(seeded.ok).toBe(true)
      const reservation = await instance.acquireBudgetReservation()
      const state = await (await instance.fetch(new Request("https://conversation/state"))).json() as {
        budgetReservation?: unknown
      }
      const today = await (await settings().fetch("https://settings/usage/today")).json() as {
        reservedUSD?: number
      }
      return { reservation, state, today }
    })
    expect(result.reservation.kind).toBe("conflict")
    if (result.reservation.kind !== "conflict") throw new Error("expected legacy migration conflict")
    expect(result.reservation.message).toContain("legacy usage")
    expect(result.state.budgetReservation).toBeUndefined()
    expect(result.today.reservedUSD).toBe(0)
  })
})

const origin = "2026-12-17"
const nextDay = "2026-12-18"

async function budgetAgent(id: string) {
  const agent = await seedTenantBinding(env, {
    teamID: "T" + id, agent: { tenantID: "budget-" + id, agentID: "agent-" + id },
  })
  const authority = () => env.SETTINGS.getByName(agentSettingsName(agent))
  const send = (path: string, body: unknown) => post(path, body, authority())
  expect((await send("/put", { dailyBudgetUSD: 0.15 })).ok).toBe(true)
  const conversation = (thread: string) => {
    const key = conversationKey(agent, "C1:" + thread)
    const stub = () => env.CONVERSATION.getByName(key)
    return {
      id: stub().id.toString(),
      acquire: () => runInDurableObject(stub(), instance => instance.acquireBudgetReservation()),
      dispatch: (hold: BudgetReservation) => runInDurableObject(stub(), instance =>
        instance.markBudgetReservationDispatched(hold, "synthetic-baseline")),
      release: (hold: BudgetReservation) => runInDurableObject(stub(), instance => instance.releaseBudgetReservation(hold)),
      restart: () => expect(runInDurableObject(stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i),
    }
  }
  return {
    send, conversation,
    restart: () => expect(runInDurableObject(authority(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i),
    today: async () => (await authority().fetch("https://settings/usage/today")).json(),
    rows: () => runInDurableObject(authority(), (_, ctx) => ctx.storage.list({ prefix: "usage:" })),
  }
}

it("serializes the last allocation across Conversation actors and retains its original day through restart", async () => {
  vi.setSystemTime(new Date(origin + "T23:59:00Z"))
  try {
    const agent = await budgetAgent("a")
    const sibling = await budgetAgent("b")
    const prior = { conversationID: "earlier", sessionID: "s", sourceID: "prior", date: origin, costUSD: 0.05, input: 1, output: 1 }
    expect((await agent.send("/usage", prior)).ok).toBe(true)
    const threads = ["one", "two"]
    const actors = threads.map(agent.conversation)
    const race = () => Promise.all(actors.map(actor => actor.acquire()))
    const attempts = await race()
    const index = attempts.findIndex(result => result.kind === "granted")
    const winner = attempts[index]
    if (winner?.kind !== "granted") throw new Error("Expected one grant")
    const held = winner.reservation
    expect(held.date).toBe(origin)
    expect(attempts[1 - index]).toMatchObject({ kind: "denied", spentUSD: 0.05, reservedUSD: 0.1, budgetUSD: 0.15 })
    const other = await sibling.conversation(threads[index]).acquire()
    expect(other.kind).toBe("granted")
    expect(await sibling.today()).toMatchObject({ costUSD: 0, reservedUSD: 0.1 })
    await Promise.all([agent.restart(), ...actors.map(actor => actor.restart())])
    const retried = await race()
    expect(retried[index]).toEqual(winner)
    expect(retried[1 - index]).toMatchObject({ kind: "denied", reservedUSD: 0.1 })

    expect(await actors[index].dispatch(held)).toBe(true)
    vi.setSystemTime(new Date(nextDay + "T00:01:00Z"))
    await Promise.all([agent.restart(), ...actors.map(actor => actor.restart())])
    expect(await agent.today()).toMatchObject({ date: nextDay, costUSD: 0, reservedUSD: 0.1 })
    const rollover = await race()
    expect(rollover[index]).toMatchObject({ kind: "already-dispatched", reservation: { ...held, dispatched: true } })
    expect(rollover[1 - index]).toMatchObject({ kind: "denied", spentUSD: 0, reservedUSD: 0.1 })
    const conversationID = actors[index].id
    const reference = { conversationID, reservationID: held.reservationID, date: origin }
    const stale = { ...reference, date: nextDay }
    expect((await agent.send("/usage/release", stale)).status).toBe(409)
    const late = { conversationID, sessionID: "s", sourceID: held.reservationID, date: held.date, costUSD: 0.08, input: 4, output: 2 }
    expect((await agent.send("/usage", late)).ok).toBe(true)
    await agent.restart()
    expect((await agent.send("/usage", late)).ok).toBe(true)
    expect(await agent.today()).toMatchObject({ costUSD: 0, reservedUSD: 0.1 })
    expect(await actors[index].release(held)).toBe(true)
    expect(await agent.today()).toMatchObject({ costUSD: 0, reservedUSD: 0 })
    const rows = await agent.rows()
    expect(rows.size).toBe(2)
    expect(rows.get(`usage:${origin}:${conversationID}`)).toMatchObject({ sourced: true, costUSD: 0.08, input: 4, output: 2 })
    expect((await sibling.rows()).size).toBe(0)
    expect(await sibling.today()).toMatchObject({ date: nextDay, costUSD: 0, reservedUSD: 0.1 })
    expect((await race()).map(result => result.kind).sort()).toEqual(["denied", "granted"])
    expect((await agent.send("/usage/release", reference)).status).toBe(200)
    expect((await agent.send("/usage/release", stale)).status).toBe(409)
    expect(await agent.today()).toMatchObject({ costUSD: 0, reservedUSD: 0.1 })
  } finally {
    vi.useRealTimers()
  }
})
