import { expect, test } from "bun:test"
import { createStandaloneNativeLifecycle } from "../scripts/standalone-native-lifecycle"
import type { ConversationState } from "../src/state"

const owner: ConversationState = {
  phase: "running", turnID: "turn_active", sessionID: "session_active",
  budgetReservation: { reservationID: "hold_active", date: "2026-12-03", dispatched: true },
  seen: [], pending: {},
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test("native start and terminal settlement share a fence; an unresolved exact job keeps the hold", async () => {
  let pending = true
  const pinnedOwner = { turnID: "turn_active", sessionID: "session_active", operationID: "hold_active" }
  const lifecycle = createStandaloneNativeLifecycle({
    store: { get: async () => owner },
    pendingNativeJob: async identity => {
      expect(identity).toEqual(pinnedOwner)
      return pending
    },
  })
  const order: string[] = []
  await lifecycle.withFence(async () => { order.push("native-start"); await Promise.resolve() })
  let continued = false
  expect(await lifecycle.terminalFence(owner, async () => { continued = true; return true })).toBe(false)
  expect(continued).toBe(false)
  pending = false
  const gate = deferred()
  const entered = deferred()
  const terminal = lifecycle.terminalFence(owner, async () => { order.push("terminal-enter"); entered.resolve(); await gate.promise; order.push("terminal-finish"); return true })
  await entered.promise
  const laterStart = lifecycle.withFence(async () => { order.push("later-start") })
  expect(order).toEqual(["native-start", "terminal-enter"])
  gate.resolve()
  await terminal
  await laterStart
  expect(order).toEqual(["native-start", "terminal-enter", "terminal-finish", "later-start"])
})

test("a terminal observation for a superseded turn cannot settle it", async () => {
  const current = { ...owner, turnID: "turn_successor", sessionID: "session_successor",
    budgetReservation: { reservationID: "hold_successor", date: "2026-12-03", dispatched: true } }
  const lifecycle = createStandaloneNativeLifecycle({ store: { get: async () => current } })
  let continued = false
  expect(await lifecycle.terminalFence(owner, async () => { continued = true; return true })).toBe(false)
  expect(continued).toBe(false)
})
